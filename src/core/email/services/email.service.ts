import { BrevoClient } from "@getbrevo/brevo";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import * as Handlebars from "handlebars";
import * as nodemailer from "nodemailer";
import { join } from "path";
import { BaseConfigInterface } from "../../../config/interfaces/base.config.interface";
import { ConfigAppInterface } from "../../../config/interfaces/config.app.interface";
import { ConfigEmailInterface } from "../../../config/interfaces/config.email.interface";
import { registerEmailTemplateHelpers } from "../email.helpers";
import { getRegisteredEmailTemplateDirectories } from "../email.template.directories";
import { AppLoggingService } from "../../logging/services/logging.service";
import sendGridMail = require("@sendgrid/mail");

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface EmailParams {
  to: string | string[];
  subject?: string;
  attachments?: EmailAttachment[];
  replyTo?: string;
  headers?: Record<string, string>;
  [key: string]: any;
}

type EmailAddress = {
  name: string;
  email: string;
};

@Injectable()
export class EmailService {
  private templateBasePath: string;
  private libraryTemplateBasePath: string;
  private readonly defaultLocale: string;

  constructor(
    private readonly config: ConfigService<BaseConfigInterface>,
    private readonly logger: AppLoggingService,
  ) {
    this.defaultLocale = this.config.get<ConfigEmailInterface>("email")?.defaultLocale ?? "en";
    // App templates (overrides)
    this.templateBasePath = join(process.cwd(), "templates", "email");

    // Library templates (defaults)
    this.libraryTemplateBasePath = join(__dirname, "../templates");

    // Template helpers live in email.helpers.ts so consumers can register the
    // identical set when rendering templates outside this service.
    registerEmailTemplateHelpers(Handlebars);

    const headerPath = join(this.templateBasePath, "header.hbs");
    const footerPath = join(this.templateBasePath, "footer.hbs");

    if (fs.existsSync(headerPath)) {
      const headerPartial = fs.readFileSync(headerPath, "utf8");
      Handlebars.registerPartial("header", headerPartial);
    } else {
      this.logger.error(`Partial header.hbs not found in ${this.templateBasePath}`, undefined, "EmailService");
    }
    if (fs.existsSync(footerPath)) {
      const footerPartial = fs.readFileSync(footerPath, "utf8");
      Handlebars.registerPartial("footer", footerPartial);
    } else {
      this.logger.error(`Partial footer.hbs not found in ${this.templateBasePath}`, undefined, "EmailService");
    }
  }

  private loadTemplate(templateId: string, locale: string): string {
    // Check in order, first existing file wins: app locale → app default-locale →
    // each registered package folder, in registration order (locale → default-locale) →
    // library locale → library en. Library templates ship in English only, so the
    // library fallback is always "en" regardless of the app's configured defaultLocale.
    const fileName = `${templateId}.hbs`;
    const folderCandidates = (base: string, fallbackLocale: string): string[] =>
      locale === fallbackLocale
        ? [join(base, locale, fileName)]
        : [join(base, locale, fileName), join(base, fallbackLocale, fileName)];
    const registered = getRegisteredEmailTemplateDirectories();
    const candidates = [
      ...folderCandidates(this.templateBasePath, this.defaultLocale),
      ...registered.flatMap((dir) => folderCandidates(dir, this.defaultLocale)),
      ...folderCandidates(this.libraryTemplateBasePath, "en"),
    ];
    const templatePath = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;

    if (!templatePath) {
      throw new Error(
        `Template file not found for template "${templateId}" in locale "${locale}", app default "${this.defaultLocale}", or library default "en". ` +
          `Checked app (${this.templateBasePath}), registered (${registered.join(", ") || "none"}) and library (${this.libraryTemplateBasePath}).`,
      );
    }

    // Load unsubscribe partial if exists
    let unsubscribePath = join(this.templateBasePath, locale, "unsubscribe.hbs");
    if (!fs.existsSync(unsubscribePath) && locale !== this.defaultLocale) {
      unsubscribePath = join(this.templateBasePath, this.defaultLocale, "unsubscribe.hbs");
    }
    if (fs.existsSync(unsubscribePath)) {
      const unsubscribePartial = fs.readFileSync(unsubscribePath, "utf8");
      Handlebars.registerPartial("unsubscribe", unsubscribePartial);
    }

    return fs.readFileSync(templatePath, "utf8");
  }

  /**
   * Per-locale header/footer partials. When `templates/email/<locale>/header.hbs`
   * or `footer.hbs` exists, it is returned so the render can pass it as a runtime
   * partial, overriding the globally registered root partial for this email only.
   * Returns undefined when the locale has neither, so the root partials apply.
   */
  private loadLocalePartials(locale: string): Record<string, string> | undefined {
    const partials: Record<string, string> = {};

    for (const name of ["header", "footer"]) {
      const partialPath = join(this.templateBasePath, locale, `${name}.hbs`);
      if (fs.existsSync(partialPath)) partials[name] = fs.readFileSync(partialPath, "utf8");
    }

    return Object.keys(partials).length > 0 ? partials : undefined;
  }

  async sendEmail(templateId: string, emailParams: EmailParams, locale: string): Promise<void> {
    const templateContent = this.loadTemplate(templateId, locale);
    const appConfig = this.config.get<ConfigAppInterface>("app");
    if (!emailParams.url && appConfig) emailParams.url = appConfig.url;

    // Capture attachments before template compilation — Handlebars must not
    // see Buffer values. Clone to avoid mutating the caller's object.
    const attachments = emailParams.attachments;
    const replyTo = emailParams.replyTo;
    const headers = emailParams.headers;
    const templateParams = { ...emailParams };
    delete templateParams.attachments;
    delete templateParams.replyTo;
    delete templateParams.headers;

    const localePartials = this.loadLocalePartials(locale);

    let html: string;
    try {
      const template = Handlebars.compile(templateContent);
      // `@locale` in the data frame lets helpers (formatDateTime) render in
      // the recipient's language without the caller passing it as a param.
      html = template(templateParams, {
        data: { locale },
        ...(localePartials ? { partials: localePartials } : {}),
      });
    } catch (error) {
      this.logger.error("Error compiling Handlebars template", error, "EmailService");
      throw new Error("Failed to compile email template");
    }

    const titleMatch = html.match(/<title>(.*?)<\/title>/);
    const extractedTitle = titleMatch ? titleMatch[1] : "";
    const to = emailParams.to;
    const subject = emailParams.subject || extractedTitle;

    await this.dispatch(to, subject, html, attachments, replyTo, headers);
  }

  /**
   * Send an already-rendered HTML email through the configured platform
   * provider. No template loading, no Handlebars: callers that render their
   * own body (e.g. a mailer that wraps its own layout around the
   * notification body) use this so the fallback path shares the exact
   * Brevo / SendGrid / SMTP transports that `sendEmail` uses.
   */
  async sendRendered(params: {
    to: string | string[];
    subject: string;
    html: string;
    attachments?: EmailAttachment[];
  }): Promise<void> {
    await this.dispatch(params.to, params.subject, params.html, params.attachments);
  }

  private async dispatch(
    to: string | string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
    replyTo?: string,
    headers?: Record<string, string>,
  ): Promise<void> {
    try {
      const emailConfig = this.config.get<ConfigEmailInterface>("email");
      if (emailConfig.emailProvider === "brevo") {
        await this.sendEmailWithBrevo(to, subject, html, attachments, replyTo, headers);
      } else if (emailConfig.emailProvider === "sendgrid") {
        await this.sendEmailWithSendGrid(to, subject, html, attachments, replyTo, headers);
      } else {
        await this.sendEmailWithSmtp(to, subject, html, attachments, replyTo, headers);
      }
    } catch (error) {
      this.logger.error("Error sending email", error, "EmailService");
      throw error;
    }
  }

  private async sendEmailWithBrevo(
    to: string | string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
    replyTo?: string,
    headers?: Record<string, string>,
  ): Promise<void> {
    const emailConfig = this.config.get<ConfigEmailInterface>("email");
    const client = new BrevoClient({ apiKey: emailConfig.emailApiKey });

    try {
      await client.transactionalEmails.sendTransacEmail({
        subject: subject,
        htmlContent: html,
        sender: this.convertToEmailAddressArray(emailConfig.emailFrom)[0],
        to: this.convertToEmailAddressArray(to),
        ...(replyTo ? { replyTo: this.convertToEmailAddressArray(replyTo)[0] } : {}),
        ...(headers ? { headers } : {}),
        ...(attachments && attachments.length > 0
          ? {
              attachment: attachments.map((a) => ({
                name: a.filename,
                content: a.content.toString("base64"),
              })),
            }
          : {}),
      });
    } catch (error) {
      this.logger.error("Error sending email via Brevo", error, "EmailService", {
        brevoStatusCode: error?.statusCode,
        brevoBody: error?.body,
      });
      throw error;
    }
  }

  private async sendEmailWithSendGrid(
    to: string | string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
    replyTo?: string,
    headers?: Record<string, string>,
  ): Promise<void> {
    const emailConfig = this.config.get<ConfigEmailInterface>("email");
    if (!emailConfig.emailApiKey) {
      throw new Error("SendGrid API key is not configured");
    }
    sendGridMail.setApiKey(emailConfig.emailApiKey);
    const mailOptions: Parameters<typeof sendGridMail.send>[0] = {
      to: to,
      from: emailConfig.emailFrom,
      subject: subject,
      text: html,
      html: html,
      ...(replyTo ? { replyTo } : {}),
      ...(headers ? { headers } : {}),
      ...(attachments && attachments.length > 0
        ? {
            attachments: attachments.map((a) => ({
              content: a.content.toString("base64"),
              filename: a.filename,
              type: a.contentType,
              disposition: "attachment",
            })),
          }
        : {}),
    };

    try {
      await sendGridMail.send(mailOptions);
    } catch (error) {
      this.logger.error("Error sending email via SendGrid", error, "EmailService", {
        sendGridErrors: error.response?.body?.errors,
      });
      throw error;
    }
  }

  private convertToEmailAddressArray(email: string | string[]): EmailAddress[] {
    const convert = (email: string): EmailAddress => {
      if (!email.includes("<")) {
        return {
          name: email,
          email: email,
        };
      }
      const [name, emailAddress] = email.split("<").map((part) => part.trim());
      return {
        name: name,
        email: emailAddress.replace(">", ""),
      };
    };

    if (typeof email === "string") {
      return [convert(email)];
    } else if (Array.isArray(email)) {
      return email.map((singleEmail) => {
        return convert(singleEmail);
      });
    } else {
      throw new Error("Invalid email address format");
    }
  }

  private async sendEmailWithSmtp(
    to: string | string[],
    subject: string,
    html: string,
    attachments?: EmailAttachment[],
    replyTo?: string,
    headers?: Record<string, string>,
  ): Promise<void> {
    const emailConfig = this.config.get<ConfigEmailInterface>("email");
    const transporter = nodemailer.createTransport({
      host: emailConfig.emailHost,
      port: emailConfig.emailPort,
      secure: emailConfig.emailSecure,
      auth: {
        user: emailConfig.emailUsername,
        pass: emailConfig.emailPassword,
      },
    });

    const mailOptions: nodemailer.SendMailOptions = {
      from: emailConfig.emailFrom,
      to: to,
      subject: subject,
      html: html,
      ...(replyTo ? { replyTo } : {}),
      ...(headers ? { headers } : {}),
      ...(attachments && attachments.length > 0
        ? {
            attachments: attachments.map((a) => ({
              filename: a.filename,
              content: a.content,
              contentType: a.contentType,
            })),
          }
        : {}),
    };

    try {
      await transporter.sendMail(mailOptions);
    } catch (error) {
      this.logger.error("Error sending SMTP email", error, "EmailService");
      throw error;
    }
  }
}

import {
  forwardRef,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import { EventEmitter2 } from "@nestjs/event-emitter";
import { randomUUID } from "crypto";
import { RoleId } from "../../../common/constants/system.roles";
import { EmailService } from "../../../core/email/services/email.service";
import { ResponseLanguageService } from "../../user/services/response-language.service";
import { checkPassword, hashPassword, SecurityService } from "../../../core/security/services/security.service";
import { AuthPostLoginDataDTO } from "../../auth/dtos/auth.post.login.dto";

import { ClsService } from "nestjs-cls";
import { BaseConfigInterface, ConfigAppInterface, ConfigAuthInterface } from "../../../config/interfaces";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";
import { JsonApiPaginator } from "../../../core/jsonapi/serialisers/jsonapi.paginator";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { AuthPostRegisterDataDTO } from "../../auth/dtos/auth.post.register.dto";
import { AuthCode } from "../../auth/entities/auth.code";
import { Auth, AuthDescriptor } from "../../auth/entities/auth";
import { PendingAuthDescriptor } from "../../auth/entities/pending-auth";
import { PendingRegistrationDescriptor } from "../../auth/entities/pending-registration.resource";
import { AuthRepository } from "../../auth/repositories/auth.repository";
import { CompanyDescriptor } from "../../company";
import { CompanyRepository } from "../../company/repositories/company.repository";
import { DiscordUserService } from "../../discord-user/services/discord-user.service";
import { GoogleUserService } from "../../google-user/services/google-user.service";
import { Role } from "../../role/entities/role";
import { TwoFactorService } from "../../two-factor/services/two-factor.service";
import { User } from "../../user/entities/user";
import { UserRepository } from "../../user/repositories/user.repository";
import { UserService } from "../../user/services/user.service";
import { Waitlist } from "../../waitlist/entities/waitlist";
import { WaitlistService } from "../../waitlist/services/waitlist.service";
import { hasSignupSource, sanitiseSignupSource } from "../../waitlist/utils/signup-source";
import { USER_ACTIVATED_EVENT, UserActivatedEvent } from "../events/auth.events";
import { REGISTRATION_HOOK, RegistrationHookInterface } from "../interfaces/registration-hook.interface";
import { RegistrationPassInterface, RegistrationPassVerdict } from "../interfaces/registration-pass.interface";
import { resolveRegistrationPass } from "../utils/resolve-registration-pass";
import {
  ACCOUNT_DELETION_LOGIN_HOOK,
  AccountDeletionLoginHook,
} from "../../account-deletion/interfaces/account-deletion-login-hook.interface";
import { PendingRegistration, PendingRegistrationService } from "./pending-registration.service";
import { TrialQueueService } from "./trial-queue.service";
import {
  JsonApiListDocument,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";

/**
 * Every method here is a bespoke, non-CRUD auth flow (login, register,
 * refresh, code exchange, password reset/activation) — none maps onto
 * AbstractService's generic find/findById/create/put/patch/delete, and none
 * of their names collide with it, so no renames were needed (see
 * AuthRepository for the two that did). Extending AbstractService is for
 * descriptor typing consistency; the inherited generic methods are simply
 * unused.
 *
 * SATELLITE DEPENDENCIES: `twoFactorService`, `discordUserService`,
 * `waitlistService` and `trialQueueService` are `@Optional()` so that an
 * application can compose an auth module without the corresponding
 * foundation modules. The package `AuthModule` still imports every one of
 * them, so package consumers see no behavioural change; each guarded branch
 * below documents what happens when the dependency is absent. They are typed
 * `X | undefined` rather than `x?: X` because a `?` parameter cannot precede
 * a required one and the constructor order is preserved verbatim. A union type
 * makes TypeScript emit `Object` for `design:paramtypes`, so each one MUST also
 * carry an explicit `@Inject(...)` token — without it Nest cannot resolve the
 * provider and silently injects `undefined` even when the module supplies it.
 */
@Injectable()
export class AuthService extends AbstractService<Auth, typeof AuthDescriptor.relationships> {
  protected readonly descriptor = AuthDescriptor;

  private readonly logger: Logger = new Logger(AuthService.name);

  constructor(
    jsonApiService: JsonApiService,
    private readonly authRepository: AuthRepository,
    private readonly userService: UserService,
    private readonly users: UserRepository,
    private readonly companyRepository: CompanyRepository,
    private readonly emailService: EmailService,
    private readonly security: SecurityService,
    clsService: ClsService,
    private readonly neo4j: Neo4jService,
    private readonly moduleRef: ModuleRef,
    private readonly configService: ConfigService<BaseConfigInterface>,
    private readonly pendingRegistrationService: PendingRegistrationService,
    @Optional()
    @Inject(DiscordUserService)
    private readonly discordUserService: DiscordUserService | undefined,
    private readonly googleUserService: GoogleUserService,
    @Optional()
    @Inject(TrialQueueService)
    private readonly trialQueueService: TrialQueueService | undefined,
    @Optional()
    @Inject(WaitlistService)
    private readonly waitlistService: WaitlistService | undefined,
    @Optional()
    @Inject(forwardRef(() => TwoFactorService))
    private readonly twoFactorService: TwoFactorService | undefined,
    private readonly responseLanguage: ResponseLanguageService,
    private readonly eventEmitter: EventEmitter2,
    // Provided only when the app opts into `accountDeletion`; absent, login is unchanged.
    @Optional()
    @Inject(ACCOUNT_DELETION_LOGIN_HOOK)
    private readonly accountDeletionLoginHook?: AccountDeletionLoginHook,
  ) {
    super(jsonApiService, authRepository, clsService, AuthDescriptor.model);
  }

  /**
   * Lazily resolves the registration hook from the module container.
   * This allows app modules loaded after AuthModule to provide the hook.
   * Returns undefined if no hook is registered.
   */
  private getRegistrationHook(): RegistrationHookInterface | undefined {
    try {
      return this.moduleRef.get(REGISTRATION_HOOK, { strict: false });
    } catch {
      // No registration hook provided - this is fine
      return undefined;
    }
  }

  private get appConfig(): ConfigAppInterface {
    return this.configService.get<ConfigAppInterface>("app");
  }

  private get authConfig(): ConfigAuthInterface {
    return this.configService.get<ConfigAuthInterface>("auth");
  }

  /**
   * Locale used for transactional emails and for the `<locale>/…` prefix of
   * the links inside them. Defaults to "en", which is the value every existing
   * consumer was hardcoded to.
   */
  private get emailLocale(): string {
    return this.authConfig.emailLocale ?? "en";
  }

  async findCurrentAuth(): Promise<JsonApiSingleDocument> {
    const token = this.clsService.get("token");
    const payload = this.security.decodeJwt(token);

    // A token carrying `sid` names its session directly; an older token without it
    // falls back to matching the stored token.
    const auth: Auth =
      payload?.sid && payload?.userId
        ? await this.authRepository.findBySessionId({ sessionId: payload.sid, userId: payload.userId })
        : await this.authRepository.findByToken({ token: token });

    if (!auth) throw new HttpException("Auth not found", HttpStatus.NOT_FOUND);

    (auth as any).refreshToken = auth.id;

    return await this.jsonApiService.buildSingle(this.descriptor.model, auth);
  }

  async createAuth(params: { user: User; refreshToken?: string; startedAt?: Date }): Promise<Auth> {
    const userId = params.user.id;
    // The session id is minted before signing so the sign-in token can carry it as `sid`.
    const authId = randomUUID();
    const startedAt = params.startedAt ?? new Date();
    const roles = params.user.role?.map((role: Role) => role.id) ?? [];
    const companyId = params.user.company?.id;
    const features = params.user.company?.feature?.map((feature) => feature.id) ?? [];

    const token: string = this.security.signJwt({
      userId: userId,
      roles: roles,
      companyId: companyId,
      features: features,
      userName: params.user.name,
      sessionId: authId,
    });

    // A fresh login cancels a pending account deletion (refresh never reaches here).
    const deletionCancelled = this.accountDeletionLoginHook
      ? await this.accountDeletionLoginHook.cancelOnLogin({ userId })
      : undefined;

    const auth = await this.authRepository.createSession({
      authId: authId,
      userId: params.user.id,
      token: token,
      // Pin the session to the same company whose roles were just signed into the
      // JWT: a user who belongs to more than one company must not get a payload
      // whose company and roles come from different memberships.
      companyId: companyId,
      startedAt: startedAt,
      ...(deletionCancelled ? { deletionCancelled: true } : {}),
    });

    (auth as any).refreshToken = auth.id;

    await this.authRepository.setLastLogin({ userId: auth.user.id });

    if (!!params.refreshToken) auth.user = undefined;

    return auth;
  }

  async createToken(params: { user: User; refreshToken?: string; startedAt?: Date }): Promise<JsonApiSingleDocument> {
    const auth = await this.createAuth({
      user: params.user,
      refreshToken: params.refreshToken,
      startedAt: params.startedAt,
    });

    // Building the token response acts for the system on the user's account (spec §5.7): the CLS
    // user is set in a nested context, never in the live request context.
    if (auth.user.company?.id) {
      const companyId = auth.user.company.id;
      return this.security.runAsSystem(async () => {
        this.clsService.set("companyId", companyId);
        this.clsService.set("userId", auth.user.id);
        return await this.jsonApiService.buildSingle(this.descriptor.model, auth);
      });
    }

    return await this.jsonApiService.buildSingle(this.descriptor.model, auth);
  }

  async createCode(params: { authCodeId: string; authId: string }): Promise<AuthCode> {
    const now = new Date();
    const expiration = new Date(now.getTime() + 5 * 60 * 1000);

    await this.authRepository.createCode({
      authCodeId: params.authCodeId,
      authId: params.authId,
      expiration: expiration,
    });

    return await this.authRepository.findByCode({ code: params.authCodeId });
  }

  async refreshToken(params: { refreshToken: string }): Promise<JsonApiSingleDocument> {
    let auth: Auth = await this.authRepository.findByRefreshToken({
      authId: params.refreshToken,
    });

    if (!auth) throw new HttpException("Invalid refresh token", HttpStatus.UNAUTHORIZED);

    // Roles are company-scoped: re-derive them for the company the expiring token was
    // issued for, otherwise a refresh would silently drop the active company's roles.
    const previousPayload = this.security.decodeJwt(auth.token);
    const companyId: string | undefined = previousPayload?.companyId ?? undefined;

    const user: User = await this.authRepository.findUserById({
      userId: auth.user.id,
      companyId: companyId,
    });

    // A deactivated or deleted account loses its sessions at the next refresh.
    if (!user || user.isDeleted || !user.isActive)
      throw new HttpException("Invalid refresh token", HttpStatus.UNAUTHORIZED);

    const userId = user.id;
    const roles = user.role?.map((role: Role) => role.id) ?? [];
    const features = user.company?.feature?.map((feature) => feature.id) ?? [];

    const token: string = this.security.signJwt({
      userId: userId,
      roles: roles,
      companyId: user.company?.id,
      features: features,
      userName: user.name,
      sessionId: auth.id,
    });

    auth = await this.authRepository.refreshToken({
      authId: params.refreshToken,
      token: token,
    });

    // The repository refuses to extend an Auth that expired between the read above
    // and this write, so a null here is the same "invalid refresh token" outcome.
    if (!auth) throw new HttpException("Invalid refresh token", HttpStatus.UNAUTHORIZED);

    await this.authRepository.deleteExpiredAuths({ userId: user.id });

    const newAuth: any = {
      authId: auth.id,
      refreshToken: auth.id,
      token: auth.token,
      expiration: auth.expiration,
    };

    return this.jsonApiService.buildSingle(this.descriptor.model, newAuth);
  }

  async login(params: { data: AuthPostLoginDataDTO }): Promise<JsonApiSingleDocument> {
    const user: User = await this.users.findByEmail({
      email: params.data.attributes.email,
    });

    if (!user) throw new HttpException("The email or password you entered is incorrect.", HttpStatus.UNAUTHORIZED);
    if (user.isDeleted) throw new HttpException("The account has been deleted", HttpStatus.FORBIDDEN);
    if (!user.isActive) throw new HttpException("The account has not been activated yet", HttpStatus.FORBIDDEN);

    const isValidPassword = await checkPassword(params.data.attributes.password, user.password);

    if (!isValidPassword)
      throw new HttpException("The email or password you entered is incorrect.", HttpStatus.UNAUTHORIZED);

    if (!user.isActive) throw new HttpException("The account has not been activated yet", HttpStatus.FORBIDDEN);

    // Check if user has 2FA enabled. Without TwoFactorModule there is no 2FA to
    // check, so login proceeds straight to the normal flow below.
    if (this.twoFactorService) {
      const twoFactorConfig = await this.twoFactorService.getConfig(user.id);

      if (twoFactorConfig?.isEnabled) {
        // User has 2FA enabled - return pending auth response
        const pendingSession = await this.twoFactorService.createPendingSession(user.id);

        const availableMethods = await this.twoFactorService.getAvailableMethods(user.id);

        // Generate a pending JWT with limited access
        const pendingToken = this.security.signPendingJwt({
          userId: user.id,
          pendingId: pendingSession.pendingId,
        });

        const now = new Date();

        // Return pending auth response requiring 2FA verification
        const response = await this.jsonApiService.buildSingle(PendingAuthDescriptor.model, {
          id: pendingSession.pendingId, // ADD: id field required by JSON:API
          createdAt: now, // ADD: for meta
          updatedAt: now, // ADD: for meta
          // `pendingToken` / `expiresAt` are the wire attribute names — see
          // entities/pending-auth.ts.
          pendingToken: pendingToken,
          expiresAt: pendingSession.expiration,
          availableMethods: availableMethods,
          preferredMethod: twoFactorConfig.preferredMethod,
        });
        return response;
      }
    }

    // No 2FA - proceed with normal login

    // Roles are held per company, so a user who belongs to more than one company has
    // no single "active" company at login: hand back a short-lived selection token
    // instead of a session, and let POST auth/company-selection/:companyId mint the
    // real, company-scoped one.
    const companyCount = await this.authRepository.countUserCompanies({ userId: user.id });

    if (companyCount > 1)
      return await this.jsonApiService.buildSingle(this.descriptor.model, {
        id: randomUUID(),
        requiresCompanySelection: true,
        selectionToken: this.security.signCompanySelectionJwt({ userId: user.id }),
      });

    await this.authRepository.setLastLogin({ userId: user.id });

    return await this.createToken({ user: user });
  }

  /**
   * The companies the authenticated (or company-selection scoped) user may act
   * for. Backs the selection screen and the company switcher.
   */
  async findCompanies(): Promise<JsonApiListDocument> {
    const userId = this.clsService.get<string>("userId");

    const companies = await this.authRepository.findUserCompanies({ userId: userId });

    return await this.jsonApiService.buildList(CompanyDescriptor.model, companies, new JsonApiPaginator({}));
  }

  /**
   * Exchanges a company-selection (or full) token for a session scoped to
   * `companyId`, carrying that company's roles.
   */
  async selectCompany(params: { companyId: string }): Promise<JsonApiSingleDocument> {
    const userId = this.clsService.get<string>("userId");

    const user: User = await this.authRepository.findUserById({
      userId: userId,
      companyId: params.companyId,
    });

    if (!user?.company?.id || user.company.id !== params.companyId)
      throw new HttpException("User does not belong to this company", HttpStatus.FORBIDDEN);

    if (user.isDeleted || !user.isActive) throw new HttpException("Invalid session", HttpStatus.UNAUTHORIZED);

    const token: string = this.clsService.get("token");
    const payload = this.security.decodeJwt(token);

    // At login, with a company-selection token: no session exists yet, this is the first one.
    if (payload?.scope === "company-selection") return await this.createToken({ user: user });

    // A switch from a live session keeps that session's start, so it never resets the ceiling,
    // and refuses a session that was logged out, idle-expired or is past its ceiling.
    const source = await this.authRepository.findLiveSessionStart({
      sessionId: payload?.sid,
      token: token,
      userId: userId,
    });

    if (!source) throw new HttpException("Invalid session", HttpStatus.UNAUTHORIZED);

    const result = await this.createToken({ user: user, startedAt: new Date(source.startedAt) });

    // The source gets a short grace instead of an immediate delete, so another tab or a page
    // load still holding its refresh token in that minute refreshes instead of being refused.
    await this.authRepository.expireSession({ authId: source.id, userId: userId, seconds: 60 });

    return result;
  }

  /**
   * Complete the 2FA login after successful verification.
   * Called by the 2FA controller after verifying TOTP, passkey, or backup code.
   *
   * @param userId - The user's ID (extracted from pending session)
   * @returns Full auth token response
   */
  async completeTwoFactorLogin(userId: string): Promise<JsonApiSingleDocument> {
    // Use findForTwoFactorLogin - doesn't require companyId in CLS, retrieves user with roles/company/features
    const user: User = await this.users.findForTwoFactorLogin({ userId });

    if (!user) throw new HttpException("User not found", HttpStatus.NOT_FOUND);
    if (user.isDeleted) throw new HttpException("The account has been deleted", HttpStatus.FORBIDDEN);
    if (!user.isActive) throw new HttpException("The account has not been activated yet", HttpStatus.FORBIDDEN);

    // Same company-selection gate as password login: 2FA is complete at this point,
    // so handing back a selection token here cannot bypass verification. Without
    // this, a multi-company user would get a session pinned to an arbitrary company.
    const companyCount = await this.authRepository.countUserCompanies({ userId: user.id });

    if (companyCount > 1)
      return await this.jsonApiService.buildSingle(this.descriptor.model, {
        id: randomUUID(),
        requiresCompanySelection: true,
        selectionToken: this.security.signCompanySelectionJwt({ userId: user.id }),
      });

    await this.authRepository.setLastLogin({ userId: user.id });

    return await this.createToken({ user: user });
  }

  async register(params: { data: AuthPostRegisterDataDTO; language?: string }): Promise<void> {
    if (!this.authConfig.allowRegistration) {
      throw new HttpException("Registration is currently disabled", HttpStatus.FORBIDDEN);
    }

    // Check registration mode
    const registrationMode = this.authConfig.registrationMode ?? "open";

    if (registrationMode === "closed") {
      throw new HttpException("Registration is currently closed", HttpStatus.FORBIDDEN);
    }

    // The waitlist entry behind a usable invite. Its recorded consent replaces
    // whatever the client sends, and the email is already proven by the
    // waitlist confirmation, so the account is created active.
    let invite: Waitlist | null = null;

    if (registrationMode === "waitlist") {
      // Waitlist mode needs WaitlistModule; without it there is no way to
      // validate an invite, so the flow is unavailable rather than open.
      if (!this.waitlistService) {
        throw new HttpException("Waitlist registration is not available", HttpStatus.NOT_IMPLEMENTED);
      }

      // Require invite code for waitlist mode
      if (!params.data.attributes.inviteCode) {
        throw new HttpException("Registration requires an invitation. Please join the waitlist.", HttpStatus.FORBIDDEN);
      }

      // Validate invite code
      invite = await this.waitlistService.findUsableInvite({ code: params.data.attributes.inviteCode });
      if (!invite) {
        throw new HttpException("Invalid or expired invitation code", HttpStatus.FORBIDDEN);
      }

      // An invite registers only the email it was sent to
      this.assertInviteEmail({ email: params.data.attributes.email, inviteEmail: invite.email });

      // Never create an invited account without a recorded Terms acceptance
      if (!invite.gdprConsent || !invite.gdprConsentAt) {
        throw new HttpException("This invitation has no recorded acceptance of the terms", HttpStatus.FORBIDDEN);
      }
    } else if (!params.data.attributes.termsAcceptedAt) {
      throw new HttpException("The terms must be accepted", HttpStatus.BAD_REQUEST);
    }

    await this.userService.expectNotExists({ email: params.data.attributes.email });

    const company = await this.companyRepository.createByName({
      name: params.data.attributes.companyName ?? params.data.attributes.name,
    });

    const password = await hashPassword(params.data.attributes.password);

    const user = await this.users.createUser({
      userId: params.data.id,
      email: params.data.attributes.email,
      name: params.data.attributes.name,
      password: password,
      companyId: company.id,
      roleIds: [RoleId.CompanyAdministrator],
      ...(invite
        ? { isActive: true, ...this.consentFromInvite(invite) }
        : {
            termsAcceptedAt: params.data.attributes.termsAcceptedAt,
            marketingConsent: params.data.attributes.marketingConsent,
            marketingConsentAt: params.data.attributes.marketingConsentAt,
          }),
    });

    // The rest of the sign-up acts for the system on the new account (spec §5.7): the CLS company
    // and user are set in a nested context, never in the live request context, and every step
    // below (hook, trial, waitlist, user read, events, token) runs inside it.
    return this.security.runAsSystem(async () => {
      this.clsService.set("companyId", company.id);
      this.clsService.set("userId", user.id);

      // Call registration hook (for referral tracking, etc.)
      if (params.data.attributes.referralCode) {
        const registrationHook = this.getRegistrationHook();
        if (registrationHook) {
          try {
            await registrationHook.onRegistrationComplete({
              companyId: company.id,
              userId: user.id,
              referralCode: params.data.attributes.referralCode,
            });
          } catch (error) {
            // Log but don't fail registration if hook fails
            this.logger.error("Registration hook failed:", error);
          }
        }
      }

      // After successful registration, mark waitlist entry as registered.
      // `?.` only for the type checker: waitlist mode already threw above when the
      // service is absent, so this call always happens when it is reached.
      let waitlistEntry: Waitlist | null = null;
      if (registrationMode === "waitlist" && params.data.attributes.inviteCode) {
        waitlistEntry =
          (await this.waitlistService?.markAsRegistered({
            inviteCode: params.data.attributes.inviteCode,
            userId: user.id,
          })) ?? null;
      }

      await this.applySignupSource({ userId: user.id, waitlistEntry, browserSource: params.data.attributes });

      if (invite) {
        // Clear the activation code createUser always sets, so nobody holding it
        // can run the activation steps a second time.
        await this.authRepository.activateAccount({ userId: user.id });

        // Same rule as the activation email below: the account exists, and a
        // retry would hit the duplicate-email 409, so a failure here is logged.
        try {
          await this.runActivationSteps({ user, language: params.language });
        } catch (error) {
          this.logger.error("Activation steps failed after invite sign-up:", error);
        }

        return;
      }

      // Delivery failure must not fail registration. By this point the company, the
      // user and its membership are already committed, so throwing here reports a
      // failure for an account that demonstrably exists — and the caller cannot
      // recover, because retrying now trips `expectNotExists` on the same email.
      // The registration hook above is guarded for exactly this reason; so is the
      // admin notification below. Log and continue: the activation mail can be
      // re-sent, an unreachable SMTP host cannot be un-registered.
      try {
        // The new user has no saved language yet, so resolveForEmail falls back to the
        // request language (x-language) instead of the app default.
        const locale = (await this.responseLanguage.resolveForEmail({ email: user.email })) ?? this.emailLocale;

        const link: string = `${this.appConfig.url}${locale}/activation/${user.code}`;

        await this.emailService.sendEmail(
          "activationEmail",
          {
            to: user.email,
            activationLink: link,
            expirationDate: user.codeExpiration.toDateString(),
            expirationTime: user.codeExpiration.toTimeString(),
            expiresAt: user.codeExpiration.toISOString(),
            companyName: user.company.name,
          },
          locale,
        );
      } catch (emailError) {
        this.logger.error(`Failed to send activation email to ${user.email}:`, emailError);
      }
    });
  }

  async findAuthByCode(params: { code: string }): Promise<JsonApiSingleDocument> {
    // Single use: the exchange deletes the code, so it cannot be replayed.
    let authId: string | null;
    try {
      authId = await this.authRepository.consumeCode({ code: params.code });
    } catch {
      // A concurrent exchange of the same code deleted it first.
      authId = null;
    }

    if (!authId) throw new HttpException("Invalid code", HttpStatus.NOT_FOUND);

    const auth: Auth = await this.authRepository.findAuthById({ authId: authId });

    if (!auth) throw new HttpException("Auth not found", HttpStatus.NOT_FOUND);

    (auth as any).refreshToken = auth.id;

    return await this.jsonApiService.buildSingle(this.descriptor.model, auth);
  }

  async deleteByToken(params: { token: string }): Promise<void> {
    const payload = this.security.decodeJwt(params.token);

    // A token carrying `sid` ends its own session, scoped to its user; an older token
    // without it falls back to matching the stored token.
    if (payload?.sid && payload?.userId) {
      await this.authRepository.deleteByToken({
        token: params.token,
        sessionId: payload.sid,
        userId: payload.userId,
      });
      return;
    }

    await this.authRepository.deleteByToken({ token: params.token });
  }

  async startResetPassword(email: string, lng?: string) {
    let user: User = await this.users.findByEmail({ email: email });

    if (!user) return;

    this.clsService.set("companyId", user.company.id);

    user = await this.authRepository.startResetPassword({ userId: user.id });

    const locale = (await this.responseLanguage.resolveForEmail({ email: user.email })) ?? lng ?? this.emailLocale;

    const link: string = `${this.appConfig.url}${locale}/reset/${user.code}`;

    await this.emailService.sendEmail(
      "resetEmail",
      {
        to: user.email,
        resetLink: link,
        expirationDate: user.codeExpiration.toDateString(),
        expirationTime: user.codeExpiration.toTimeString(),
        expiresAt: user.codeExpiration.toISOString(),
      },
      locale,
    );
  }

  async validateCode(code: string) {
    const user: User = await this.users.findByCode({ code: code });

    if (!user) throw new HttpException("The code provided is invalid", HttpStatus.NOT_FOUND);

    if (user.codeExpiration < new Date()) throw new HttpException("The code is expired", HttpStatus.BAD_REQUEST);
  }

  async resetPassword(code: string, password: string) {
    const user: User = await this.users.findByCode({ code: code });

    if (!user) throw new HttpException("The code provided is invalid", HttpStatus.NOT_FOUND);

    if (user.codeExpiration < new Date()) throw new HttpException("The code is expired", HttpStatus.BAD_REQUEST);

    const newPassword = await hashPassword(password);

    await this.authRepository.resetPassword({
      userId: user.id,
      password: newPassword,
    });
  }

  async acceptInvitation(code: string, password: string) {
    const user: User = await this.users.findByCode({ code: code });

    if (!user) throw new HttpException("The code provided is invalid", HttpStatus.NOT_FOUND);

    if (user.codeExpiration < new Date()) throw new HttpException("The code is expired", HttpStatus.BAD_REQUEST);

    const newPassword = await hashPassword(password);

    await this.authRepository.acceptInvitation({
      userId: user.id,
      password: newPassword,
    });
  }

  async activateAccount(code: string, language?: string): Promise<any> {
    const user: User = await this.users.findByCode({ code: code });

    if (!user) throw new HttpException("The code provided is invalid", HttpStatus.NOT_FOUND);

    if (user.codeExpiration < new Date()) throw new HttpException("The code provided is expired", HttpStatus.NOT_FOUND);

    await this.authRepository.activateAccount({ userId: user.id });

    await this.runActivationSteps({ user, language });
  }

  /**
   * What an account gets once it is active: shared by activateAccount and the
   * invite sign-up in register, so the two paths cannot drift.
   */
  private async runActivationSteps(params: { user: User; language?: string }): Promise<void> {
    const { user, language } = params;

    // Queue trial creation now that account is activated. Without the trial
    // queue there is nothing to queue and activation completes unchanged.
    if (this.trialQueueService && user.company?.id && this.authConfig.trialOnActivation !== false) {
      await this.trialQueueService.queueTrialCreation({
        companyId: user.company.id,
        userId: user.id,
      });
    }

    // Notify platform administrators (non-blocking)
    await this.notifyAdminsOfRegistration(user);

    const event: UserActivatedEvent = { user, language };
    this.eventEmitter.emit(USER_ACTIVATED_EVENT, event);
  }

  async completeOAuthRegistration(
    params: {
      pendingId: string;
      termsAcceptedAt?: string;
      marketingConsent?: boolean;
      marketingConsentAt?: string | null;
    },
    language?: string,
  ): Promise<{ code: string }> {
    // Get pending registration from Redis
    const pending = await this.pendingRegistrationService.get(params.pendingId);
    if (!pending) {
      throw new HttpException("Pending registration not found or expired", HttpStatus.NOT_FOUND);
    }

    // Check if registration is allowed
    if (!this.authConfig.allowRegistration) {
      throw new HttpException("Registration is currently disabled", HttpStatus.FORBIDDEN);
    }

    // Check registration mode
    const registrationMode = this.authConfig.registrationMode ?? "open";

    if (registrationMode === "closed") {
      throw new HttpException("Registration is currently closed", HttpStatus.FORBIDDEN);
    }

    // A registration pass (app-provided REGISTRATION_PASS hook) is re-checked here:
    // anything but "valid" refuses the sign-up in every mode. A valid pass skips
    // the waitlist/invite checks.
    let passHook: RegistrationPassInterface | undefined;
    // The waitlist entry behind a usable invite: its recorded consent replaces
    // whatever the client sends - see register().
    let invite: Waitlist | null = null;
    if (pending.pass) {
      passHook = resolveRegistrationPass(this.moduleRef);
      const verdict: RegistrationPassVerdict = passHook
        ? await passHook.validate({ pass: pending.pass, provider: "discord", providerUserId: pending.providerUserId })
        : "invalid";
      if (verdict !== "valid") {
        throw new HttpException("This registration pass is no longer valid", HttpStatus.FORBIDDEN);
      }
    } else if (registrationMode === "waitlist") {
      // Waitlist mode needs WaitlistModule - see register().
      if (!this.waitlistService) {
        throw new HttpException("Waitlist registration is not available", HttpStatus.NOT_IMPLEMENTED);
      }

      // Require invite code for waitlist mode
      if (!pending.inviteCode) {
        throw new HttpException("Registration requires an invitation. Please join the waitlist.", HttpStatus.FORBIDDEN);
      }

      // Validate invite code
      invite = await this.waitlistService.findUsableInvite({ code: pending.inviteCode });
      if (!invite) {
        throw new HttpException("Invalid or expired invitation code", HttpStatus.FORBIDDEN);
      }

      // Defence in depth: the provider callback already redirected on a mismatch
      this.assertInviteEmail({ email: pending.email, inviteEmail: invite.email });

      // Never create an invited account without a recorded Terms acceptance
      if (!invite.gdprConsent || !invite.gdprConsentAt) {
        throw new HttpException("This invitation has no recorded acceptance of the terms", HttpStatus.FORBIDDEN);
      }
    }

    // Without a usable invite (a pass, open mode) the consent comes from the
    // client, and no account is created without Terms acceptance.
    if (!invite && !params.termsAcceptedAt) {
      throw new HttpException("The terms must be accepted", HttpStatus.BAD_REQUEST);
    }

    const consent = invite
      ? this.consentFromInvite(invite)
      : {
          termsAcceptedAt: params.termsAcceptedAt,
          marketingConsent: params.marketingConsent,
          marketingConsentAt: params.marketingConsentAt,
        };

    // The User.email UNIQUE constraint ignores isDeleted, so a soft-deleted user
    // also blocks the sign-up. Checked before any write.
    if (await this.isEmailInUse(pending.email)) {
      throw new HttpException("This email already has an account. Sign in with it.", HttpStatus.CONFLICT);
    }

    // Generate IDs for new user and company
    const userId = randomUUID();
    const companyId = randomUUID();

    // Create user based on provider
    if (pending.provider === "discord") {
      if (!this.discordUserService) {
        throw new HttpException("Waitlist registration is not available", HttpStatus.NOT_IMPLEMENTED);
      }

      await this.discordUserService.create({
        userId,
        companyId,
        userDetails: {
          id: pending.providerUserId,
          email: pending.email,
          username: pending.name,
          avatar: pending.avatar,
        },
        ...consent,
      });
    } else if (pending.provider === "google") {
      await this.googleUserService.create({
        userId,
        companyId,
        userDetails: {
          id: pending.providerUserId,
          email: pending.email,
          name: pending.name,
          picture: pending.avatar,
        },
        ...consent,
      });
    } else {
      throw new HttpException(`Unsupported provider: ${pending.provider}`, HttpStatus.BAD_REQUEST);
    }

    // The rest of the sign-up acts for the system on the new account (spec §5.7): the CLS company
    // and user are set in a nested context, never in the live request context, and every step
    // below (hook, trial, waitlist, user read, events, token) runs inside it.
    return this.security.runAsSystem(async () => {
      this.clsService.set("companyId", companyId);
      this.clsService.set("userId", userId);

      // Call registration hook (for referral tracking, etc.)
      if (pending.referralCode) {
        const registrationHook = this.getRegistrationHook();
        if (registrationHook) {
          try {
            await registrationHook.onRegistrationComplete({
              companyId: companyId,
              userId: userId,
              referralCode: pending.referralCode,
            });
          } catch (error) {
            // Log but don't fail registration if hook fails
            this.logger.error("Registration hook failed:", error);
          }
        }
      }

      // A pass sign-up gets no trial and no USER_ACTIVATED_EVENT (no customer email automations).
      // Queue trial creation (async, non-blocking) - see activateAccount()
      if (this.trialQueueService && !pending.pass && this.authConfig.trialOnActivation !== false) {
        await this.trialQueueService.queueTrialCreation({
          companyId: companyId,
          userId: userId,
        });
      }

      // After successful OAuth registration, mark waitlist entry as registered.
      // `?.` only for the type checker - see register().
      let waitlistEntry: Waitlist | null = null;
      if (registrationMode === "waitlist" && pending.inviteCode) {
        waitlistEntry =
          (await this.waitlistService?.markAsRegistered({
            inviteCode: pending.inviteCode,
            userId: userId,
          })) ?? null;
      }

      await this.applySignupSource({ userId, waitlistEntry, browserSource: pending.source });

      // Delete pending registration
      await this.pendingRegistrationService.delete(params.pendingId);

      // Get created user
      const user = await this.users.findByUserId({ userId });

      if (pending.pass) {
        // The account exists: the pass cannot be reused. passHook is set: a pass
        // without a hook was refused before any write.
        await passHook?.consume({ pass: pending.pass });
      } else {
        // Emitted here rather than right after the registration hook: the created user is loaded only now.
        const event: UserActivatedEvent = { user, language };
        this.eventEmitter.emit(USER_ACTIVATED_EVENT, event);
      }

      // Notify platform administrators (non-blocking)
      await this.notifyAdminsOfRegistration(user);

      // Create auth token
      const token: any = await this.createToken({ user });
      const authCodeId = randomUUID();

      await this.createCode({
        authCodeId,
        authId: token.data.attributes.refreshToken,
      });

      return { code: authCodeId };
    });
  }

  /**
   * Reads a pending OAuth sign-up for the consent page. `hasPass` tells the page
   * the sign-up carries an application registration pass; `emailInUse` tells it
   * the sign-up cannot complete because the email already has an account;
   * `hasInvite` tells it the consent step is skipped, because a usable waitlist
   * invite already recorded the Terms acceptance.
   */
  async findPendingRegistration(params: { pendingId: string }): Promise<JsonApiSingleDocument> {
    const pending = await this.pendingRegistrationService.get(params.pendingId);
    if (!pending) {
      throw new NotFoundException("Pending registration not found or expired");
    }

    return this.jsonApiService.buildSingle(PendingRegistrationDescriptor.model, {
      id: pending.id,
      name: pending.name,
      email: pending.email,
      avatar: pending.avatar,
      provider: pending.provider,
      hasPass: !!pending.pass,
      emailInUse: await this.isEmailInUse(pending.email),
      hasInvite: await this.hasUsableInvite(pending),
    });
  }

  /**
   * True when completeOAuthRegistration would take the consent from a waitlist
   * entry: waitlist mode, an invite code and no pass, and a usable invite whose
   * entry recorded the Terms acceptance. False, never a throw, when
   * WaitlistModule is absent.
   */
  private async hasUsableInvite(pending: PendingRegistration): Promise<boolean> {
    if ((this.authConfig.registrationMode ?? "open") !== "waitlist") return false;
    if (pending.pass || !pending.inviteCode) return false;

    const invite = await this.waitlistService?.findUsableInvite({ code: pending.inviteCode });

    return !!(invite?.gdprConsent && invite.gdprConsentAt);
  }

  /**
   * The consent a usable invite carries: the waitlist Terms acceptance, and
   * marketing only when the entry opted in. Shared by register() and
   * completeOAuthRegistration().
   */
  private consentFromInvite(invite: Waitlist): {
    termsAcceptedAt: string;
    marketingConsent: boolean;
    marketingConsentAt?: string;
  } {
    return {
      termsAcceptedAt: invite.gdprConsentAt.toISOString(),
      marketingConsent: invite.marketingConsent === true,
      marketingConsentAt:
        invite.marketingConsent === true && invite.marketingConsentAt
          ? invite.marketingConsentAt.toISOString()
          : undefined,
    };
  }

  /** True when any User, soft-deleted included, already has this email. */
  private async isEmailInUse(email: string): Promise<boolean> {
    return !!(await this.users.findByEmail({ email, includeDeleted: true }));
  }

  /**
   * An invite code registers only the email it was sent to. Case and
   * surrounding spaces are ignored.
   */
  private assertInviteEmail(params: { email: string; inviteEmail: string }): void {
    if ((params.email ?? "").trim().toLowerCase() !== (params.inviteEmail ?? "").trim().toLowerCase()) {
      throw new HttpException("This invitation was sent to a different email address", HttpStatus.FORBIDDEN);
    }
  }

  /**
   * Stores the sign-up source on a new user. The waitlist entry is the earlier
   * first touch, so when it carries any source field it wins over whatever the
   * browser sent. Nothing is written when neither has a source. A failure is
   * logged, never thrown: the account already exists at this point.
   */
  private async applySignupSource(params: {
    userId: string;
    waitlistEntry: Waitlist | null;
    browserSource: unknown;
  }): Promise<void> {
    const source = hasSignupSource(params.waitlistEntry)
      ? sanitiseSignupSource(params.waitlistEntry)
      : sanitiseSignupSource(params.browserSource);

    if (!source) return;

    try {
      await this.users.setSignupSource({ userId: params.userId, source });
    } catch (error) {
      this.logger.error(`Failed to store the sign-up source for user ${params.userId}:`, error);
    }
  }

  /**
   * Send notification to all platform administrators about a new user registration.
   * Errors are logged but not thrown to avoid blocking the activation flow.
   */
  private async notifyAdminsOfRegistration(user: User): Promise<void> {
    try {
      const platformAdmins = await this.users.findPlatformAdministrators();

      if (platformAdmins.length === 0) {
        return;
      }

      for (const admin of platformAdmins) {
        try {
          const locale = (await this.responseLanguage.resolveForEmail({ email: admin.email })) ?? this.emailLocale;
          const dashboardLink = `${this.appConfig.url}${locale}/administration`;

          await this.emailService.sendEmail(
            "registrationAdminNotification",
            {
              to: admin.email,
              adminName: admin.name || "Administrator",
              userName: user.name,
              userEmail: user.email,
              companyName: user.company?.name || "N/A",
              activatedAt: new Date().toISOString(),
              dashboardLink,
            },
            locale,
          );
        } catch (emailError) {
          this.logger.error(`Failed to send registration notification to admin ${admin.email}:`, emailError);
        }
      }
    } catch (error) {
      this.logger.error("Failed to send registration admin notifications:", error);
    }
  }
}

import { describe, expect, it, vi } from "vitest";
import type { MockedObject } from "vitest";
import { ConfigService } from "@nestjs/config";
import { Job, Queue } from "bullmq";
import { ClsService } from "nestjs-cls";
import { BaseConfigInterface } from "../../../config/interfaces";
import { CacheService } from "../../../core/cache/services/cache.service";
import { EmailService } from "../../../core/email/services/email.service";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { EmailAutomationEnrollmentRepository } from "../../email-automation/repositories/email-automation-enrollment.repository";
import { EmailOptOutRepository } from "../../email-automation/repositories/email-opt-out.repository";
import { ResponseLanguageService } from "../../user/services/response-language.service";
import { EMAIL_BLAST_JOB_NAMES, EmailBlastJobData } from "../email-blast.constants";
import { EmailBlast } from "../entities/email-blast";
import { EmailBlastDelivery } from "../entities/email-blast-delivery";
import { EmailBlastProcessor } from "../processors/email-blast.processor";
import { EmailBlastDeliveryRepository } from "../repositories/email-blast-delivery.repository";
import { EmailBlastRepository } from "../repositories/email-blast.repository";
import { EmailBlastDeliveryService } from "../services/email-blast-delivery.service";

describe("EmailBlastProcessor", () => {
  it("a second delivery of a blast sends each recipient once", async () => {
    const blast = {
      id: "blast-1",
      subject: "Big news",
      body: "Hello",
      replyTo: "reply@wyrd.li",
      status: "sending",
      sentCount: 0,
      failedCount: 0,
      unsubscribedCount: 0,
    } as EmailBlast;

    // Recipients keep their status between the two deliveries, the way the
    // database does: claimBatch only hands out pending recipients.
    const recipients: { delivery: EmailBlastDelivery; status: string }[] = ["r1", "r2"].map((id) => ({
      delivery: {
        id,
        email: `${id}@wyrd.li`,
        userId: `user-${id}`,
        status: "sending",
        unsubscribeToken: `token-${id}`,
      } as EmailBlastDelivery,
      status: "pending",
    }));
    const deliveryRepository = {
      createSnapshot: vi.fn().mockResolvedValue(undefined),
      claimBatch: vi.fn(async () => {
        const claimed = recipients.filter((r) => r.status === "pending");
        claimed.forEach((r) => (r.status = "sending"));
        return claimed.map((r) => r.delivery);
      }),
      markSent: vi.fn(async ({ id }: { id: string }) => {
        const r = recipients.find((x) => x.delivery.id === id);
        if (r) r.status = "sent";
      }),
      markFailed: vi.fn().mockResolvedValue(undefined),
      markSkipped: vi.fn().mockResolvedValue(undefined),
    } as unknown as MockedObject<EmailBlastDeliveryRepository>;
    const blastRepository = {
      findById: vi.fn().mockResolvedValue(blast),
      markSentIfDone: vi.fn().mockResolvedValue(blast),
    } as unknown as MockedObject<EmailBlastRepository>;
    const emailService = { sendEmail: vi.fn().mockResolvedValue(undefined) } as unknown as MockedObject<EmailService>;
    const logger = {
      log: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    } as unknown as MockedObject<AppLoggingService>;

    const deliveryService = new EmailBlastDeliveryService(
      { buildSingle: vi.fn() } as unknown as MockedObject<JsonApiService>,
      deliveryRepository,
      { get: vi.fn() } as unknown as MockedObject<ClsService>,
      blastRepository,
      { findByEmail: vi.fn().mockResolvedValue(null) } as unknown as MockedObject<EmailOptOutRepository>,
      {
        findActiveMarketingByEmail: vi.fn().mockResolvedValue([]),
      } as unknown as MockedObject<EmailAutomationEnrollmentRepository>,
      emailService,
      { resolveForEmail: vi.fn().mockResolvedValue("en") } as unknown as MockedObject<ResponseLanguageService>,
      {
        get: vi.fn((key: string) => {
          if (key === "app") return { url: "https://app.test/" };
          if (key === "api") return { url: "https://api.test/" };
          return undefined;
        }),
      } as unknown as MockedObject<ConfigService<BaseConfigInterface>>,
      { invalidateByType: vi.fn().mockResolvedValue(undefined) } as unknown as MockedObject<CacheService>,
      { getJob: vi.fn(), add: vi.fn() } as unknown as MockedObject<Queue>,
      logger,
    );
    const clsService = { run: vi.fn((fn: () => unknown) => fn()) } as unknown as MockedObject<ClsService>;
    const processor = new EmailBlastProcessor(deliveryService, clsService, logger);
    const job = {
      id: "b1",
      name: EMAIL_BLAST_JOB_NAMES.sendBlast,
      queueName: "email-blast",
      timestamp: 1,
      data: { blastId: "blast-1" },
    } as unknown as Job<EmailBlastJobData>;

    await processor.process(job);
    await processor.process(job);

    expect(emailService.sendEmail).toHaveBeenCalledTimes(2);
    const sentTo = emailService.sendEmail.mock.calls.map((call) => JSON.stringify(call));
    expect(sentTo.filter((c) => c.includes("r1@wyrd.li"))).toHaveLength(1);
    expect(sentTo.filter((c) => c.includes("r2@wyrd.li"))).toHaveLength(1);
    expect(recipients.map((r) => r.status)).toEqual(["sent", "sent"]);
  });
});

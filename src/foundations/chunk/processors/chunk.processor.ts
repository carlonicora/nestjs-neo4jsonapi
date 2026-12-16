import { OnWorkerEvent, Processor, WorkerHost } from "@nestjs/bullmq";
import { Inject, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Job } from "bullmq";
import { ClsService } from "nestjs-cls";
import { hasAvailableCreditsVia, isAiEnabledVia } from "../../../common/helpers/credit-gate";
import { CREDIT_VALIDATOR, CreditValidatorInterface } from "../../../common/tokens";
import { CHUNK_QUEUE_CONCURRENCY } from "../../../config/base.config";
import { QueueId } from "../../../config/enums/queue.id";
import { BaseConfigInterface } from "../../../config/interfaces/base.config.interface";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { TracingService } from "../../../core/tracing/services/tracing.service";
import { ChunkService } from "../../chunk/services/chunk.service";

/** The job fields the processor reads; the worker hands it a full `Job`. */
export type ChunkJob = Pick<Job, "id" | "name" | "data" | "failedReason">;

/**
 * Graphs one chunk (`process_chunk`): the graph creator's model call, then the key concepts, atomic
 * facts and dates it found, then the chunk is marked completed and its content's finalisation is
 * claimed and queued (`ChunkService.generateGraph`). With no credits the chunk is deferred instead
 * (`ChunkService.deferChunkForCredits`); with no AI on the plan the job does nothing.
 *
 * No retry: the job bills a model call, so the queue keeps BullMQ's default `attempts: 1` and the
 * worker sets `maxStalledCount: 0` (a stalled job is failed, not run a second time). A new run is
 * a new job: re-chunking or re-graphing the content queues it.
 *
 * How every failure ends: `process()` catches any error, fails the chunk through
 * `ChunkService.failChunk` and returns, so the job completes. A failure outside `process()` (a
 * stalled job whose worker died) is ended the same way by the `failed` handler, which never
 * throws. A failed chunk no longer holds its content's finalisation back; content that nobody
 * finalises is closed by the finalisation-run sweep.
 *
 * Concurrency comes from `CHUNK_QUEUE_CONCURRENCY` (default 50). `@Processor` options are evaluated
 * at decoration time, so this cannot be injected: it must be a module-level constant, and that
 * constant resolves the env var inside `base.config.ts`, the one file allowed to read
 * `process.env`. `lockDuration` is one minute: BullMQ renews the lock every half lockDuration while
 * the worker is alive, so only a dead or blocked worker loses it.
 */
@Processor(QueueId.CHUNK, { concurrency: CHUNK_QUEUE_CONCURRENCY, lockDuration: 1000 * 60, maxStalledCount: 0 })
export class ChunkProcessor extends WorkerHost {
  private readonly chunkJobName: string;

  constructor(
    private readonly logger: AppLoggingService,
    private readonly tracer: TracingService,
    private readonly clsService: ClsService,
    private readonly chunkService: ChunkService,
    private readonly securityService: SecurityService,
    configService: ConfigService<BaseConfigInterface>,
    /**
     * Credit gating goes through the app-provided `CREDIT_VALIDATOR` seam
     * rather than injecting `CompanyService`: `CompanyModule` declares
     * `CompanyController`, so importing it here mounts `companies/*` into every
     * consumer of `ChunkModule` and crashes any app that replaces the company
     * foundation with its own controller. Unbound → ungated (see
     * `hasAvailableCreditsVia`).
     */
    @Optional()
    @Inject(CREDIT_VALIDATOR)
    private readonly creditValidator?: CreditValidatorInterface,
  ) {
    super();
    this.chunkJobName = configService.get("jobNames", { infer: true })?.process?.chunk ?? "process_chunk";
  }

  @OnWorkerEvent("active")
  onActive(job: ChunkJob) {
    this.logger.debug(`Processing ${job.name} job`);
  }

  /**
   * Ends a job that failed outside `process()` (in practice a stalled job): fails its chunk in its
   * own CLS context, the one `process()` would have set. Never throws.
   */
  @OnWorkerEvent("failed")
  async onError(job: ChunkJob): Promise<void> {
    try {
      this.logger.error(`Error processing ${job?.name} job (ID: ${job?.id}). Reason: ${job?.failedReason}`);
      const data = job?.data;
      if (!data?.chunkId) return;
      await this.clsService.run(async () => {
        this.setJobContext(job);
        await this.chunkService.failChunk({ chunkId: data.chunkId });
      });
    } catch (error) {
      this.logger.error(
        `[onError] failing chunk ${job?.data?.chunkId} of job ${job?.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  @OnWorkerEvent("completed")
  onCompleted(job: ChunkJob) {
    this.logger.debug(`Completed ${job.name} job (ID: ${job.id})`);
  }

  async process(job: ChunkJob): Promise<void> {
    if (job.name !== this.chunkJobName) {
      throw new Error(`Job ${job.name} not handled by ChunkProcessor`);
    }

    await this.clsService.run(async () => {
      this.setJobContext(job);
      try {
        await this.run(job);
      } catch (error) {
        this.logger.error(
          `Chunk ${job.data.chunkId} job ${job.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        try {
          await this.chunkService.failChunk({ chunkId: job.data.chunkId });
        } catch (failError) {
          this.logger.error(
            `Failing chunk ${job.data.chunkId} of job ${job.id} failed: ${failError instanceof Error ? failError.message : String(failError)}`,
          );
        }
      }
    });
  }

  /** The job's CLS values: company, user, language, and `isAutomatedJob` (07 § CLS setup). */
  private setJobContext(job: ChunkJob): void {
    this.clsService.set("companyId", job.data.companyId);
    this.clsService.set("userId", job.data.userId);
    this.clsService.set("isAutomatedJob", true);
    if (job.data.language) this.clsService.set("language", job.data.language);
  }

  private async run(job: ChunkJob): Promise<void> {
    // `isAutomatedJob` already makes this system work for the record path rule
    // (`SecurityService.isRbacSystem`); `runAsSystem` stays as the explicit marker.
    await this.securityService.runAsSystem(async () => {
      // Platform content (how-tos, handbook pages) is queued with no company:
      // a platform administrator belongs to none. There is no plan to gate it
      // on and no balance to charge, so the company gates below do not apply.
      // Running them anyway looks up `Company {id: undefined}` and fails every job.
      const isCompanyContent = !!job.data.companyId;

      // No AI on this plan: drop silently. Deliberately BEFORE the credit
      // check so nothing is ever marked pending or deferred — an AI-free
      // company must accumulate no backlog.
      if (isCompanyContent && !(await isAiEnabledVia(this.creditValidator, { companyId: job.data.companyId }))) return;

      // Pre-flight credit gate (spec §2): defer, don't fail — the chunk stays
      // marked and approval re-processes it via its owning entity. Not a job failure.
      if (
        isCompanyContent &&
        !(await hasAvailableCreditsVia(this.creditValidator, { companyId: job.data.companyId }))
      ) {
        // The chunk is marked and the deferral rolled up under its owning entity
        // (spec §3.2), so the backlog lists it even when the debounce gate passed
        // but credits ran out mid-fan-out.
        await this.chunkService.deferChunkForCredits({
          chunkId: job.data.chunkId,
          contentId: job.data.contentId,
          contentType: job.data.contentType,
        });
        return;
      }

      await this.chunkService.generateGraph({
        companyId: job.data.companyId,
        userId: job.data.userId,
        chunkId: job.data.chunkId,
        id: job.data.contentId,
        type: job.data.contentType,
        finalise: job.data.finalise !== false,
        language: job.data.language,
      });
    });
  }
}

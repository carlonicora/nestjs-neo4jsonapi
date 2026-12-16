import { Injectable } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { Cron, CronExpression } from "@nestjs/schedule";
import { ClsService } from "nestjs-cls";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { CompanyRepository } from "../../company/repositories/company.repository";
import { ChunkService } from "../services/chunk.service";

const JOB = "chunk-finalisation-run-sweep";

/**
 * Every 10 minutes, worker only: closes the content finalisation runs whose job died (a worker
 * killed mid-run with no `failed` event, a job lost from Redis, a job queued before run tokens
 * existed), so content never stays open forever: `in_progress` / `summarising`, or `Pending` /
 * `Summarising` for owners that store the capitalised entity vocabulary. The closed node is set to
 * `failed` or `Failed`, matching the vocabulary its open status used; a retry is a new run, started
 * by re-ingesting the content.
 *
 * A second run is harmless: a closed node is no longer open, so the next sweep does not select it,
 * and the close itself re-checks the run's state under the node's write lock.
 *
 * The company listing goes through the app's `CompanyRepository`, resolved at call time:
 * ChunkModule must not import CompanyModule (it would mount `companies/*`, see chunk.module.ts)
 * nor provide a second copy of the repository.
 */
@Injectable()
export class ChunkFinalisationRunSweepCronService {
  private isRunning = false;

  constructor(
    private readonly chunkService: ChunkService,
    private readonly moduleRef: ModuleRef,
    private readonly cls: ClsService,
    private readonly logger: AppLoggingService,
  ) {}

  private get companyRepository(): CompanyRepository {
    return this.moduleRef.get(CompanyRepository, { strict: false });
  }

  @Cron(CronExpression.EVERY_10_MINUTES, { name: JOB })
  async run(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn(`[${JOB}] previous run still active, skipping`);
      return;
    }
    this.isRunning = true;

    try {
      await this._tick();
    } catch (error) {
      this.logger.error(`[${JOB}] cron failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.isRunning = false;
    }
  }

  private async _tick(): Promise<void> {
    const now = new Date();
    const companies = await this.cls.run(async () => {
      this.cls.set("isAutomatedJob", true);
      return this.companyRepository.fetchAll();
    });

    let totalClosed = 0;
    for (const company of companies) {
      try {
        const { closed } = await this.cls.run(async () => {
          this.cls.set("isAutomatedJob", true);
          this.cls.set("companyId", company.id);
          return this.chunkService.sweepStaleFinalisationRuns({ now });
        });
        totalClosed += closed;
      } catch (error) {
        this.logger.error(
          `[${JOB}] failed for company=${company.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    this.logger.log(`[${JOB}] complete. ${companies.length} companies, ${totalClosed} runs closed`);
  }
}

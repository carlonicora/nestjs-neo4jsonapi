import { Injectable } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { Cron, CronExpression } from "@nestjs/schedule";
import { ClsService } from "nestjs-cls";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { AssistantService } from "../../assistant/services/assistant.service";
import { CompanyRepository } from "../../company/repositories/company.repository";

const CONTEXT = "AssistantActionExpiryCron";

/**
 * Runs every hour in the worker. For every company, expires each pending assistant
 * action past its `expiresAt` and settles the pending mention links its run left in
 * saved records (through `AssistantService.expireAndSettleAction`).
 *
 * A second run is harmless: only actions still `pending` are selected, and an action
 * is expired only after its links are settled, so an expired action is never selected
 * again and one whose settle failed is retried on the next run.
 */
@Injectable()
export class AssistantActionExpiryCron {
  private isRunning = false;

  constructor(
    private readonly assistants: AssistantService,
    private readonly cls: ClsService,
    private readonly logger: AppLoggingService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /**
   * The app's own CompanyRepository, resolved at call time, as DriftMigrationService
   * does: this module must not import CompanyModule (it mounts CompanyController) nor
   * provide a CompanyRepository of its own (an app may replace the company foundation).
   */
  private get companyRepository(): CompanyRepository {
    return this.moduleRef.get(CompanyRepository, { strict: false });
  }

  @Cron(CronExpression.EVERY_HOUR, { name: "assistant-action-expiry" })
  async handleOverdueActions(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn("[assistant-action-expiry] previous run still active, skipping", CONTEXT);
      return;
    }
    this.isRunning = true;

    try {
      await this.cls.run(async () => {
        this.cls.set("isAutomatedJob", true);
        await this.tick();
      });
    } catch (error) {
      this.logger.error(
        `[assistant-action-expiry] cron failed: ${error instanceof Error ? error.message : String(error)}`,
        CONTEXT,
      );
    } finally {
      this.isRunning = false;
    }
  }

  private async tick(): Promise<void> {
    const companies = await this.companyRepository.fetchAll();
    let total = 0;
    let settled = 0;

    for (const company of companies) {
      try {
        const overdueActions = await this.cls.run(async () => {
          this.cls.set("isAutomatedJob", true);
          this.cls.set("companyId", company.id);
          return this.assistants.findOverduePendingActions();
        });
        total += overdueActions.length;

        for (const action of overdueActions) {
          try {
            // One CLS context per action: settling sets the thread owner as userId,
            // which must never reach the next action.
            await this.cls.run(async () => {
              this.cls.set("isAutomatedJob", true);
              this.cls.set("companyId", company.id);
              await this.assistants.expireAndSettleAction(action);
            });
            settled += 1;
          } catch (error) {
            this.logger.error(
              `[assistant-action-expiry] failed to settle or expire assistant action ${action.assistantActionId} for company ${company.id}: ${error instanceof Error ? error.message : String(error)}`,
              CONTEXT,
            );
          }
        }
      } catch (error) {
        this.logger.error(
          `[assistant-action-expiry] failed for company ${company.id}: ${error instanceof Error ? error.message : String(error)}`,
          CONTEXT,
        );
      }
    }

    this.logger.log(
      `[assistant-action-expiry] complete. ${companies.length} companies, ${settled}/${total} overdue actions expired`,
      CONTEXT,
    );
  }
}

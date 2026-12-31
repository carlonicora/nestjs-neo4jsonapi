import { InjectQueue } from "@nestjs/bullmq";
import { HttpException, HttpStatus, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import { EventEmitter2, OnEvent } from "@nestjs/event-emitter";
import { deletionNoticeRegistry } from "../../../common/registries/deletion-notice.registry";
import { TOKEN_USAGE_RECORDED_EVENT, TokenUsageRecordedPayload } from "../../tokenusage/events/tokenusage.events";
import { Queue } from "bullmq";
import { ClsService } from "nestjs-cls";
import { BaseConfigInterface, ConfigCreditsInterface } from "../../../config/interfaces";
import { QueueId } from "../../../config/enums/queue.id";
import { JsonApiPaginator } from "../../../core/jsonapi/serialisers/jsonapi.paginator";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { VersionService } from "../../../core/version/services/version.service";
import { CompanyPostDataDTO } from "../../company/dtos/company.post.dto";
import { CompanyPutDataDTO } from "../../company/dtos/company.put.dto";
import { CompanyDescriptor, Company } from "../../company/entities/company";
import { CompanyRepository } from "../../company/repositories/company.repository";
import { S3ClientKeyService } from "../../s3/services/s3-client-key.service";
import { CompanyConfigurationsPutDataDTO } from "../dtos/company.configurations.put.dto";
import { WebSocketService } from "../../../core/websocket/services/websocket.service";
import { CompanyDeletionHandler, COMPANY_DELETION_HANDLER } from "../interfaces/company-deletion-handler.interface";
import {
  COMPANY_AI_DISABLED_EVENT,
  COMPANY_CREDITS_GRANTED_EVENT,
  COMPANY_CREDITS_USED_EVENT,
  CompanyAiDisabledPayload,
  CompanyCreditsGrantedPayload,
  CompanyCreditsUsedPayload,
} from "../events/company.events";
import {
  JsonApiListDocument,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";

/**
 * Which entitlements a company update may change: `"all"` (features, modules and
 * credits), `"features"` only, or `"none"`. The others keep their stored values.
 */
export type CompanyEntitlements = "all" | "features" | "none";

/**
 * Company service.
 *
 * Extends `AbstractService` so a consuming application can subclass it (see
 * `ExtendedCompanyService`) and inherit both the generic descriptor-driven CRUD
 * and every domain method declared here.
 */
@Injectable()
export class CompanyService extends AbstractService<Company, typeof CompanyDescriptor.relationships> {
  protected readonly descriptor = CompanyDescriptor;

  private readonly logger = new Logger(CompanyService.name);

  constructor(
    private readonly builder: JsonApiService,
    private readonly companyRepository: CompanyRepository,
    @InjectQueue(QueueId.COMPANY) private readonly queue: Queue,
    private readonly cls: ClsService,
    private readonly neo4j: Neo4jService,
    private readonly versionService: VersionService,
    private readonly moduleRef: ModuleRef,
    private readonly webSocketService: WebSocketService,
    private readonly configService: ConfigService<BaseConfigInterface>,
    @Optional()
    @Inject(COMPANY_DELETION_HANDLER)
    private readonly deletionHandler?: CompanyDeletionHandler,
    // APPENDED and optional on purpose. This class is documented as
    // subclassable by consuming applications, and a subclass passes its
    // dependencies to `super()` positionally — so inserting a required
    // parameter anywhere before the end silently breaks every such subclass on
    // upgrade. Added last and `@Optional()`, existing `super()` argument lists
    // keep working untouched, which keeps this a backward-compatible change.
    //
    // `EventEmitterModule` is global in any app that registers it, so DI
    // supplies this in practice; the optional marker exists so an app that has
    // not registered it fails soft (no events) rather than failing to boot.
    @Optional()
    private readonly eventEmitter?: EventEmitter2,
    // APPENDED and optional for the same reason as `eventEmitter`. Absent (a
    // subclass that does not pass it), the logo key is stored unchecked, as before.
    @Optional()
    private readonly s3ClientKeys?: S3ClientKeyService,
  ) {
    super(builder, companyRepository, cls, CompanyDescriptor.model);
  }

  async validate(params: { companyId: string }) {
    const company = await this.companyRepository.findByCompanyId({
      companyId: params.companyId,
    });

    if (!company) throw new HttpException("Company not found", HttpStatus.UNAUTHORIZED);
  }

  /** creditCost <= 0 disables credits entirely (spec §5; mirrors tokenusage.service.ts:120-124). */
  private get creditsEnabled(): boolean {
    const credits = this.configService.get<ConfigCreditsInterface>("credits");
    return !!credits && credits.creditCost > 0;
  }

  async validateCompanyCredits(params: { companyId: string }) {
    if (!this.creditsEnabled) return;

    const company = await this.companyRepository.findByCompanyId({
      companyId: params.companyId,
    });

    if (
      (!company.availableMonthlyCredits || company.availableMonthlyCredits <= 0) &&
      (!company.availableExtraCredits || company.availableExtraCredits <= 0)
    )
      throw new HttpException("NO_CREDITS", HttpStatus.PAYMENT_REQUIRED);
  }

  /**
   * Whether the company can pay for a call. Without an amount this is the
   * "has any credits" gate every existing caller relies on. With
   * `estimatedCostEur` the cost is converted to credits exactly as
   * TokenUsageService.recordTokenUsage does (round4(cost / creditCost), no
   * per-record minimum). With `estimatedCredits` the amount is already in
   * credits (non-AI metered actions such as the YouTube import) and is compared
   * as is. Both amounts given: they add up.
   */
  async hasAvailableCredits(params: {
    companyId: string;
    estimatedCostEur?: number;
    estimatedCredits?: number;
  }): Promise<boolean> {
    if (!this.creditsEnabled) return true;

    const company = await this.companyRepository.findByCompanyId({ companyId: params.companyId });
    const monthly = Math.max(0, company.availableMonthlyCredits ?? 0);
    const extra = Math.max(0, company.availableExtraCredits ?? 0);

    let needed = 0;
    if (params.estimatedCostEur && params.estimatedCostEur > 0) {
      const creditCost = this.configService.get<ConfigCreditsInterface>("credits")!.creditCost;
      needed += Math.round((params.estimatedCostEur / creditCost) * 10000) / 10000;
    }
    if (params.estimatedCredits && params.estimatedCredits > 0) {
      needed += Math.round(params.estimatedCredits * 10000) / 10000;
    }

    if (needed <= 0) return monthly > 0 || extra > 0;
    return monthly + extra >= needed;
  }

  /**
   * Whether this company's plan carries AI.
   *
   * Deliberately independent of credit balances: a company with AI but an
   * exhausted balance returns `true` here and is handled by the existing
   * defer-and-backlog flow. Defaults to `true` so local dev, unconfigured
   * billing, and rows written before this field existed keep AI.
   *
   * `company?.` is load-bearing: `Neo4jService.readOne` returns `null` for zero
   * rows, so a missing company would throw a TypeError rather than default.
   * Callers that wrap this in a try/catch would then swallow the throw and
   * behave as AI-off — a company on a perfectly normal AI plan silently losing
   * AI, which is the exact failure the `?? true` default exists to prevent.
   */
  async isAiEnabled(params: { companyId: string }): Promise<boolean> {
    const company = await this.companyRepository.findByCompanyId({ companyId: params.companyId });
    return company?.aiEnabled ?? true;
  }

  /**
   * Writes token balances and, when `aiEnabled` transitions true → false,
   * emits COMPANY_AI_DISABLED_EVENT so the application can clear anything it
   * had deferred awaiting credits. Reads the previous value first because the
   * event must fire exactly once per transition, not on every renewal of an
   * already-AI-free plan.
   *
   * On ANY change to `aiEnabled` — both directions — it also broadcasts
   * `company:subscription_updated`, which is what makes a live browser session
   * notice. Consumers read the flag off the company carried by the current-user
   * payload, which is fetched once per session and cookie-backed, so without
   * this a customer who upgrades keeps seeing an AI-free product (and one who
   * downgrades keeps seeing AI controls that now 404) until they log out and
   * back in — a page reload is not enough.
   *
   * Reuses `company:subscription_updated` rather than adding an event type:
   * the frontend already handles it by refetching the whole user, which is
   * exactly what a capability change requires. It fires only on plan changes,
   * so the refetch is rare.
   */
  async updateTokensAndAiFlag(params: {
    companyId: string;
    monthlyCredits?: number;
    availableMonthlyCredits?: number;
    aiEnabled: boolean;
  }): Promise<void> {
    const previous = await this.isAiEnabled({ companyId: params.companyId });

    await this.companyRepository.updateTokens({
      companyId: params.companyId,
      monthlyCredits: params.monthlyCredits,
      availableMonthlyCredits: params.availableMonthlyCredits,
      aiEnabled: params.aiEnabled,
    });

    // A monthly grant starts a new credit period (renewal, trial grant, plan change).
    if (params.availableMonthlyCredits !== undefined) {
      this.eventEmitter?.emit(COMPANY_CREDITS_GRANTED_EVENT, {
        companyId: params.companyId,
        grantedCredits: params.availableMonthlyCredits,
      } satisfies CompanyCreditsGrantedPayload);
    }

    if (previous && !params.aiEnabled) {
      this.eventEmitter?.emit(COMPANY_AI_DISABLED_EVENT, {
        companyId: params.companyId,
      } satisfies CompanyAiDisabledPayload);
    }

    // Best-effort: a failed broadcast must never fail the allocation that just
    // succeeded. The worst case degrades to the old behaviour — the user sees
    // the change after logging out and back in.
    if (previous !== params.aiEnabled) {
      try {
        await this.webSocketService.sendMessageToCompany(params.companyId, "company:subscription_updated", {
          type: "company:subscription_updated",
          companyId: params.companyId,
        });
      } catch (error) {
        this.logger.error(
          `Failed to broadcast company:subscription_updated for ${params.companyId}: ${(error as Error).message}`,
          (error as Error).stack,
        );
      }
    }
  }

  async useCredits(params: { credits: number }) {
    const balances = await this.companyRepository.useCredits({ credits: params.credits });

    // Nothing consumed — no balance change worth broadcasting.
    if (!balances) return;

    // Broadcast the new balances to all company users. Consumers patch these in
    // directly; they must never need to refetch the user to read a credit count.
    const companyId = this.cls.get("companyId");
    if (companyId) {
      // Emitted BEFORE the push: the push is not wrapped and can throw.
      this.eventEmitter?.emit(COMPANY_CREDITS_USED_EVENT, {
        companyId,
        availableMonthlyCredits: balances.availableMonthlyCredits,
        availableExtraCredits: balances.availableExtraCredits,
      } satisfies CompanyCreditsUsedPayload);

      await this.webSocketService.sendMessageToCompany(companyId, "company:credits_updated", {
        type: "company:credits_updated",
        companyId,
        availableMonthlyCredits: balances.availableMonthlyCredits,
        availableExtraCredits: balances.availableExtraCredits,
      });
    }
  }

  /**
   * Reacts to LLM usage recorded by TokenUsageService and decrements the
   * company's running credit balance. Decoupled via the event bus so the
   * tokenusage module never imports CompanyModule. Best-effort: must never throw
   * back into the emitter (the LLM call that triggered it must not break).
   */
  @OnEvent(TOKEN_USAGE_RECORDED_EVENT)
  async handleTokenUsageRecorded(payload: TokenUsageRecordedPayload): Promise<void> {
    // Usage recorded with NO company in the request context is platform-level
    // work (the global legal corpus, an automated job with no tenant): there is
    // nothing to bill. Before this guard every corpus embedding/LLM call reached
    // `useCredits`, whose Cypher then failed on the missing $companyId and
    // logged an ERROR per call (observed 2026-09-18 on the corpus worker).
    if (!this.cls.get("companyId")) return;
    try {
      await this.useCredits({ credits: payload.credits });
    } catch (error) {
      this.logger.warn(`Failed to deduct company credits: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Create a company from a DTO.
   *
   * RENAMED from `create` to `createCompanyFromDTO` (TS2416): the inherited
   * `AbstractService.create()` takes descriptor-driven params and returns
   * `Promise<JsonApiSingleDocument>`, so this DTO-shaped creator cannot override it.
   * The name is kept stable for existing subclasses.
   */
  async createCompanyFromDTO(params: { data: CompanyPostDataDTO }): Promise<Company> {
    return this.companyRepository.createCompanyNode({
      companyId: params.data.id,
      name: params.data.attributes.name,
      configurations: params.data.attributes.configurations,
      monthlyCredits: params.data.attributes.monthlyCredits,
      availableMonthlyCredits: params.data.attributes.availableMonthlyCredits,
      availableExtraCredits: params.data.attributes.availableExtraCredits,
      featureIds: params.data.relationships?.features?.data.map((feature) => feature.id),
      legal_address: params.data.attributes.legal_address,
      street_number: params.data.attributes.street_number,
      street: params.data.attributes.street,
      city: params.data.attributes.city,
      province: params.data.attributes.province,
      region: params.data.attributes.region,
      postcode: params.data.attributes.postcode,
      country: params.data.attributes.country,
      country_code: params.data.attributes.country_code,
    });
  }

  async createForController(params: { data: CompanyPostDataDTO }): Promise<JsonApiSingleDocument> {
    await this.companyRepository.createCompanyNode({
      companyId: params.data.id,
      name: params.data.attributes.name,
      configurations: params.data.attributes.configurations,
      monthlyCredits: params.data.attributes.monthlyCredits,
      availableMonthlyCredits: params.data.attributes.availableMonthlyCredits,
      availableExtraCredits: params.data.attributes.availableExtraCredits,
      featureIds: params.data.relationships?.features?.data.map((feature) => feature.id),
      moduleIds: params.data.relationships?.modules?.data.map((module) => module.id),
      legal_address: params.data.attributes.legal_address,
      street_number: params.data.attributes.street_number,
      street: params.data.attributes.street,
      city: params.data.attributes.city,
      province: params.data.attributes.province,
      region: params.data.attributes.region,
      postcode: params.data.attributes.postcode,
      country: params.data.attributes.country,
      country_code: params.data.attributes.country_code,
    });

    return this.builder.buildSingle(
      CompanyDescriptor.model,
      await this.companyRepository.findByCompanyId({ companyId: params.data.id }),
    );
  }

  /**
   * @param params.entitlements - What the caller may change, default `"all"`. Values it may not
   *   change are ignored, never refused, so the rest of the form is still saved.
   */
  async update(params: {
    data: CompanyPutDataDTO;
    entitlements?: CompanyEntitlements;
  }): Promise<JsonApiSingleDocument> {
    const entitlements = params.entitlements ?? "all";

    // The stored logo key is signed for every reader of the company: refuse a key the caller may not read.
    await this.s3ClientKeys?.assertClientKey({ key: params.data.attributes.logo, folder: "companies" });

    await this.companyRepository.update({
      companyId: params.data.id,
      name: params.data.attributes.name,
      configurations: params.data.attributes.configurations,
      logo: params.data.attributes.logo,
      ...(entitlements === "all"
        ? {
            monthlyCredits: params.data.attributes.monthlyCredits,
            availableMonthlyCredits: params.data.attributes.availableMonthlyCredits,
            availableExtraCredits: params.data.attributes.availableExtraCredits,
          }
        : {
            // An absent features relationship would otherwise remove every feature.
            keepFeatures: entitlements === "none" || !params.data.relationships?.features,
            keepModules: true,
          }),
      featureIds: params.data.relationships?.features?.data.map((feature) => feature.id),
      moduleIds: params.data.relationships?.modules?.data.map((module) => module.id),
      legal_address: params.data.attributes.legal_address,
      street_number: params.data.attributes.street_number,
      street: params.data.attributes.street,
      city: params.data.attributes.city,
      province: params.data.attributes.province,
      region: params.data.attributes.region,
      postcode: params.data.attributes.postcode,
      country: params.data.attributes.country,
      country_code: params.data.attributes.country_code,
    });

    return this.builder.buildSingle(
      CompanyDescriptor.model,
      await this.companyRepository.findByCompanyId({ companyId: params.data.id }),
    );
  }

  async updateConfigurations(params: { data: CompanyConfigurationsPutDataDTO }): Promise<JsonApiSingleDocument> {
    await this.companyRepository.updateConfigurations({
      companyId: params.data.id,
      configurations: params.data.attributes.configurations,
    });

    return this.builder.buildSingle(
      CompanyDescriptor.model,
      await this.companyRepository.findByCompanyId({ companyId: params.data.id }),
    );
  }

  /**
   * @param params.sort - JSON:API `sort`, validated against the descriptor (400 when a field is not sortable).
   */
  async find(params: { term?: string; query: any; sort?: string }): Promise<JsonApiListDocument> {
    const orderByFields = this.parseSort(params.sort);
    const paginator: JsonApiPaginator = new JsonApiPaginator(params.query);

    return this.builder.buildList(
      CompanyDescriptor.model,
      await this.companyRepository.find({ term: params.term, cursor: paginator.generateCursor(), orderByFields }),
      paginator,
    );
  }

  async findOne(params: { companyId: string }): Promise<JsonApiSingleDocument> {
    return this.builder.buildSingle(
      CompanyDescriptor.model,
      await this.companyRepository.findByCompanyId({ companyId: params.companyId }),
    );
  }

  async findRaw(params: { companyId: string }): Promise<Company> {
    return this.companyRepository.findByCompanyId({ companyId: params.companyId });
  }

  /**
   * Queue-based async deletion. KEPT under the name `delete` (overriding
   * `AbstractService.delete()`) because it has real extra logic — it queues a BullMQ
   * job instead of deleting synchronously. The param was renamed from `companyId` to
   * `id` to match `AbstractService.delete()`'s exact `{ id: string }` shape (required
   * to satisfy `extends AbstractService`); existing subclasses
   * already use this shape.
   */
  async delete(params: { id: string }): Promise<void> {
    // The job gives the notice again; this one lets a refusal reach the request.
    await deletionNoticeRegistry.notifyCompanyDeletion({ companyId: params.id });
    const queueElement: any = {
      companyId: params.id,
    };
    await this.queue.add("deleteCompany", queueElement);
  }

  async deleteFullCompany(params: { companyId: string }): Promise<void> {
    await deletionNoticeRegistry.notifyCompanyDeletion({ companyId: params.companyId });
    await this.companyRepository.delete({ id: params.companyId });
  }

  /**
   * Synchronous immediate company deletion.
   * Uses comprehensive deletion handler if available,
   * otherwise falls back to simple repository delete.
   *
   * Cancels any active Stripe subscriptions and sends a deletion confirmation email.
   *
   * @param companyId - Company to delete
   * @param companyName - Company name for audit logging (optional)
   */
  async deleteImmediate(params: { companyId: string; companyName?: string }): Promise<void> {
    await deletionNoticeRegistry.notifyCompanyDeletion({ companyId: params.companyId });
    if (this.deletionHandler) {
      const name =
        params.companyName ??
        (await this.companyRepository.findByCompanyId({ companyId: params.companyId }))?.name ??
        "Unknown";
      await this.deletionHandler.deleteCompany(params.companyId, name, {
        sendEmail: true,
        reason: "immediate_deletion",
      });
    } else {
      await this.companyRepository.delete({ id: params.companyId });
    }
  }

  async setDefaultCompanyRequestConfigurationForContactRequests(): Promise<void> {
    const companyId = this.cls.get("companyId");

    if (!companyId) {
      const company = await this.companyRepository.findSingle();
      if (!company) throw new HttpException(`Forbidden`, HttpStatus.FORBIDDEN);
      this.cls.set("companyId", company.id);
    }
  }
}

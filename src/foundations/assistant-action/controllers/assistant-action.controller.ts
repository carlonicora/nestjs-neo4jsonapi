import {
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  PreconditionFailedException,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { FastifyReply, FastifyRequest } from "fastify";
import { Audit, CacheInvalidate } from "../../../common/decorators";
import { JwtAuthGuard } from "../../../common/guards/jwt.auth.guard";
import { createCrudHandlers } from "../../../common/handlers/crud.handlers";
import { isAiEnabledVia, pickInteractiveValidator } from "../../../common/helpers/credit-gate";
import { AuthenticatedRequest } from "../../../common/interfaces/authenticated.request.interface";
import { CREDIT_VALIDATOR, CreditValidatorInterface, INTERACTIVE_CREDIT_VALIDATOR } from "../../../common/tokens";
import { CacheService } from "../../../core/cache/services/cache.service";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AuditService } from "../../audit/services/audit.service";
import { AssistantService } from "../../assistant/services/assistant.service";
import { AssistantMessageDescriptor } from "../../assistant-message/entities/assistant-message";
import { AssistantActionApproveDto } from "../dtos/assistant-action-approve.dto";
import { AssistantActionDescriptor } from "../entities/assistant-action";
import { assistantActionMeta } from "../entities/assistant-action.meta";
import { AssistantActionService } from "../services/assistant-action.service";
import { ModuleACL } from "../../../common/decorators/module.decorator";
import { CoreModuleId } from "../../../common/constants/core-module.ids";

@UseGuards(JwtAuthGuard)
@ModuleACL({ module: CoreModuleId.Assistant })
@Controller()
export class AssistantActionController {
  private readonly crud = createCrudHandlers(() => this.assistantActions);

  constructor(
    private readonly assistantActions: AssistantActionService,
    private readonly assistants: AssistantService,
    private readonly jsonApi: JsonApiService,
    private readonly auditService: AuditService,
    private readonly cacheService: CacheService,
    /**
     * Approving or denying a pending action RESUMES a frozen operator run —
     * i.e. it runs the LLM. Same seam and same 404 as `AssistantController`.
     */
    @Optional() @Inject(CREDIT_VALIDATOR) private readonly creditValidator?: CreditValidatorInterface,
    @Optional()
    @Inject(INTERACTIVE_CREDIT_VALIDATOR)
    private readonly interactiveCreditValidator?: CreditValidatorInterface,
  ) {}

  /**
   * Interactive gate: `INTERACTIVE_CREDIT_VALIDATOR` when bound, else `CREDIT_VALIDATOR`.
   * Named `creditGate` because `gate()` below is the per-request check.
   */
  private get creditGate(): CreditValidatorInterface | undefined {
    return pickInteractiveValidator(this.interactiveCreditValidator, this.creditValidator);
  }

  // GET /assistant-actions/:actionId
  @Get(`${assistantActionMeta.endpoint}/:actionId`)
  @Audit(assistantActionMeta, "actionId")
  async findById(@Req() request: FastifyRequest, @Res() reply: FastifyReply, @Param("actionId") actionId: string) {
    return this.crud.findById(reply, actionId);
  }

  /**
   * POST /assistant-actions/:actionId/approve — resolve the pending action and
   * resume the frozen operator run with approval. Synchronously returns the
   * final assistant message (JSON:API) with the resolved action included.
   *
   * Optional body: `{ data: { type: "assistant-actions", id, attributes: { edits } } }`
   * where `edits` maps field names of a `create_entity` proposal to the values
   * the user typed on the approval card. No body, no `edits` or `{}` approves
   * the action exactly as proposed.
   */
  @Post(`${assistantActionMeta.endpoint}/:actionId/approve`)
  @CacheInvalidate(assistantActionMeta, "actionId")
  async approve(
    @Req() request: AuthenticatedRequest,
    @Res() reply: FastifyReply,
    @Param("actionId") actionId: string,
    @Body() body?: AssistantActionApproveDto,
  ) {
    if (body?.data && body.data.id !== actionId) {
      throw new PreconditionFailedException("AssistantAction id does not match the {json:api} id");
    }
    await this.gate(request);
    const edits = body?.data?.attributes?.edits;
    return this.resolve(reply, actionId, true, edits && Object.keys(edits).length ? edits : undefined);
  }

  /**
   * POST /assistant-actions/:actionId/deny — resolve the pending action and
   * resume with denial. Returns the wrap-up assistant message with the
   * resolved action included.
   */
  @Post(`${assistantActionMeta.endpoint}/:actionId/deny`)
  @CacheInvalidate(assistantActionMeta, "actionId")
  async deny(@Req() request: AuthenticatedRequest, @Res() reply: FastifyReply, @Param("actionId") actionId: string) {
    await this.gate(request);
    return this.resolve(reply, actionId, false);
  }

  /**
   * 404 when the caller's plan carries no AI, then the ordinary credit check.
   *
   * Order matters and mirrors `AssistantController`: an AI-free company must
   * never receive a 402, because "pay and you can have this" tells them AI
   * exists. Resuming the run is an unmetered LLM turn without both checks.
   */
  private async gate(request: AuthenticatedRequest): Promise<void> {
    const companyId = request.user?.companyId;
    if (!companyId) return;

    if (!(await isAiEnabledVia(this.creditGate, { companyId }))) throw new NotFoundException();

    if (this.creditGate) await this.creditGate.validateCredits({ companyId });
  }

  private async resolve(reply: FastifyReply, actionId: string, approved: boolean, edits?: Record<string, string>) {
    const { assistantMessage, action } = await this.assistants.resolveAction({
      actionId,
      approved,
      ...(edits ? { edits } : {}),
    });

    const document: any = await this.jsonApi.buildSingle(AssistantMessageDescriptor.model, assistantMessage);
    const actionDocument: any = await this.jsonApi.buildSingle(AssistantActionDescriptor.model, action);
    // Before the merge: the filter drops from `included` whatever its own primary resource does not reach.
    await this.assistants.filterForReader(document);
    await this.assistants.filterForReader(actionDocument);

    // Merge the resolved action into `included`, deduping by (type,id) and
    // never echoing the primary message resource back into `included`.
    const merged = [...(document.included ?? []), actionDocument.data, ...(actionDocument.included ?? [])];
    const seen = new Set<string>();
    document.included = merged.filter((resource: any) => {
      if (!resource) return false;
      if (resource.type === document.data?.type && resource.id === document.data?.id) return false;
      const key = `${resource.type}-${resource.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    reply.send(document);
  }
}

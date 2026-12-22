import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { randomUUID } from "crypto";
import { ClsService } from "nestjs-cls";
import { OPERATOR_DEFAULT_APPROVAL_TTL_DAYS } from "../../../agents/operator/services/operator.checkpointer.service";
import { OperatorRunResult, OperatorService } from "../../../agents/operator/services/operator.service";
import { ResponderService } from "../../../agents/responder/services/responder.service";
import { GraphCatalogService } from "../../../agents/graph/services/graph.catalog.service";
import { ScopeGuard } from "../../../agents/graph/services/scope.guard";
import { UserModulesRepository } from "../../../agents/graph/repositories/user-modules.repository";
import { parseBlockNoteDocument } from "../../../agents/graph/services/richtext.write";

/**
 * Whether an approval-card edit still holds text. A rich-text field arrives as a
 * serialised BlockNote document, and an emptied editor still sends one (an
 * empty paragraph), so its text runs and mentions are read instead of the raw string.
 */
function hasEditText(value: string): boolean {
  const nodes = parseBlockNoteDocument(value);
  if (!nodes) return value.trim() !== "";
  const walk = (list: unknown[]): boolean =>
    list.some((node) => {
      if (!node || typeof node !== "object") return false;
      const block = node as { type?: unknown; text?: unknown; content?: unknown; children?: unknown };
      if (block.type === "mention") return true;
      if (typeof block.text === "string" && block.text.trim() !== "") return true;
      if (Array.isArray(block.content) && walk(block.content)) return true;
      return Array.isArray(block.children) && walk(block.children);
    });
  return walk(nodes);
}
import { EntityReference } from "../../../agents/responder/interfaces/entity.reference.interface";
import type { ToolCallRecord, UserContext } from "../../../agents/graph/tools/tool.factory";
import type { UnifiedTrace } from "../../../agents/responder/interfaces/unified.trace.interface";
import { AgentMessageType } from "../../../common/enums/agentmessage.type";
import {
  ASSISTANT_BIND_GUARD,
  ASSISTANT_DATA_LIMITS_PROVIDER,
  AssistantBindGuard,
  AssistantDataLimitsProvider,
} from "../../../common/interfaces/assistant.scope.interface";
import {
  ASSISTANT_TITLE_GENERATOR,
  AssistantTitleGenerator,
} from "../../../common/interfaces/assistant.title.interface";
import {
  ASSISTANT_USER_MESSAGE_LISTENER,
  AssistantUserMessageListener,
} from "../../../common/interfaces/assistant.user-message.interface";
import {
  AssistantClientContext,
  isAssistantClientContext,
  parseAssistantClientContext,
} from "../../../common/interfaces/assistant.client-context.interface";
import {
  ASSISTANT_SKILL_PROVIDER,
  AssistantSkillProvider,
  AssistantSkillSummary,
} from "../../../common/interfaces/assistant.skill.interface";
import { MessageInterface } from "../../../common/interfaces/message.interface";
import {
  ASSISTANT_SEED_CONTEXT_PROVIDERS,
  AssistantSeedContext,
  AssistantSeedContextProvider,
} from "../../../common/interfaces/seed.context.interface";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { AGENT_SCOPE_CLS_KEY, AgentScope } from "../../../common/types/agent.scope";
import { DataLimits } from "../../../common/types/data.limits";
import { BaseConfigInterface } from "../../../config/interfaces/base.config.interface";
import { ConfigAssistantInterface } from "../../../config/interfaces/config.assistant.interface";
import { ConfigOperatorInterface } from "../../../config/interfaces/config.operator.interface";
import { BlockNoteService } from "../../../core/blocknote/services/blocknote.service";
import { JsonApiPaginator } from "../../../core/jsonapi/serialisers/jsonapi.paginator";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";
import { WebSocketService } from "../../../core/websocket/services/websocket.service";
import { AssistantAction, AssistantActionStatus } from "../../assistant-action/entities/assistant-action";
import { AssistantActionRepository } from "../../assistant-action/repositories/assistant-action.repository";
import { AssistantActionService } from "../../assistant-action/services/assistant-action.service";
import { AssistantMessage, AssistantMessageDescriptor } from "../../assistant-message/entities/assistant-message";
import { assistantMessageMeta } from "../../assistant-message/entities/assistant-message.meta";
import { AssistantMessageRepository } from "../../assistant-message/repositories/assistant-message.repository";
import { AssistantMessageService } from "../../assistant-message/services/assistant-message.service";
import { Assistant, AssistantDescriptor } from "../entities/assistant";
import { assistantMeta } from "../entities/assistant.meta";
import { modelRegistry } from "../../../common/registries/registry";
import { AssistantRepository } from "../repositories/assistant.repository";
import { AssistantMentionExtractor, ExtractedMention } from "./assistant-mention.extractor";
import { extractNamedSkills } from "./assistant-skill-name.extractor";
import {
  JsonApiListDocument,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";
import {
  collectFigureResults,
  figureResultsHistoryText,
  filterFigureResultsInDocument,
  withoutFigures,
} from "../../../agents/figures/services/figure.result.access";
import { filterUnreadableRecordsInDocument } from "../../assistant-message/services/linked.record.access";
import { ResponseLanguageService } from "../../user/services/response-language.service";

/**
 * Maximum number of prior messages (turns) passed to the LLM on each turn.
 * Keeps prompt size and cost bounded for long conversations.
 */
export const MAX_MESSAGES_TO_LLM = 20;

/**
 * Shape of a single agent turn returned from `runAgentTurn`. Not persisted —
 * this is an in-memory view used to then create AssistantMessage node(s).
 */
interface AgentTurnResult {
  id: string;
  role: "assistant";
  content: string;
  createdAt: string;
  references: EntityReference[];
  sources: { chunkId: string; relevance: number; reason: string }[];
  suggestedQuestions: string[];
  tokens: { input: number; output: number };
  toolCalls: ToolCallRecord[];
  trace: UnifiedTrace;
}

/**
 * AssistantService
 *
 * Wraps the stateless ResponderService.run() in a stateful lifecycle. Extends
 * AbstractService so standard CRUD (find / findById / patch / delete) is
 * inherited and wired through the framework's JSON:API pipeline — only the
 * agent-turn methods below are bespoke:
 *   - `createWithFirstMessage` — persists a brand-new assistant thread with the first turn.
 *   - `appendMessage` — appends a user turn + agent turn to an existing assistant thread.
 *
 * Messages are stored as first-class `AssistantMessage` nodes linked via
 * `(Assistant)-[:HAS_MESSAGE]->(AssistantMessage)`. Per-turn `references` are
 * materialised as `(AssistantMessage)-[:REFERENCES]->(entity)` edges (see
 * AssistantMessageRepository.linkReferences).
 */
@Injectable()
export class AssistantService extends AbstractService<Assistant, typeof AssistantDescriptor.relationships> {
  protected readonly descriptor = AssistantDescriptor;
  private readonly assistantLogger = new Logger(AssistantService.name);

  constructor(
    jsonApiService: JsonApiService,
    assistantRepository: AssistantRepository,
    clsService: ClsService,
    private readonly userModuleIdsRepository: UserModulesRepository,
    private readonly responder: ResponderService,
    private readonly assistantMessages: AssistantMessageService,
    private readonly assistantMessageRepo: AssistantMessageRepository,
    private readonly graphCatalog: GraphCatalogService,
    private readonly entityServices: EntityServiceRegistry,
    private readonly operator: OperatorService,
    private readonly assistantActions: AssistantActionService,
    private readonly assistantActionRepo: AssistantActionRepository,
    private readonly webSocketService: WebSocketService,
    private readonly configService: ConfigService<BaseConfigInterface>,
    private readonly mentions: AssistantMentionExtractor,
    private readonly blockNote: BlockNoteService,
    private readonly scopeGuard: ScopeGuard,
    @Optional()
    @Inject(ASSISTANT_SEED_CONTEXT_PROVIDERS)
    private readonly seedContextProviders?: AssistantSeedContextProvider[],
    @Optional()
    @Inject(ASSISTANT_DATA_LIMITS_PROVIDER)
    private readonly dataLimitsProvider?: AssistantDataLimitsProvider,
    @Optional()
    @Inject(ASSISTANT_BIND_GUARD)
    private readonly bindGuard?: AssistantBindGuard,
    @Optional()
    @Inject(ASSISTANT_TITLE_GENERATOR)
    private readonly titleGenerator?: AssistantTitleGenerator,
    @Optional()
    @Inject(ASSISTANT_USER_MESSAGE_LISTENER)
    private readonly userMessageListener?: AssistantUserMessageListener,
    // Bound by the opt-in Skill module. Unbound, the operator gets no skills.
    @Optional()
    @Inject(ASSISTANT_SKILL_PROVIDER)
    private readonly skillProvider?: AssistantSkillProvider,
    // Absent (apps without i18n, test harnesses): figure history text is written in English.
    @Optional()
    private readonly responseLanguage?: ResponseLanguageService,
  ) {
    super(jsonApiService, assistantRepository, clsService, AssistantDescriptor.model);
  }

  async createWithFirstMessage(params: {
    companyId: string;
    userId: string;
    firstMessage: string;
    title?: string;
    howToMode?: boolean;
    limitToHowToId?: string;
    handbookMode?: boolean;
    limitToHandbookPageId?: string;
    boundContent?: { type: string; id: string };
    /** Opaque client context, stored on the user message and handed to the turn. */
    clientContext?: AssistantClientContext;
  }): Promise<{
    assistant: Assistant;
    userMessage: AssistantMessage;
    assistantMessage: AssistantMessage;
    toolCalls: ToolCallRecord[];
  }> {
    const clientContext = this.assertClientContext(params.clientContext);
    const userModuleIds = await this.userModuleIdsRepository.findModuleIdsForUser(params.userId, params.companyId);
    const ctx = this.buildTurnContext({
      companyId: params.companyId,
      userId: params.userId,
      userModuleIds,
      boundContent: params.boundContent,
    });
    const {
      content: firstMessage,
      plainText,
      pinned,
    } = await this.resolveUserTurnInput({
      rawContent: params.firstMessage,
      ctx,
    });
    const title = params.title?.trim() || this.autoTitle(plainText);

    // Refuse an invalid or forbidden binding BEFORE anything is written, so a
    // refused bind never leaves an unbound thread behind.
    const boundLabel = await this.validateBoundContent(params.boundContent);

    const assistantId = randomUUID();
    const userMessageId = randomUUID();

    // 1. Create the Assistant (owner edge attached from CLS via contextKey).
    //    A bound thread also gets the BOUND_TO edge to the resource it is
    //    confined to — the relationship is immutable, so it is set on create.
    await this.createFromDTO({
      data: {
        type: assistantMeta.type,
        id: assistantId,
        attributes: { title },
      },
    });
    await this.attachBoundContent(assistantId, params.boundContent, boundLabel);

    // 2. Create the first user message at position 0.
    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: userMessageId,
        attributes: {
          role: "user",
          content: firstMessage,
          position: 0,
          ...(clientContext ? { clientContext: JSON.stringify(clientContext) } : {}),
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: assistantId } },
        },
      },
    });
    await this.linkPinnedMentions({ messageId: userMessageId, pinned });
    const userMessage = await this.assistantMessageRepo.findById({ id: userMessageId });
    await this.notifyUserMessage({
      userId: params.userId,
      companyId: params.companyId,
      assistantId,
      boundContent: params.boundContent,
    });

    // Name the thread and announce it before the (slow) agent turn runs.
    await this.announceNewThread({
      assistantId,
      userId: params.userId,
      userMessageId,
      question: plainText,
      callerTitle: params.title,
      boundLabel,
    });

    // 3. Run the agent turn using the just-created user message as context.
    const turn = await this.runAgentTurn({
      ctx,
      priorMessages: [],
      newUserMessage: { role: "user", content: firstMessage },
      pinned,
      assistantId,
      contentScope: this.toContentScope(params.boundContent),
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
      handbookMode: params.handbookMode,
      limitToHandbookPageId: params.limitToHandbookPageId,
      clientContext,
      userMessageId,
    });

    // 4. Create the assistant message at position 1 with denormalised references JSON.
    const assistantMessageId = turn.id;
    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: assistantMessageId,
        attributes: {
          role: "assistant",
          content: turn.content,
          position: 1,
          suggestedQuestions: turn.suggestedQuestions,
          inputTokens: turn.tokens.input,
          outputTokens: turn.tokens.output,
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: assistantId } },
        },
      },
    });

    // 5. Materialise REFERENCES edges (no-op when references is empty).
    if (turn.references.length) {
      await this.assistantMessageRepo.linkReferences({
        messageId: assistantMessageId,
        references: turn.references,
      });
    }
    if (turn.sources.length) {
      await this.assistantMessageRepo.linkCitations({
        messageId: assistantMessageId,
        citations: turn.sources.map((s) => ({ chunkId: s.chunkId, relevance: s.relevance, reason: s.reason })),
      });
    }
    await this.assistantMessageRepo.setTrace({
      messageId: assistantMessageId,
      trace: JSON.stringify(this.traceWithoutFigures(turn.trace)),
    });
    await this.storeFigureResults(assistantMessageId, turn.toolCalls);
    const assistantMessage = await this.assistantMessageRepo.findById({ id: assistantMessageId });

    this.assistantLogger.log(
      `createWithFirstMessage: id=${assistantId} userId=${params.userId} companyId=${params.companyId} titleLength=${title.length}`,
    );

    const assistant = await this.repository.findById({ id: assistantId });
    return { assistant, userMessage, assistantMessage, toolCalls: withoutFigures(turn.toolCalls) };
  }

  async appendMessage(params: {
    assistantId: string;
    companyId: string;
    userId: string;
    newMessage: string;
    howToMode?: boolean;
    limitToHowToId?: string;
    handbookMode?: boolean;
    limitToHandbookPageId?: string;
    /** Opaque client context, stored on the user message and handed to the turn. */
    clientContext?: AssistantClientContext;
  }): Promise<{
    userMessage: AssistantMessage;
    assistantMessage: AssistantMessage;
    toolCalls: ToolCallRecord[];
  }> {
    const clientContext = this.assertClientContext(params.clientContext);
    // Verify ownership via the owner-RBAC-enforcing findById.
    await this.repository.findById({ id: params.assistantId });
    const userModuleIds = await this.userModuleIdsRepository.findModuleIdsForUser(params.userId, params.companyId);

    // An append inherits the thread's binding — never a client-supplied one.
    const contentScope = await this.resolveContentScope(params.assistantId);
    const ctx = this.buildTurnContext({
      companyId: params.companyId,
      userId: params.userId,
      userModuleIds,
      boundContent: this.toBoundContent(contentScope),
    });
    const { content: newMessage, pinned } = await this.resolveUserTurnInput({
      rawContent: params.newMessage,
      ctx,
    });

    // Load prior messages for agent context.
    const priorMessages = await this.loadRecentMessages({
      assistantId: params.assistantId,
      limit: MAX_MESSAGES_TO_LLM,
    });

    const nextPosition = await this.assistantMessageRepo.getNextPosition({
      assistantId: params.assistantId,
    });

    const userMessageId = randomUUID();

    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: userMessageId,
        attributes: {
          role: "user",
          content: newMessage,
          position: nextPosition,
          ...(clientContext ? { clientContext: JSON.stringify(clientContext) } : {}),
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: params.assistantId } },
        },
      },
    });
    await this.linkPinnedMentions({ messageId: userMessageId, pinned });
    const userMessage = await this.assistantMessageRepo.findById({ id: userMessageId });
    await this.notifyUserMessage({
      userId: params.userId,
      companyId: params.companyId,
      assistantId: params.assistantId,
      boundContent: this.toBoundContent(contentScope),
    });

    const turn = await this.runAgentTurn({
      ctx,
      priorMessages,
      newUserMessage: { role: "user", content: newMessage },
      pinned,
      assistantId: params.assistantId,
      contentScope,
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
      handbookMode: params.handbookMode,
      limitToHandbookPageId: params.limitToHandbookPageId,
      clientContext,
      userMessageId,
    });

    const assistantMessageId = turn.id;
    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: assistantMessageId,
        attributes: {
          role: "assistant",
          content: turn.content,
          position: nextPosition + 1,
          suggestedQuestions: turn.suggestedQuestions,
          inputTokens: turn.tokens.input,
          outputTokens: turn.tokens.output,
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: params.assistantId } },
        },
      },
    });

    if (turn.references.length) {
      await this.assistantMessageRepo.linkReferences({
        messageId: assistantMessageId,
        references: turn.references,
      });
    }
    if (turn.sources.length) {
      await this.assistantMessageRepo.linkCitations({
        messageId: assistantMessageId,
        citations: turn.sources.map((s) => ({ chunkId: s.chunkId, relevance: s.relevance, reason: s.reason })),
      });
    }
    await this.assistantMessageRepo.setTrace({
      messageId: assistantMessageId,
      trace: JSON.stringify(this.traceWithoutFigures(turn.trace)),
    });
    await this.storeFigureResults(assistantMessageId, turn.toolCalls);
    const assistantMessage = await this.assistantMessageRepo.findById({ id: assistantMessageId });

    this.assistantLogger.log(
      `appendMessage: id=${params.assistantId} userId=${params.userId} newPos=${nextPosition}-${nextPosition + 1}`,
    );

    return { userMessage, assistantMessage, toolCalls: withoutFigures(turn.toolCalls) };
  }

  /**
   * Operator variant of `createWithFirstMessage`: same persistence lifecycle
   * (assistant node, user message at position 0, assistant turn at position 1)
   * but the turn runs on the checkpointed OperatorService instead of the
   * stateless responder. A `pending_approval` outcome freezes the run and
   * materialises an AssistantAction + an `approval-request` assistant message.
   */
  async createWithFirstMessageOperator(params: {
    companyId: string;
    userId: string;
    firstMessage: string;
    title?: string;
    howToMode?: boolean;
    limitToHowToId?: string;
    boundContent?: { type: string; id: string };
    /** Opaque client context, stored on the user message and handed to the turn. */
    clientContext?: AssistantClientContext;
  }): Promise<{
    assistant: Assistant;
    userMessage: AssistantMessage;
    assistantMessage: AssistantMessage;
    toolCalls: ToolCallRecord[];
    action?: AssistantAction;
  }> {
    const clientContext = this.assertClientContext(params.clientContext);
    const userModuleIds = await this.userModuleIdsRepository.findModuleIdsForUser(params.userId, params.companyId);
    const ctx = this.buildTurnContext({
      companyId: params.companyId,
      userId: params.userId,
      userModuleIds,
      boundContent: params.boundContent,
    });
    const {
      content: firstMessage,
      plainText,
      pinned,
    } = await this.resolveUserTurnInput({
      rawContent: params.firstMessage,
      ctx,
    });
    const title = params.title?.trim() || this.autoTitle(plainText);

    // Refuse an invalid or forbidden binding BEFORE anything is written, so a
    // refused bind never leaves an unbound thread behind.
    const boundLabel = await this.validateBoundContent(params.boundContent);

    const assistantId = randomUUID();
    const userMessageId = randomUUID();

    // Persist the engine marker so clients can route follow-up turns to the
    // operator endpoints after a reload — absence means responder semantics.
    // BOUND_TO goes through `attachBoundContent`, exactly like the responder
    // path: passing `content` to the generic create validates the target
    // against the placeholder model and 400s (see attachBoundContent).
    await this.createFromDTO({
      data: {
        type: assistantMeta.type,
        id: assistantId,
        attributes: { title, engine: "operator" },
      },
    });
    await this.attachBoundContent(assistantId, params.boundContent, boundLabel);

    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: userMessageId,
        attributes: {
          role: "user",
          content: firstMessage,
          position: 0,
          ...(clientContext ? { clientContext: JSON.stringify(clientContext) } : {}),
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: assistantId } },
        },
      },
    });
    await this.linkPinnedMentions({ messageId: userMessageId, pinned });
    const userMessage = await this.assistantMessageRepo.findById({ id: userMessageId });
    await this.notifyUserMessage({
      userId: params.userId,
      companyId: params.companyId,
      assistantId,
      boundContent: params.boundContent,
    });

    // Name the thread and announce it before the (slow) operator turn runs.
    await this.announceNewThread({
      assistantId,
      userId: params.userId,
      userMessageId,
      question: plainText,
      callerTitle: params.title,
      boundLabel,
    });

    const threadId = `${assistantId}:${userMessageId}`;
    const contentScope = this.toContentScope(params.boundContent);
    const result = await this.runOperatorTurn({
      ctx,
      priorMessages: [],
      question: firstMessage,
      questionText: plainText,
      pinned,
      assistantId,
      threadId,
      contentScope,
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
      clientContext,
      userMessageId,
    });

    const outcome = await this.persistOperatorOutcome({
      assistantId,
      threadId,
      userModuleIds,
      contentScope,
      result,
      position: 1,
    });

    this.assistantLogger.log(
      `createWithFirstMessageOperator: id=${assistantId} userId=${params.userId} companyId=${params.companyId} outcome=${result.kind}`,
    );

    const assistant = await this.repository.findById({ id: assistantId });
    return { assistant, userMessage, ...outcome };
  }

  /**
   * Operator variant of `appendMessage`: identical hydration, history trim and
   * persistence shape, but the turn runs on the checkpointed OperatorService.
   */
  async appendMessageOperator(params: {
    assistantId: string;
    companyId: string;
    userId: string;
    newMessage: string;
    howToMode?: boolean;
    limitToHowToId?: string;
    /** Opaque client context, stored on the user message and handed to the turn. */
    clientContext?: AssistantClientContext;
  }): Promise<{
    userMessage: AssistantMessage;
    assistantMessage: AssistantMessage;
    toolCalls: ToolCallRecord[];
    action?: AssistantAction;
  }> {
    const clientContext = this.assertClientContext(params.clientContext);
    // Verify ownership via the owner-RBAC-enforcing findById.
    await this.repository.findById({ id: params.assistantId });
    const userModuleIds = await this.userModuleIdsRepository.findModuleIdsForUser(params.userId, params.companyId);

    const contentScope = await this.resolveContentScope(params.assistantId);
    const ctx = this.buildTurnContext({
      companyId: params.companyId,
      userId: params.userId,
      userModuleIds,
      boundContent: this.toBoundContent(contentScope),
    });
    const {
      content: newMessage,
      plainText,
      pinned,
    } = await this.resolveUserTurnInput({
      rawContent: params.newMessage,
      ctx,
    });

    const priorMessages = await this.loadRecentMessages({
      assistantId: params.assistantId,
      limit: MAX_MESSAGES_TO_LLM,
    });

    const nextPosition = await this.assistantMessageRepo.getNextPosition({
      assistantId: params.assistantId,
    });

    const userMessageId = randomUUID();

    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: userMessageId,
        attributes: {
          role: "user",
          content: newMessage,
          position: nextPosition,
          ...(clientContext ? { clientContext: JSON.stringify(clientContext) } : {}),
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: params.assistantId } },
        },
      },
    });
    await this.linkPinnedMentions({ messageId: userMessageId, pinned });
    const userMessage = await this.assistantMessageRepo.findById({ id: userMessageId });
    await this.notifyUserMessage({
      userId: params.userId,
      companyId: params.companyId,
      assistantId: params.assistantId,
      boundContent: this.toBoundContent(contentScope),
    });

    const threadId = `${params.assistantId}:${userMessageId}`;
    const result = await this.runOperatorTurn({
      ctx,
      priorMessages,
      question: newMessage,
      questionText: plainText,
      pinned,
      assistantId: params.assistantId,
      threadId,
      contentScope,
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
      clientContext,
      userMessageId,
    });

    const outcome = await this.persistOperatorOutcome({
      assistantId: params.assistantId,
      threadId,
      userModuleIds,
      contentScope,
      result,
      position: nextPosition + 1,
    });

    this.assistantLogger.log(
      `appendMessageOperator: id=${params.assistantId} userId=${params.userId} newPos=${nextPosition}-${nextPosition + 1} outcome=${result.kind}`,
    );

    return { userMessage, ...outcome };
  }

  /**
   * Refuses approval-card edits the action cannot take, with a plain message:
   * only a `create_entity` action (fields the model proposed as text) or a
   * `link_entities` action (the edge fields its stored proposal marks editable),
   * only string values, and a field the model filled may not be emptied.
   */
  private checkApprovalEdits(action: AssistantAction, edits: Record<string, string>): Record<string, string> {
    if (action.toolName !== "create_entity" && action.toolName !== "link_entities") {
      throw new BadRequestException("Only a new record or a new link can be edited before approving.");
    }
    const fields =
      action.toolName === "create_entity" ? this.createEditableValues(action) : this.linkEditableValues(action);
    for (const [name, value] of Object.entries(edits)) {
      if (!Object.prototype.hasOwnProperty.call(fields, name) || typeof fields[name] !== "string") {
        throw new BadRequestException(`The field "${name}" cannot be edited on this action.`);
      }
      if (typeof value !== "string") {
        throw new BadRequestException(`The new value of "${name}" must be text.`);
      }
      if ((fields[name] as string).trim() !== "" && !hasEditText(value)) {
        throw new BadRequestException(`The field "${name}" cannot be left empty.`);
      }
    }
    return edits;
  }

  /** A `create_entity` action's editable values: the fields the model proposed. */
  private createEditableValues(action: AssistantAction): Record<string, unknown> {
    try {
      const args = JSON.parse(action.toolArgs ?? "{}") as { fields?: unknown };
      if (args?.fields && typeof args.fields === "object" && !Array.isArray(args.fields)) {
        return args.fields as Record<string, unknown>;
      }
      return {};
    } catch {
      throw new BadRequestException("This action cannot be edited.");
    }
  }

  /**
   * A `link_entities` action's editable values: every key the stored proposal
   * marks editable (`edge:<targetId>:<fieldName>`), with its current value from
   * the proposal's attributes.
   */
  private linkEditableValues(action: AssistantAction): Record<string, unknown> {
    try {
      const proposal = JSON.parse(action.proposal ?? "{}") as { editable?: unknown; attributes?: unknown };
      const editable =
        proposal?.editable && typeof proposal.editable === "object" && !Array.isArray(proposal.editable)
          ? (proposal.editable as Record<string, unknown>)
          : {};
      const attributes =
        proposal?.attributes && typeof proposal.attributes === "object" && !Array.isArray(proposal.attributes)
          ? (proposal.attributes as Record<string, unknown>)
          : {};
      const values: Record<string, unknown> = {};
      for (const key of Object.keys(editable)) values[key] = attributes[key];
      return values;
    } catch {
      throw new BadRequestException("This action cannot be edited.");
    }
  }

  /** The tool args with the edits applied: create fields, or link edge fields by target index. */
  private applyEditsToArgs(action: AssistantAction, edits: Record<string, string>): Record<string, unknown> {
    const args = JSON.parse(action.toolArgs) as Record<string, unknown>;
    if (action.toolName !== "link_entities") {
      return { ...args, fields: { ...(args.fields as Record<string, unknown>), ...edits } };
    }
    const targetIds = Array.isArray(args.targetIds) ? (args.targetIds as unknown[]) : [];
    const edgeFields = targetIds.map((_, index) => {
      const current = Array.isArray(args.edgeFields) ? (args.edgeFields as unknown[])[index] : undefined;
      return current && typeof current === "object" ? { ...(current as Record<string, unknown>) } : {};
    });
    for (const [key, value] of Object.entries(edits)) {
      const match = /^edge:(.+):([^:]+)$/.exec(key);
      if (!match) continue;
      const index = targetIds.indexOf(match[1]);
      if (index === -1) continue;
      edgeFields[index][match[2]] = value;
    }
    return { ...args, edgeFields };
  }

  /** Writes the approved, edited call back onto the action (toolArgs + proposal attributes). */
  private async storeApprovedEdits(action: AssistantAction, edits: Record<string, string>): Promise<void> {
    const toolArgs = JSON.stringify(this.applyEditsToArgs(action, edits));

    let proposal: string | undefined;
    if (action.proposal) {
      try {
        const parsed = JSON.parse(action.proposal) as Record<string, unknown>;
        const attributes =
          parsed.attributes && typeof parsed.attributes === "object"
            ? (parsed.attributes as Record<string, unknown>)
            : {};
        proposal = JSON.stringify({ ...parsed, attributes: { ...attributes, ...edits } });
      } catch {
        this.assistantLogger.warn(`resolveAction: corrupt proposal JSON on action=${action.id} — kept as it was`);
      }
    }

    await this.assistantActionRepo.updateApprovedCall({ id: action.id, toolArgs, ...(proposal ? { proposal } : {}) });
  }

  /**
   * Approve or deny a pending AssistantAction and resume the frozen operator
   * run. The status transition is guarded atomically in Cypher
   * (`resolveStatus`) BEFORE the resume so a double approve/deny loses with a
   * 409 and never re-executes the tool. The final assistant message is
   * appended at the current end of the thread (chatting may have continued)
   * and pushed over the websocket so any open chat updates live.
   *
   * `edits` (approve only): the values the user typed on a `create_entity`
   * or `link_entities` (edge fields) approval card. They are checked BEFORE the transition, so a bad edit is a
   * 400 and the action stays pending; once approved, the stored toolArgs and
   * proposal take the edited values and the resumed run writes them.
   */
  async resolveAction(params: { actionId: string; approved: boolean; edits?: Record<string, string> }): Promise<{
    assistantMessage: AssistantMessage;
    action: AssistantAction;
  }> {
    const action = await this.assistantActionRepo.findById({ id: params.actionId });
    const resolvedTo: AssistantActionStatus = params.approved ? "approved" : "denied";

    const edits =
      params.approved && params.edits && Object.keys(params.edits).length
        ? this.checkApprovalEdits(action, params.edits)
        : undefined;

    const transitioned = await this.assistantActionRepo.resolveStatus({
      id: params.actionId,
      from: "pending",
      to: resolvedTo,
    });
    if (!transitioned) {
      throw new ConflictException("This action has already been resolved or has expired.");
    }

    // The stored call is the one that runs: a reload of the card shows the
    // values the user approved, not the model's.
    if (edits) await this.storeApprovedEdits(action, edits);

    const [assistantId, userMessageId] = action.threadId.split(":");
    const userId = this.clsService.get("userId");
    const companyId = action.company?.id ?? this.clsService.get("companyId");

    // Stored fields are JSON strings persisted by us, but a corrupt value must
    // not turn an approval into an unrecoverable 500 — default and proceed.
    let userModuleIds: string[] = [];
    try {
      userModuleIds = action.userModuleIds ? JSON.parse(action.userModuleIds) : [];
    } catch {
      this.assistantLogger.warn(
        `resolveAction: corrupt userModuleIds JSON on action=${params.actionId} — defaulting to []`,
      );
    }
    let contentScope: { contentId?: string; contentType?: string } | undefined;
    try {
      contentScope = action.contentScope ? JSON.parse(action.contentScope) : undefined;
    } catch {
      this.assistantLogger.warn(
        `resolveAction: corrupt contentScope JSON on action=${params.actionId} — proceeding without content scope`,
      );
    }

    // Rebuild the resume context the same way appendMessageOperator builds the
    // run context: the thread's recent messages, trimmed to MAX_MESSAGES_TO_LLM.
    const priorMessages = await this.loadRecentMessages({ assistantId, limit: MAX_MESSAGES_TO_LLM });
    const messages: MessageInterface[] = await this.historyMessages(priorMessages.slice(-MAX_MESSAGES_TO_LLM));

    // Rebuild the same turn context appendMessageOperator would build, so the
    // resumed run gets the scope AND the seed contexts the original run had.
    const resumeCtx = this.buildTurnContext({
      companyId,
      userId,
      userModuleIds,
      boundContent: this.toBoundContent(contentScope ?? {}),
    });
    // The context comes from the message that started the turn: the thread id
    // is `<assistantId>:<userMessageId>`. A failed read must not block the
    // approval — the resume proceeds without a client context.
    let clientContext: AssistantClientContext | undefined;
    let startMessage: AssistantMessage | undefined;
    if (userMessageId) {
      try {
        startMessage = await this.assistantMessageRepo.findById({ id: userMessageId });
        clientContext = parseAssistantClientContext(startMessage?.clientContext);
      } catch (err) {
        this.assistantLogger.warn(
          `resolveAction: could not read message=${userMessageId} for action=${params.actionId} — proceeding without client context: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const seedContexts = await this.collectSeedContexts({
      ctx: resumeCtx,
      contentScope: contentScope ?? {},
      question: "",
      assistantId,
      clientContext,
    });

    // The list is collected again so the model can still load a skill after the
    // pause; skills loaded before it (carried from earlier answers included) are
    // load_skill messages in the checkpoint, so nothing is carried or named on
    // resume, and the question is the stored message (mention links included):
    // the plain text the run used is not stored.
    const offeredSkills = await this.collectOfferedSkills({});

    let result: OperatorRunResult;
    try {
      result = await this.operator.resume({
        threadId: action.threadId,
        approved: params.approved,
        ...(edits ? { edits } : {}),
        companyId,
        userId,
        userModuleIds,
        contentId: contentScope?.contentId,
        contentType: contentScope?.contentType,
        scopeId: resumeCtx.scopeId,
        scopeType: resumeCtx.scopeType,
        // Cost attribution, mirroring the run path (buildOperatorRun): without
        // these the resumed turn's retrieval tools hand the contextualiser /
        // DRIFT no entity, and an unscoped resume loses its thread fallback.
        scopeLabel: resumeCtx.scopeLabel,
        assistantId,
        clientContext,
        userMessageId,
        seedContexts,
        messages,
        dataLimits: await this.boundDataLimits(contentScope ?? {}, resumeCtx),
        inlineEntityLinks: this.inlineEntityLinks(),
        ...(offeredSkills ? { offeredSkills, question: startMessage?.content ?? "" } : {}),
      });
    } catch (err) {
      // Expired or missing checkpoint (or any resume failure): the action can
      // never complete — mark it failed and surface a clear 409 (spec §4).
      await this.assistantActionRepo.resolveStatus({ id: params.actionId, from: resolvedTo, to: "failed" });
      this.assistantLogger.error(
        `resolveAction: resume failed for action=${params.actionId} thread=${action.threadId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ConflictException("Could not resume this action — please ask again.");
    }

    // Approved + resumed successfully → the destructive tool ran: executed.
    // The truth of "executed" is the resume returning, NOT message persistence
    // — transition immediately so the status never lies if persistence fails.
    // Denied stays `denied` (set by the guard above).
    //
    // Unless the tool refused: a write tool reports a refusal as a returned
    // error rather than a throw, so the resume returns normally with nothing
    // written. Marking that `executed` tells the user an action happened that
    // did not.
    if (params.approved) {
      // Read off BOTH variants: a resume whose approved tool refused very often
      // pauses again on the model's next destructive proposal, and reading the
      // error only off `completed` would drop it and mark this action executed.
      const actionError = result.actionError;
      if (actionError) {
        this.assistantLogger.warn(
          `resolveAction: action=${params.actionId} was approved but the tool returned an error: ${actionError}`,
        );
      }
      await this.assistantActionRepo.resolveStatus({
        id: params.actionId,
        from: "approved",
        to: actionError ? "failed" : "executed",
      });
    }

    let outcome: { assistantMessage: AssistantMessage; toolCalls: ToolCallRecord[]; action?: AssistantAction };
    try {
      const nextPosition = await this.assistantMessageRepo.getNextPosition({ assistantId });
      outcome = await this.persistOperatorOutcome({
        assistantId,
        threadId: action.threadId,
        userModuleIds,
        contentScope,
        result,
        position: nextPosition,
      });
    } catch (err) {
      // The tool already ran and the action is correctly `executed`; the answer
      // could not be persisted. Log the orphaned answer so it is recoverable.
      this.assistantLogger.error(
        `resolveAction: action=${params.actionId} executed but persisting the answer failed — orphaned operator result: ${JSON.stringify(result)}`,
        err instanceof Error ? err.stack : undefined,
      );
      throw err;
    }
    const updatedAction = await this.assistantActionRepo.findById({ id: params.actionId });

    // Live update for any open chat on this thread — best-effort: a transport
    // hiccup must not fail a request whose action executed and persisted.
    try {
      const document = await this.jsonApiService.buildSingle(
        AssistantMessageDescriptor.model,
        outcome.assistantMessage,
      );
      await this.filterForReader(document);
      await this.webSocketService.sendMessageToUser(userId, "assistant:message", document);
    } catch (err) {
      this.assistantLogger.warn(
        `resolveAction: websocket push failed for action=${params.actionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.assistantLogger.log(
      `resolveAction: action=${params.actionId} approved=${params.approved} outcome=${result.kind}`,
    );

    // A resumed run can freeze again on a further destructive call: the new
    // pending action supersedes the (now executed) original in the response.
    return { assistantMessage: outcome.assistantMessage, action: outcome.action ?? updatedAction };
  }

  /**
   * Expires one overdue pending action and settles the pending mention links its
   * run left in saved records. Called by AssistantActionExpiryCron, once per
   * action, inside a CLS context that already holds `isAutomatedJob` and the
   * action's `companyId`.
   *
   * The settle acts as the thread owner (set as CLS `userId`), in the scope the
   * run had, rebuilt from the stored userModuleIds / contentScope as
   * resolveAction rebuilds it. It never reads the action through `findById`: that
   * read is owner-checked and returns nothing without a request user. An action
   * with no owner is expired and not settled.
   */
  async expireAndSettleAction(params: {
    assistantActionId: string;
    companyId: string;
    threadId: string;
    ownerId?: string;
    userModuleIds?: string;
    contentScope?: string;
  }): Promise<void> {
    // Settle first, expire last: an action stays pending until its links are settled,
    // so a settle that throws (a checkpointer read failing) is retried by the next
    // sweep. Settling twice is harmless: only this run's pending ids are touched.
    if (params.ownerId) {
      await this.settleExpiredRun({ ...params, ownerId: params.ownerId });
    } else {
      this.assistantLogger.warn(
        `expireAndSettleAction: action=${params.assistantActionId} has no thread owner — expired without settling pending links`,
      );
    }

    await this.assistantActionRepo.expireAction({
      assistantActionId: params.assistantActionId,
      companyId: params.companyId,
    });
  }

  /**
   * The overdue pending actions of the CLS company, with what settling each run
   * needs. Called by AssistantActionExpiryCron once per company, which decides
   * when; this service decides what is due.
   */
  async findOverduePendingActions(): Promise<
    {
      assistantActionId: string;
      companyId: string;
      threadId: string;
      ownerId?: string;
      userModuleIds?: string;
      contentScope?: string;
    }[]
  > {
    return this.assistantActionRepo.findOverduePendingActions();
  }

  private async settleExpiredRun(params: {
    assistantActionId: string;
    companyId: string;
    threadId: string;
    ownerId: string;
    userModuleIds?: string;
    contentScope?: string;
  }): Promise<void> {
    this.clsService.set("userId", params.ownerId);

    let userModuleIds: string[] = [];
    try {
      userModuleIds = params.userModuleIds ? JSON.parse(params.userModuleIds) : [];
    } catch {
      this.assistantLogger.warn(
        `expireAndSettleAction: corrupt userModuleIds JSON on action=${params.assistantActionId} — defaulting to []`,
      );
    }
    let contentScope: { contentId?: string; contentType?: string } | undefined;
    try {
      contentScope = params.contentScope ? JSON.parse(params.contentScope) : undefined;
    } catch {
      this.assistantLogger.warn(
        `expireAndSettleAction: corrupt contentScope JSON on action=${params.assistantActionId} — proceeding without content scope`,
      );
    }

    const ctx = this.buildTurnContext({
      companyId: params.companyId,
      userId: params.ownerId,
      userModuleIds,
      boundContent: this.toBoundContent(contentScope ?? {}),
    });

    await this.operator.settlePendingLinks({
      threadId: params.threadId,
      companyId: params.companyId,
      userId: params.ownerId,
      userModuleIds,
      scopeId: ctx.scopeId,
      scopeType: ctx.scopeType,
    });
  }

  /**
   * A thread as the reader may see it today: figure results on messages carried in `included`
   * are filtered (spec C14). The inherited `patch` returns through this method.
   */
  async findById(params: { id: string }): Promise<JsonApiSingleDocument> {
    const document = await super.findById(params);
    await this.filterForReader(document);
    return document;
  }

  /** The reader's threads, with figure results filtered as in `findById` (spec C14). */
  async find(
    params: Parameters<AbstractService<Assistant, typeof AssistantDescriptor.relationships>["find"]>[0],
  ): Promise<JsonApiListDocument> {
    const document = await super.find(params);
    await this.filterForReader(document);
    return document;
  }

  /**
   * Drops from a built document what the reader may not see today. Public for the approval endpoint:
   * a paused run can cite records it read days earlier.
   */
  async filterForReader(document: JsonApiSingleDocument | JsonApiListDocument): Promise<void> {
    await filterUnreadableRecordsInDocument(document, this.entityServices);
    await filterFigureResultsInDocument(document, (moduleId) =>
      this.jsonApiService.fieldAccessResolver.allows({ moduleId, action: "read" }),
    );
  }

  /**
   * List the threads bound to one resource (e.g. every assistant thread for a
   * project). Delegates to the inherited `findByRelated` over the `content`
   * relationship — the BOUND_TO traversal already exists, so there is no new
   * Cypher here and company/owner RBAC still comes from the repository.
   */
  async findByBoundContent(params: { boundType: string; boundId: string; query: any }): Promise<JsonApiListDocument> {
    const model = modelRegistry.getByType(params.boundType);
    if (!model) {
      throw new BadRequestException(`Unknown resource type "${params.boundType}" for boundType.`);
    }

    const paginator = new JsonApiPaginator(params.query);
    // `findByRelatedEdge`, not `findByRelated`: the latter derives the target
    // label from `relationships.content.model`, which for this polymorphic edge
    // is the `assistantMeta` placeholder, so it would look for
    // `(:Assistant { id: <project-uuid> })` and always return nothing. This
    // variant takes the edge spec explicitly, with the label resolved from the
    // model registry.
    const data = await this.repository.findByRelatedEdge({
      cypherLabel: "BOUND_TO",
      cypherDirection: "out",
      relatedLabel: model.labelName,
      relatedId: params.boundId,
      cursor: paginator.generateCursor(),
    });

    const document = await this.jsonApiService.buildList(AssistantDescriptor.model, data, paginator);
    await this.filterForReader(document);
    return document;
  }

  /**
   * The resource a thread is bound to (its `BOUND_TO` edge), or `undefined`
   * for an unbound thread. Reads the Assistant through the inherited,
   * company-scoped `findById` and takes `{ id, type }` from the typed `content`
   * relationship. For callers that must judge the thread's stored scope, not
   * whatever a request body claims.
   */
  async findBoundContent(params: { assistantId: string }): Promise<{ id: string; type: string } | undefined> {
    const assistant = await this.repository.findById({ id: params.assistantId });
    return this.boundContentOf(assistant.content);
  }

  /**
   * The `{ id, type }` of a hydrated `BOUND_TO` target, typed by its JSON:API type. A hydrated
   * record's own `type` is its first Neo4j label, lowercased, which the graph catalog does not
   * know; the catalog entity of that label is looked up instead. Several descriptors can share a
   * label (a projection, a lookup): the one that is a scope root wins, as a thread is bound to a root.
   */
  private boundContentOf(content: unknown): { id: string; type: string } | undefined {
    const record = content as { id?: string; type?: string; labels?: string[] } | undefined;
    if (!record?.id || !record?.type) return undefined;
    if (this.graphCatalog.hasType(record.type)) return { id: record.id, type: record.type };
    const labels = new Set((record.labels?.length ? record.labels : [record.type]).map((label) => label.toLowerCase()));
    const matches = this.graphCatalog.getAllEntities().filter((entity) => labels.has(entity.labelName.toLowerCase()));
    const root = matches.find((entity) => entity.scope?.path.length === 0 && entity.scope.rootType === entity.type);
    return { id: record.id, type: (root ?? matches[0])?.type ?? record.type };
  }

  /**
   * Build the run's UserContext once per turn. `scopeId`/`scopeType` are set
   * only when the thread is bound to a catalogued scope ROOT (a descriptor
   * whose compiled scope chain is empty, e.g. a project). A thread bound to
   * something further down a chain still gets content scope, but not a
   * transitive run scope — the guard has no root to confine the run to.
   */
  private buildTurnContext(params: {
    companyId: string;
    userId: string;
    userModuleIds: string[];
    boundContent?: { type: string; id: string };
  }): UserContext {
    const ctx: UserContext = {
      companyId: params.companyId,
      userId: params.userId,
      userModuleIds: params.userModuleIds,
    };

    const bound = params.boundContent;
    if (!bound?.type || !bound?.id) return this.publishScope(ctx);

    const scope = this.graphCatalog.getEntityDetail(bound.type, params.userModuleIds)?.scope;
    if (scope && scope.path.length === 0 && scope.rootType === bound.type) {
      ctx.scopeId = bound.id;
      ctx.scopeType = bound.type;
      // The catalog already resolved the root's Neo4j label; carrying it means
      // cost attribution never has to re-derive it from the JSON:API type.
      ctx.scopeLabel = scope.rootLabel;
    } else {
      this.assistantLogger.warn(
        `buildTurnContext: bound type "${bound.type}" is not a catalogued scope root — the turn runs unscoped.`,
      );
    }
    return this.publishScope(ctx);
  }

  /**
   * Publishes the turn's scope to CLS, where RETRIEVAL reads it.
   *
   * This is the choke point on purpose: every entry point that starts a turn —
   * ask, append, regenerate, operator run, operator resume — builds its context
   * here, so a new one cannot be added that forgets to declare its scope. The
   * key is written on EVERY turn, `undefined` included: leaving a previous
   * turn's value in place would scope this turn to the wrong root, which is
   * worse than not scoping it at all.
   */
  private publishScope(ctx: UserContext): UserContext {
    this.clsService.set(
      AGENT_SCOPE_CLS_KEY,
      ctx.scopeId && ctx.scopeType
        ? ({ id: ctx.scopeId, type: ctx.scopeType, label: ctx.scopeLabel ?? "" } satisfies AgentScope)
        : undefined,
    );
    return ctx;
  }

  /**
   * Second check of a client context behind the DTO, for callers that bypass
   * the controllers. Throws 400 `invalid_client_context` for a present value of
   * the wrong shape, before the turn writes anything.
   */
  private assertClientContext(value: unknown): AssistantClientContext | undefined {
    if (value === undefined || value === null) return undefined;
    if (!isAssistantClientContext(value)) throw new BadRequestException("invalid_client_context");
    return value;
  }

  /**
   * Collects seed-context blocks from the app-registered providers for one
   * turn. Documentation turns — help mode and handbook mode alike — are never
   * seeded: a seed provider supplies the app's own domain context (the open
   * proceeding, the selected client), which is exactly the material a question
   * about the documentation is not asking about. A provider returning null
   * contributes nothing; a provider that throws is logged and skipped — the
   * turn must run (unseeded) no matter what a provider does.
   */
  private async collectSeedContexts(params: {
    ctx: UserContext;
    contentScope: { contentId?: string; contentType?: string };
    question: string;
    howToMode?: boolean;
    limitToHowToId?: string;
    handbookMode?: boolean;
    limitToHandbookPageId?: string;
    assistantId?: string;
    clientContext?: AssistantClientContext;
  }): Promise<AssistantSeedContext[]> {
    if (!this.seedContextProviders?.length) return [];
    if (params.howToMode || params.limitToHowToId) return [];
    if (params.handbookMode || params.limitToHandbookPageId) return [];
    const collected: AssistantSeedContext[] = [];
    for (const provider of this.seedContextProviders) {
      try {
        const seed = await provider.provide({
          companyId: params.ctx.companyId,
          userId: params.ctx.userId,
          userModuleIds: params.ctx.userModuleIds,
          scopeId: params.ctx.scopeId,
          scopeType: params.ctx.scopeType,
          contentId: params.contentScope.contentId,
          contentType: params.contentScope.contentType,
          question: params.question,
          assistantId: params.assistantId,
          clientContext: params.clientContext,
        });
        if (seed) collected.push(seed);
      } catch (err) {
        this.assistantLogger.warn(
          `seed context provider failed — skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return collected;
  }

  /**
   * Retrieval limits the app derives from the content a thread is bound to
   * (e.g. the records of a bound proceeding). Empty for an unbound turn or
   * when no provider is registered. A provider that throws is logged and
   * ignored — the same policy as `collectSeedContexts`: the turn must run.
   */
  private async boundDataLimits(
    contentScope: { contentId?: string; contentType?: string },
    ctx: UserContext,
  ): Promise<Partial<DataLimits>> {
    if (!contentScope.contentId || !contentScope.contentType || !this.dataLimitsProvider) return {};
    try {
      return await this.dataLimitsProvider.forBoundContent({
        type: contentScope.contentType,
        id: contentScope.contentId,
        userId: ctx.userId,
        companyId: ctx.companyId,
      });
    } catch (err) {
      this.assistantLogger.warn(
        `data limits provider failed — turn runs without bound limits: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {};
    }
  }

  /** Whether answers may carry inline `mention://type/id` links (app config, default off). */
  private inlineEntityLinks(): boolean {
    return this.configService.get<ConfigAssistantInterface>("assistant")?.inlineEntityLinks === true;
  }

  /**
   * Write the `BOUND_TO` edge that scopes a thread to a resource.
   *
   * Deliberately NOT part of the `createFromDTO` call above: `BOUND_TO` is
   * polymorphic, so its descriptor entry carries `assistantMeta` as a
   * placeholder model. The generic create path reads `rel.model.labelName` to
   * validate the target and to build the edge, so a Project id sent that way
   * is looked up as `(:Assistant { id: … })` and 400s with "One or more
   * related nodes do not exist."
   *
   * The label is resolved from the model registry — the same registry the
   * descriptor's own polymorphic discriminator uses on the read path — so an
   * unregistered type fails loudly here rather than writing a dangling edge.
   */
  private async attachBoundContent(
    assistantId: string,
    boundContent: { type: string; id: string } | undefined,
    targetLabel: string | undefined,
  ): Promise<void> {
    if (!boundContent || !targetLabel) return;

    await (this.repository as AssistantRepository).bindContent({
      assistantId,
      targetLabel,
      targetId: boundContent.id,
    });
  }

  /**
   * Validate a requested binding and return the target's Neo4j label. Called
   * before the Assistant is created, so a refused bind writes nothing.
   *
   * The label is resolved from the model registry — the same registry the
   * descriptor's own polymorphic discriminator uses on the read path — so an
   * unregistered type fails loudly here rather than writing a dangling edge.
   */
  private async validateBoundContent(boundContent?: { type: string; id: string }): Promise<string | undefined> {
    if (!boundContent) return undefined;

    const model = modelRegistry.getByType(boundContent.type);
    if (!model) {
      throw new BadRequestException(`Unknown resource type "${boundContent.type}" for the assistant's bound content.`);
    }

    // App-provided access check: with no guard bound, every bind is accepted.
    if (
      this.bindGuard &&
      !(await this.bindGuard.canBind({
        type: boundContent.type,
        id: boundContent.id,
        userId: this.clsService.get("userId"),
        companyId: this.clsService.get("companyId"),
      }))
    ) {
      throw new ForbiddenException("You cannot bind an assistant to this resource.");
    }

    await this.assertBindable({ ...boundContent, label: model.labelName });
    return model.labelName;
  }

  /**
   * The thread will return the bound record, so the caller must be able to read it: its own service
   * answers (company, permissions, the entity's read rule), and an unreadable record looks like a
   * missing one. A type with no registered service still has to belong to the caller's company.
   */
  private async assertBindable(params: { type: string; id: string; label: string }): Promise<void> {
    const service = this.entityServices.get(params.type);
    if (!service) {
      await (this.repository as AssistantRepository).assertBindTarget({ label: params.label, id: params.id });
      return;
    }
    const readable = await service.findReadableIds({ ids: [params.id] });
    if (!readable.includes(params.id)) throw new NotFoundException("The assistant's bound content was not found.");
  }

  private toContentScope(boundContent?: { type: string; id: string }): {
    contentId?: string;
    contentType?: string;
  } {
    return boundContent ? { contentId: boundContent.id, contentType: boundContent.type } : {};
  }

  private toBoundContent(contentScope: {
    contentId?: string;
    contentType?: string;
  }): { type: string; id: string } | undefined {
    return contentScope.contentId && contentScope.contentType
      ? { type: contentScope.contentType, id: contentScope.contentId }
      : undefined;
  }

  /**
   * Derive from a user message: the markdown to persist (mention links kept, so
   * the thread can re-render them), a plain-text form for the thread title, and
   * the validated entity mentions to pin into the turn's focus context.
   *
   * Plain-text input passes straight through, so apps without a rich composer
   * are unaffected.
   */
  private async resolveUserTurnInput(params: {
    rawContent: string;
    ctx: UserContext;
  }): Promise<{ content: string; plainText: string; pinned: ExtractedMention[] }> {
    const nodes = parseBlockNoteDocument(params.rawContent);
    if (!nodes) return { content: params.rawContent, plainText: params.rawContent, pinned: [] };

    const content = this.blockNote.convertToMarkdown({ nodes, preserveMentions: true });
    // Alias-only rendering: what a human reads. Used for the thread title so it
    // does not show raw `[Name](mention://articles/<uuid>)` markup.
    const plainText = this.blockNote.convertToMarkdown({ nodes });
    const pinned = await this.mentions.validate({
      mentions: this.mentions.extract(nodes),
      ctx: params.ctx,
    });
    return { content, plainText, pinned };
  }

  /**
   * Materialise REFERENCES edges from the USER message to the entities that
   * message named. The reference metadata is fixed: a mention is an explicit,
   * maximally relevant pointer, not a ranked retrieval hit.
   */
  private async linkPinnedMentions(params: { messageId: string; pinned: ExtractedMention[] }): Promise<void> {
    if (!params.pinned.length) return;
    const references: EntityReference[] = params.pinned.map((mention) => ({
      type: mention.type,
      id: mention.id,
      relevance: 100,
      reason: "Named explicitly by the user in this message.",
    }));
    await this.assistantMessageRepo.linkReferences({ messageId: params.messageId, references });
  }

  /**
   * Drop records that fall outside the run's scope root, grouping by JSON:API
   * type so `ScopeGuard` can build one predicate per type. A no-op for an
   * unscoped run — `ScopeGuard.filter` returns everything in that case, so the
   * short-circuit only avoids a pointless round trip.
   */
  private async filterByScope<T extends Record<string, unknown>>(records: T[], ctx: UserContext): Promise<T[]> {
    if (!ctx.scopeId || !ctx.scopeType || records.length === 0) return records;

    const byType = new Map<string, Array<T & { id: string }>>();
    for (const record of records) {
      const type = typeof record.type === "string" ? record.type : undefined;
      const id = typeof record.id === "string" ? record.id : undefined;
      if (!type || !id) continue;
      const bucket = byType.get(type) ?? [];
      bucket.push(record as T & { id: string });
      byType.set(type, bucket);
    }

    const kept = new Set<T>();
    for (const [type, bucket] of byType) {
      const allowed = await this.scopeGuard.filter({ type, records: bucket, ctx });
      for (const record of allowed) kept.add(record);
    }
    return records.filter((record) => kept.has(record));
  }

  /**
   * Resolve the content scope from the assistant's BOUND_TO relationship if
   * loaded.
   */
  private async resolveContentScope(assistantId: string): Promise<{ contentId?: string; contentType?: string }> {
    try {
      const assistant = await this.repository.findById({ id: assistantId });
      return this.toContentScope(this.boundContentOf(assistant.content));
    } catch {
      // If load fails, proceed without content scope.
      return {};
    }
  }

  /**
   * The active skills offered to an operator turn, or undefined when the turn
   * gets none: no provider bound (the app has no Skill module), or a turn
   * limited to a how-to page. A provider failure degrades to no skills with a
   * warning, so a skill lookup can never fail a turn or an approval.
   */
  private async collectOfferedSkills(params: {
    howToMode?: boolean;
    limitToHowToId?: string;
  }): Promise<AssistantSkillSummary[] | undefined> {
    if (!this.skillProvider || params.howToMode || params.limitToHowToId) return undefined;
    try {
      return await this.skillProvider.listActive();
    } catch (err) {
      this.assistantLogger.warn(
        `collectOfferedSkills: could not list the active skills — proceeding without skills: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  /**
   * The skill names earlier answers of the thread used (`skillsUsed` on assistant
   * messages), in order of first use, without duplicates.
   */
  private carriedSkillNames(priorMessages: AssistantMessage[]): string[] {
    const names: string[] = [];
    for (const message of priorMessages) {
      if (message.role !== "assistant") continue;
      for (const name of message.skillsUsed ?? []) {
        if (typeof name === "string" && name && !names.includes(name)) names.push(name);
      }
    }
    return names;
  }

  /**
   * Runs a single operator turn. Builds the exact message list the responder
   * path builds ([hydration system message?, ...trimmed priors, question])
   * and invokes the checkpointed operator graph under `threadId`.
   */
  private async runOperatorTurn(params: {
    ctx: UserContext;
    priorMessages: AssistantMessage[];
    question: string;
    pinned: ExtractedMention[];
    assistantId: string;
    threadId: string;
    contentScope: { contentId?: string; contentType?: string };
    howToMode?: boolean;
    limitToHowToId?: string;
    clientContext?: AssistantClientContext;
    userMessageId?: string;
    /** The message as the user reads it (no mention links): where "/name" skill names are found. */
    questionText: string;
  }): Promise<OperatorRunResult> {
    const now = new Date();
    this.clsService.set("assistantTurnContext", {
      assistantId: params.assistantId,
      turnStartedAt: now.toISOString().slice(0, 19).replace(/[T:]/g, "-"),
    });

    const hydrationContent = await this.buildHydrationMessage(params.priorMessages, params.ctx, params.pinned);

    const trimmed = await this.historyMessages(params.priorMessages.slice(-MAX_MESSAGES_TO_LLM));

    const messages: MessageInterface[] = [
      ...(hydrationContent ? [{ type: AgentMessageType.System, content: hydrationContent }] : []),
      ...trimmed,
      { type: AgentMessageType.User, content: params.question },
    ];

    const seedContexts = await this.collectSeedContexts({
      ctx: params.ctx,
      contentScope: params.contentScope,
      question: params.question,
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
      assistantId: params.assistantId,
      clientContext: params.clientContext,
    });

    const offeredSkills = await this.collectOfferedSkills({
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
    });
    const namedSkillNames = offeredSkills
      ? extractNamedSkills(
          params.questionText,
          offeredSkills.map((s) => s.name),
        )
      : undefined;
    // A loaded skill stays for the rest of the conversation: the skills earlier
    // answers used are handed on by name and read again through the company's
    // provider, which leaves out any skill since removed or switched off.
    const carriedSkillNames = offeredSkills ? this.carriedSkillNames(params.priorMessages) : undefined;

    return await this.operator.run({
      ...(offeredSkills ? { offeredSkills, namedSkillNames, carriedSkillNames } : {}),
      companyId: params.ctx.companyId,
      userId: params.ctx.userId,
      userModuleIds: params.ctx.userModuleIds,
      contentId: params.contentScope.contentId,
      contentType: params.contentScope.contentType,
      scopeId: params.ctx.scopeId,
      scopeType: params.ctx.scopeType,
      scopeLabel: params.ctx.scopeLabel,
      assistantId: params.assistantId,
      messages,
      question: params.question,
      threadId: params.threadId,
      clientContext: params.clientContext,
      userMessageId: params.userMessageId,
      seedContexts,
      dataLimits: await this.boundDataLimits(params.contentScope, params.ctx),
      inlineEntityLinks: this.inlineEntityLinks(),
    });
  }

  /**
   * Persist the outcome of an operator turn (initial run or resume).
   *
   * - `completed` → assistant message + REFERENCES/CITES edges, exactly like
   *   the responder path (the operator result carries no UnifiedTrace, so
   *   `setTrace` is not called).
   * - `pending_approval` → an `approval-request` assistant message carrying
   *   the human-readable summary, plus a `pending` AssistantAction linked to
   *   it, expiring after `operator.approvalTtlDays` from app config (default 7).
   */
  private async persistOperatorOutcome(params: {
    assistantId: string;
    threadId: string;
    userModuleIds: string[];
    contentScope?: { contentId?: string; contentType?: string };
    result: OperatorRunResult;
    position: number;
  }): Promise<{ assistantMessage: AssistantMessage; toolCalls: ToolCallRecord[]; action?: AssistantAction }> {
    const assistantMessageId = randomUUID();

    if (params.result.kind === "completed") {
      const { result } = params;
      await this.assistantMessages.createFromDTO({
        data: {
          type: assistantMessageMeta.type,
          id: assistantMessageId,
          attributes: {
            role: "assistant",
            content: result.answer,
            position: params.position,
            suggestedQuestions: result.questions,
            inputTokens: result.tokens.input,
            outputTokens: result.tokens.output,
            skillsUsed: result.skillsUsed ?? [],
          },
          relationships: {
            assistant: { data: { type: assistantMeta.type, id: params.assistantId } },
          },
        },
      });

      if (result.references.length) {
        await this.assistantMessageRepo.linkReferences({
          messageId: assistantMessageId,
          references: result.references,
        });
      }
      if (result.citations.length) {
        await this.assistantMessageRepo.linkCitations({
          messageId: assistantMessageId,
          citations: result.citations.map((c) => ({ chunkId: c.chunkId, relevance: c.relevance, reason: c.reason })),
        });
      }
      await this.storeFigureResults(assistantMessageId, result.toolCalls);
      const assistantMessage = await this.assistantMessageRepo.findById({ id: assistantMessageId });
      return { assistantMessage, toolCalls: withoutFigures(result.toolCalls) };
    }

    // pending_approval — freeze: approval-request message + pending action.
    const { result } = params;
    await this.assistantMessages.createFromDTO({
      data: {
        type: assistantMessageMeta.type,
        id: assistantMessageId,
        attributes: {
          role: "assistant",
          content: result.summary,
          position: params.position,
          messageType: "approval-request",
        },
        relationships: {
          assistant: { data: { type: assistantMeta.type, id: params.assistantId } },
        },
      },
    });
    const ttlDays =
      this.configService.get<ConfigOperatorInterface>("operator")?.approvalTtlDays ??
      OPERATOR_DEFAULT_APPROVAL_TTL_DAYS;
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
    const hasContentScope = !!(params.contentScope?.contentId || params.contentScope?.contentType);

    const action = await this.assistantActions.createPendingAction({
      toolName: result.toolName,
      toolArgs: JSON.stringify(result.toolArgs),
      // The name-resolved rendering the approval card shows. `toolArgs` stays
      // the raw audit copy — it carries ids, which must never be displayed.
      ...(result.proposal ? { proposal: JSON.stringify(result.proposal) } : {}),
      summary: result.summary,
      threadId: params.threadId,
      userModuleIds: JSON.stringify(params.userModuleIds),
      ...(hasContentScope ? { contentScope: JSON.stringify(params.contentScope) } : {}),
      expiresAt,
      assistantId: params.assistantId,
      messageId: assistantMessageId,
    });

    // Read the message only AFTER createPendingAction has written the
    // (AssistantMessage)-[:REQUESTED_IN]->(AssistantAction) edge: reading it
    // first serialises a message with no `action` relationship, so the client
    // never learns the actionId and renders a plain bubble with no
    // Approve / Deny buttons.
    const assistantMessage = await this.assistantMessageRepo.findById({ id: assistantMessageId });

    return { assistantMessage, toolCalls: [], action };
  }

  /**
   * Load the most recent N messages for an Assistant, ordered chronologically
   * (position ASC). Used to build the LLM prompt without pulling full history.
   */
  private async loadRecentMessages(params: { assistantId: string; limit: number }): Promise<AssistantMessage[]> {
    const all = await this.assistantMessageRepo.findByRelated({
      relationship: AssistantMessageDescriptor.relationshipKeys.assistant,
      id: params.assistantId,
      cursor: { limit: params.limit },
      orderBy: "position DESC",
    } as any);
    return (all as AssistantMessage[]).slice(0, params.limit).reverse();
  }

  /**
   * Runs a single agent turn. Builds a message list of:
   *   [ optional reference-memory system message, ...prior messages, new user message ]
   * and invokes the unified responder. Returns the assistant reply metadata.
   */
  private async runAgentTurn(params: {
    ctx: UserContext;
    priorMessages: AssistantMessage[];
    newUserMessage: { role: "user"; content: string };
    pinned: ExtractedMention[];
    assistantId?: string;
    contentScope: { contentId?: string; contentType?: string };
    howToMode?: boolean;
    limitToHowToId?: string;
    handbookMode?: boolean;
    limitToHandbookPageId?: string;
    clientContext?: AssistantClientContext;
    userMessageId?: string;
  }): Promise<AgentTurnResult> {
    // Anchor every LLMService.call() in this turn to the same assistant/turn
    // pair so the dumper can group dumps under
    // .llm-dumps/<date>/<assistantId>/<turn-time>/.
    if (params.assistantId) {
      const now = new Date();
      this.clsService.set("assistantTurnContext", {
        assistantId: params.assistantId,
        turnStartedAt: now.toISOString().slice(0, 19).replace(/[T:]/g, "-"),
      });
    }

    const hydrationContent = await this.buildHydrationMessage(params.priorMessages, params.ctx, params.pinned);

    const trimmed = await this.historyMessages(params.priorMessages.slice(-MAX_MESSAGES_TO_LLM));

    const messages: MessageInterface[] = [
      ...(hydrationContent ? [{ type: AgentMessageType.System, content: hydrationContent }] : []),
      ...trimmed,
      { type: AgentMessageType.User, content: params.newUserMessage.content },
    ];

    const seedContexts = await this.collectSeedContexts({
      ctx: params.ctx,
      contentScope: params.contentScope,
      question: params.newUserMessage.content,
      howToMode: params.howToMode,
      limitToHowToId: params.limitToHowToId,
      handbookMode: params.handbookMode,
      limitToHandbookPageId: params.limitToHandbookPageId,
      assistantId: params.assistantId,
      clientContext: params.clientContext,
    });

    const response = await this.responder.run({
      companyId: params.ctx.companyId,
      userId: params.ctx.userId,
      userModuleIds: params.ctx.userModuleIds,
      contentId: params.contentScope.contentId,
      contentType: params.contentScope.contentType,
      scopeId: params.ctx.scopeId,
      scopeType: params.ctx.scopeType,
      scopeLabel: params.ctx.scopeLabel,
      assistantId: params.assistantId,
      dataLimits: {
        howToMode: params.howToMode,
        limitToHowToId: params.limitToHowToId,
        handbookMode: params.handbookMode,
        limitToHandbookPageId: params.limitToHandbookPageId,
        ...(await this.boundDataLimits(params.contentScope, params.ctx)),
      },
      messages,
      question: params.newUserMessage.content,
      seedContexts,
      inlineEntityLinks: this.inlineEntityLinks(),
    });

    return {
      id: randomUUID(),
      role: "assistant",
      content: response.answer.answer,
      createdAt: new Date().toISOString(),
      references: response.references ?? [],
      sources: response.sources ?? [],
      suggestedQuestions: response.answer?.questions ?? [],
      tokens: response.tokens ?? { input: 0, output: 0 },
      toolCalls: response.graphContext?.toolCalls ?? [],
      trace: response.trace,
    };
  }

  /**
   * Prior messages as the model receives them. An answer with stored figure results gets each
   * result's reading and totals appended, after the drop of what the reader may no longer see
   * (spec C14, C23); the stored content itself is unchanged.
   */
  private async historyMessages(messages: AssistantMessage[]): Promise<MessageInterface[]> {
    let locale: Promise<string> | undefined;
    const allows = (moduleId: string) => this.jsonApiService.fieldAccessResolver.allows({ moduleId, action: "read" });
    return Promise.all(
      messages.map(async (m) => {
        const type = this.roleToType(m.role);
        if (m.role !== "assistant" || !m.figureResults) return { type, content: m.content };
        locale ??= this.resolveLocale();
        const text = await figureResultsHistoryText(m.figureResults, allows, await locale);
        return { type, content: text ? `${m.content}\n\n${text}` : m.content };
      }),
    );
  }

  private async resolveLocale(): Promise<string> {
    return (await this.responseLanguage?.resolve()) ?? "en";
  }

  /** Stores the turn's figure results on its answer (spec C13); nothing when the turn produced none. */
  private async storeFigureResults(messageId: string, toolCalls: ToolCallRecord[]): Promise<void> {
    const figures = collectFigureResults(toolCalls);
    if (!figures.length) return;
    await this.assistantMessageRepo.setFigureResults({ messageId, figureResults: JSON.stringify(figures) });
  }

  /** The trace keeps the call inputs only: figure results are stored on their own field (spec C27). */
  private traceWithoutFigures(trace: UnifiedTrace): UnifiedTrace {
    if (!trace?.graph?.toolCalls) return trace;
    return { ...trace, graph: { ...trace.graph, toolCalls: withoutFigures(trace.graph.toolCalls) } };
  }

  private roleToType(role: "user" | "assistant" | "system"): AgentMessageType {
    switch (role) {
      case "user":
        return AgentMessageType.User;
      case "assistant":
        return AgentMessageType.Assistant;
      case "system":
        return AgentMessageType.System;
    }
  }

  /**
   * Two-tier hydration:
   *   - Focus: full records re-read for every {type,id} referenced by the most
   *     recent assistant message.
   *   - Background: id + label stubs for references from earlier messages.
   * Returns null when there is nothing to hydrate. On any unexpected error
   * the whole builder returns null so a single bad Neo4j hiccup does not
   * fail the chat turn.
   */
  private async buildHydrationMessage(
    messages: AssistantMessage[],
    ctx: UserContext,
    pinned: ExtractedMention[] = [],
  ): Promise<string | null> {
    if (messages.length === 0 && pinned.length === 0) return null;
    try {
      const userModuleIds = ctx.userModuleIds;
      const pairs = messages.length
        ? await this.assistantMessageRepo.findReferencedTypeIdPairs({
            messageIds: messages.map((m) => m.id),
          })
        : [];
      if (pairs.length === 0 && pinned.length === 0) return null;

      // The most recent assistant message is the focus anchor.
      const prevAssistantId = [...messages].reverse().find((m) => m.role === "assistant")?.id;

      // Partition references into focus (from previous assistant message) and
      // background (from any earlier message). Entity dedup on (type,id).
      const focusKeys = new Set<string>();
      const backgroundKeys = new Set<string>();
      const focusRefs: { type: string; id: string }[] = [];
      const backgroundRefs: { type: string; id: string }[] = [];

      // Entities the user named explicitly lead the focus tier: they are the
      // subject of the new question, so they must survive FOCUS_CAP and must
      // never be demoted to a background stub by an earlier mention.
      for (const mention of pinned) {
        const key = `${mention.type}/${mention.id}`;
        if (focusKeys.has(key)) continue;
        focusKeys.add(key);
        focusRefs.push({ type: mention.type, id: mention.id });
      }

      for (const p of pairs) {
        const key = `${p.type}/${p.id}`;
        if (prevAssistantId && p.messageId === prevAssistantId) {
          if (!focusKeys.has(key)) {
            focusKeys.add(key);
            focusRefs.push({ type: p.type, id: p.id });
          }
        } else if (!backgroundKeys.has(key)) {
          backgroundKeys.add(key);
          backgroundRefs.push({ type: p.type, id: p.id });
        }
      }
      // Anything also in focus must not appear in background.
      const backgroundOnly = backgroundRefs.filter((b) => !focusKeys.has(`${b.type}/${b.id}`));

      // Size caps.
      const FOCUS_CAP = 25;
      const BACKGROUND_CAP = 100;
      const focusCapped = focusRefs.slice(0, FOCUS_CAP);
      if (focusRefs.length > FOCUS_CAP) {
        this.assistantLogger.warn(`buildHydrationMessage: focus set capped at ${FOCUS_CAP} (had ${focusRefs.length})`);
      }
      const backgroundCapped = backgroundOnly.slice(0, BACKGROUND_CAP);
      if (backgroundOnly.length > BACKGROUND_CAP) {
        this.assistantLogger.warn(
          `buildHydrationMessage: background set capped at ${BACKGROUND_CAP} (had ${backgroundOnly.length})`,
        );
      }

      // Load focus records (full) and background records (project to label),
      // then drop anything outside the run's scope. Hydration is a data-access
      // point like any tool: a record from another project must never reach
      // the LLM just because an earlier turn referenced it.
      const focusRecords = await this.filterByScope(await this.loadFocusRecords(focusCapped, userModuleIds), ctx);
      const backgroundStubs = await this.filterByScope(
        await this.loadBackgroundStubs(backgroundCapped, userModuleIds),
        ctx,
      );

      // Diagnostic trace: in the dump it lets us see exactly which entities were
      // handed to the LLM as focus context (and whether any were bridges, since
      // bridge ids in focus are addressable directly without resolve_entity).
      const focusTrace = focusRecords.map((r: any) => ({
        type: r.type,
        id: r.id,
        isBridge: !!this.graphCatalog.getEntityDetail(r.type, userModuleIds)?.bridge,
      }));
      const backgroundTrace = backgroundStubs.map((s) => ({ type: s.type, id: s.id }));
      this.assistantLogger.log(
        `hydration: focus=${JSON.stringify(focusTrace)} background=${JSON.stringify(backgroundTrace)}`,
      );

      if (focusRecords.length === 0 && backgroundStubs.length === 0) return null;

      const sections: string[] = ["## Entities already in this conversation", ""];
      if (focusRecords.length > 0) {
        sections.push("### Full records from the previous answer");
        sections.push(
          'These are the entities your previous answer was about. When the user\'s new question refers to any of them — by name or implicitly ("these", "them", "other orders", "their invoices") — use their id directly. Do not call resolve_entity for a name that matches one of these.',
        );
        sections.push("");
        sections.push(JSON.stringify(focusRecords, null, 2));
        if (pinned.length > 0) {
          sections.push(
            "The user named some of these entities explicitly in the new question. Treat every entity listed above as already identified: use its id directly and do not call resolve_entity for its name.",
          );
        }
        sections.push("");
      }
      if (backgroundStubs.length > 0) {
        sections.push("### Other entities mentioned earlier in this conversation");
        sections.push(
          "These have been referenced in earlier turns. Recognise them if the user names them, and call read_entity(type, id) if you need their fields again.",
        );
        sections.push("");
        for (const s of backgroundStubs) {
          sections.push(s.label ? `- ${s.type}/${s.id} — "${s.label}"` : `- ${s.type}/${s.id}`);
        }
      }

      return sections.join("\n");
    } catch (err) {
      this.assistantLogger.error(
        `buildHydrationMessage failed — proceeding without hydration: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
      return null;
    }
  }

  private async loadFocusRecords(
    refs: { type: string; id: string }[],
    userModuleIds: string[],
  ): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    for (const ref of refs) {
      // Per-type module gate. getEntityDetail returns null when the type is
      // not accessible to the current userModuleIds.
      const detail = this.graphCatalog.getEntityDetail(ref.type, userModuleIds);
      if (!detail) continue;
      const svc = this.entityServices.get(ref.type);
      if (!svc) continue;
      try {
        const record: any = await svc.findRecordById({ id: ref.id });
        if (!record) continue;
        out.push({ ...this.stripFocusRecord(record), type: ref.type });
      } catch {
        // Deleted or RBAC-denied: drop silently.
        continue;
      }
    }
    return out;
  }

  /**
   * Strip a focus record's nested relationship objects down to {id, type, summary}
   * stubs. The hydration design rule (see bridge-entities spec) is that the focus
   * block carries the entity's own scalar fields plus id-stubs for relationships —
   * NOT a full one-hop expansion that includes the related node's own collections
   * (which are mapper-initialised to `[]` and look like authoritative empty data
   * to the LLM, causing it to skip the traverse and answer "empty" wrongly).
   */
  private stripFocusRecord(record: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (value === null || value === undefined) {
        result[key] = value;
        continue;
      }
      if (Array.isArray(value)) {
        result[key] = value.map((v) => this.stubRelatedRecord(v));
        continue;
      }
      if (typeof value === "object" && this.looksLikeRelatedRecord(value)) {
        result[key] = this.stubRelatedRecord(value);
        continue;
      }
      result[key] = value;
    }
    return result;
  }

  private looksLikeRelatedRecord(v: unknown): boolean {
    if (!v || typeof v !== "object") return false;
    const obj = v as Record<string, unknown>;
    return typeof obj.id === "string";
  }

  private stubRelatedRecord(v: unknown): unknown {
    if (!this.looksLikeRelatedRecord(v)) return v;
    const obj = v as Record<string, unknown>;
    const summarySource = obj.name ?? obj.number ?? obj.title ?? obj.id;
    const summary = typeof summarySource === "string" ? summarySource : String(summarySource ?? "");
    return {
      id: obj.id,
      type: obj.type ?? null,
      summary,
    };
  }

  private async loadBackgroundStubs(
    refs: { type: string; id: string }[],
    userModuleIds: string[],
  ): Promise<Array<{ type: string; id: string; label?: string }>> {
    const out: Array<{ type: string; id: string; label?: string }> = [];
    for (const ref of refs) {
      const detail = this.graphCatalog.getEntityDetail(ref.type, userModuleIds);
      if (!detail) continue;
      const labelField = detail.textSearchFields?.[0];
      const svc = this.entityServices.get(ref.type);
      if (!svc) continue;
      try {
        const record: any = await svc.findRecordById({ id: ref.id });
        if (!record) continue;
        const label = labelField ? (record[labelField] as string | undefined) : undefined;
        out.push({ type: ref.type, id: ref.id, ...(label ? { label } : {}) });
      } catch {
        continue;
      }
    }
    return out;
  }

  /**
   * Runs once a new thread and its first user message are persisted, before
   * the agent/operator turn:
   *   1. when the caller supplied no title and an ASSISTANT_TITLE_GENERATOR is
   *      bound, replaces the truncated-question title with the generated one;
   *   2. pushes `assistant:created` over the websocket so the client can list
   *      the thread and route to it while the turn is still running.
   *
   * Both steps are best-effort: a failure is logged and the request carries on
   * with the title it already has. The user message must exist before the
   * generator runs — token usage recording MATCHes it by id.
   */
  private async announceNewThread(params: {
    assistantId: string;
    userId: string;
    userMessageId: string;
    question: string;
    callerTitle?: string;
    boundLabel?: string;
  }): Promise<void> {
    if (!params.callerTitle?.trim() && this.titleGenerator) {
      try {
        const generated = (
          await this.titleGenerator.generate({
            question: params.question,
            userMessageId: params.userMessageId,
            boundLabel: params.boundLabel,
          })
        )?.trim();
        if (generated) {
          await this.patchFromDTO({
            data: {
              type: assistantMeta.type,
              id: params.assistantId,
              attributes: { title: generated },
            },
          });
        }
      } catch (err) {
        this.assistantLogger.warn(
          `announceNewThread: title generation failed for id=${params.assistantId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    try {
      const assistant = await this.repository.findById({ id: params.assistantId });
      const document = await this.jsonApiService.buildSingle(AssistantDescriptor.model, assistant);
      await this.webSocketService.sendMessageToUser(params.userId, "assistant:created", { assistant: document });
    } catch (err) {
      this.assistantLogger.warn(
        `announceNewThread: websocket push failed for id=${params.assistantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Tells the app-bound ASSISTANT_USER_MESSAGE_LISTENER, if any, that a user
   * turn was persisted. Best-effort: a failure is logged and the turn carries on.
   */
  private async notifyUserMessage(params: {
    userId: string;
    companyId: string;
    assistantId: string;
    boundContent?: { type: string; id: string };
  }): Promise<void> {
    if (!this.userMessageListener) return;
    try {
      await this.userMessageListener.onUserMessage(params);
    } catch (err) {
      this.assistantLogger.warn(
        `notifyUserMessage: listener failed for id=${params.assistantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Auto-generate a title from the first user message: trim to 60 chars on a
   * word boundary. Falls back to a hard 60-char cut if no suitable break exists.
   */
  private autoTitle(firstMessage: string): string {
    const trimmed = firstMessage.trim();
    if (trimmed.length <= 60) return trimmed;
    const at60 = trimmed.slice(0, 60);
    const lastSpace = at60.lastIndexOf(" ");
    return lastSpace > 30 ? at60.slice(0, lastSpace).trim() : at60.trim();
  }
}

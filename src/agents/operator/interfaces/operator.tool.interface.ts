import { DynamicStructuredTool } from "@langchain/core/tools";
import type { AssistantClientContext } from "../../../common/interfaces/assistant.client-context.interface";
import type { AssistantSkillSummary } from "../../../common/interfaces/assistant.skill.interface";
import { MessageInterface } from "../../../common/interfaces/message.interface";
import { DataLimits } from "../../../common/types/data.limits";
import type { FigureBinding } from "../../figures/interfaces/figure.interface";
import { ToolCallRecord, UserContext } from "../../graph/tools/tool.factory";

/**
 * One referenced record, resolved to a display name.
 *
 * `id` exists for React keys only and must NEVER be rendered: the approval card
 * shows names, never ids.
 */
export interface ProposalRef {
  id: string;
  /** JSON:API type, e.g. "articles". */
  type: string;
  /** Display name; `"(not found)"` when the id is unknown or out of scope. */
  label: string;
}

/**
 * Name-resolved description of a pending write, stored on the AssistantAction as
 * a JSON string and rendered by the approval card. `toolArgs` stays the raw
 * audit copy and is no longer used for display.
 */
// A type alias, not an interface: only an alias gets TypeScript's implicit index
// signature, which is what lets a proposal satisfy the hook's
// `Record<string, unknown>` return without a cast.
export type OperatorActionProposal = {
  /** JSON:API type of the record being written. */
  type: string;
  /** update / delete / link / unlink: the target record's name. Absent on create. */
  target?: ProposalRef;
  /**
   * create / update: the field values being written (raw, as the tool received them).
   * link: the edge values of each new target, keyed `edge:<targetId>:<field>`;
   * absent when the relationship has no edge fields.
   */
  attributes?: Record<string, unknown>;
  /** create: related records, resolved. The scope relationship (e.g. project) is STRIPPED here. */
  relationships?: Record<string, ProposalRef[]>;
  /** link / unlink: the relationship name. */
  relationship?: string;
  /** link / unlink: the resolved targets. */
  targets?: ProposalRef[];
  /**
   * link on a single link (one record only): the record the link replaces,
   * resolved. Absent when the relationship holds nothing yet, and on every other
   * proposal.
   */
  replaces?: ProposalRef[];
  /**
   * create: the attributes the user may edit on the approval card before
   * approving, by field name. `"richtext"` fields are presented in `attributes`
   * as a serialised BlockNote document string; `"text"` fields as plain text.
   * link: each new target's edge values, as `"text"`, keyed
   * `edge:<targetId>:<field>` like their `attributes`.
   * Absent on update / delete / unlink, and on a link without edge fields.
   */
  editable?: Record<string, OperatorEditableFieldKind>;
};

/** How an editable proposal field is edited on the approval card. */
export type OperatorEditableFieldKind = "text" | "richtext";

/** Field edits the user made on the approval card, by field name. */
export type OperatorApprovalEdits = Record<string, string>;

export interface OperatorToolDefinition {
  tool: DynamicStructuredTool;
  destructive: boolean;
  /** Human-readable line shown in the approval card. Required when destructive. */
  summarise?: (args: Record<string, unknown>) => string | Promise<string>;
  /**
   * Structured, name-resolved rendering of the pending write for the approval
   * card — an `OperatorActionProposal`. Optional: a tool without it (or one that
   * fails) simply produces no proposal and never blocks the approval.
   */
  present?: (args: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;
  /**
   * Pre-flight check, run BEFORE the approval interrupt. A non-null string is
   * returned to the model as a tool error and no approval is requested; `null`
   * lets the approval go ahead.
   *
   * Without it an invalid call is only refused when it executes — AFTER the user
   * approved it — so the user approves an action and nothing is written. It must
   * run the same checks the execution path runs and write nothing itself.
   */
  validate?: (args: Record<string, unknown>) => Promise<string | null>;
  /**
   * Merges the user's approval-card edits into the tool args, returning NEW args
   * (the input is never mutated). The operator runs `validate` again on the
   * result and invokes the tool with it. A destructive tool without it ignores
   * edits. `create_entity` takes field edits by field name; `link_entities` takes
   * edge-value edits keyed `edge:<targetId>:<field>` and writes them into
   * `edgeFields`.
   */
  applyEdits?: (args: Record<string, unknown>, edits: OperatorApprovalEdits) => Record<string, unknown>;
}

/** Chunk citation pushed into the per-turn recorder by retrieval tools. */
export interface OperatorChunkCitation {
  chunkId: string;
  relevance: number;
}

/**
 * ToolCallRecord extended with the chunk citations a retrieval tool collected.
 * Kept additive (operator-local) so the graph tools' recorder type is untouched.
 */
export interface OperatorToolCallRecord extends ToolCallRecord {
  citations?: OperatorChunkCitation[];
}

/** Per-turn context the operator retrieval tools are built with. */
export interface OperatorRetrievalContext extends UserContext {
  contentId?: string;
  contentType?: string;
  dataLimits: DataLimits;
  messages: MessageInterface[];
  /**
   * Id of the `Assistant` (thread) node this turn belongs to. `UserContext`
   * already carries the scope triple; this completes the attribution the
   * retrieval tools hand DOWN to the contextualiser / DRIFT, which bill their
   * caller. Optional — an absent one falls back to the scope root, and an
   * absent scope root means the sub-agent's spend is not recorded.
   */
  assistantId?: string;
  /**
   * The client context of the user message that started the turn (on an
   * approval resume: the message named by the thread id). Opaque to the
   * library; a tool must check every value it relies on against the caller.
   */
  clientContext?: AssistantClientContext;
  /** Id of the user message that started the turn. */
  userMessageId?: string;
  /**
   * Checkpoint thread id of the run (`<assistantId>:<userMessageId>`). The write
   * tools derive the run hash of pending mention ids (`new:<runHash>:<key>`) from it.
   */
  threadId?: string;
  /**
   * The thread's bound record as the figure tools see it, resolved by the
   * operator before it builds the tools: a record, null (unbound), or
   * "unreadable" (no figure is offered). Absent = unbound.
   */
  figureBound?: FigureBinding;
  /**
   * The reader's module ids as the field-access resolver answers them, resolved by the
   * operator with the binding (spec C10): get_figure and count_records only. Absent =
   * `userModuleIds`.
   */
  figureModuleIds?: string[];
  /** The reader's language for figure display text. Absent = "en". */
  locale?: string;
}

/**
 * Factory contract for app-contributed operator tools.
 * Built once per operator turn — like the built-ins — so contributed tools can
 * apply company scoping from the request context and record their calls into
 * the per-turn toolCalls audit trail.
 */
export interface OperatorToolContribution {
  /** Called once per operator turn with the request context and the per-turn tool-call recorder. */
  build(ctx: OperatorRetrievalContext, recorder: ToolCallRecord[]): OperatorToolDefinition;
}

/** Multi-provider DI token: consuming apps contribute OperatorToolContribution factories. */
export const OPERATOR_TOOLS = Symbol("OPERATOR_TOOLS");

/** Host hook: narrows the tool set of one operator turn. Unbound, every turn keeps the full set. */
export interface OperatorToolFilter {
  filter(definitions: OperatorToolDefinition[], ctx: OperatorRetrievalContext): OperatorToolDefinition[];
}

/** Optional DI token resolving to one OperatorToolFilter. */
export const OPERATOR_TOOL_FILTER = Symbol("OPERATOR_TOOL_FILTER");

export interface OperatorCapabilitySelection {
  /** Skills listed to the Assistant this turn. */
  skills: AssistantSkillSummary[];
  /** Names of skills to load before the Assistant starts. */
  preload: string[];
  /** Tools offered this turn. */
  tools: OperatorToolDefinition[];
}

/** Host hook: decides what applies to one operator turn. Unbound, everything is offered and nothing is preloaded. */
export interface OperatorCapabilitySelector {
  select(params: {
    question: string;
    skills: AssistantSkillSummary[];
    tools: OperatorToolDefinition[];
    ctx: OperatorRetrievalContext;
  }): Promise<OperatorCapabilitySelection>;
}

/** Optional DI token resolving to one OperatorCapabilitySelector. */
export const OPERATOR_CAPABILITY_SELECTOR = Symbol("OPERATOR_CAPABILITY_SELECTOR");

import { Inject, Injectable, Optional } from "@nestjs/common";
import { baseConfig } from "../../../config/base.config";
import { FigureToolContext, GetFigureTool } from "../../figures/tools/get-figure.tool";
import { CountRecordsTool } from "../../graph/tools/count-records.tool";
import { DescribeEntityTool } from "../../graph/tools/describe-entity.tool";
import { runHashOf } from "../../graph/services/mention-links";
import { ReadEntityTool } from "../../graph/tools/read-entity.tool";
import { ResolveEntityTool } from "../../graph/tools/resolve-entity.tool";
import { SearchEntitiesTool } from "../../graph/tools/search-entities.tool";
import { ToolCallRecord, UserContext } from "../../graph/tools/tool.factory";
import { TraverseTool } from "../../graph/tools/traverse.tool";
import {
  OPERATOR_TOOL_FILTER,
  OPERATOR_TOOLS,
  OperatorRetrievalContext,
  OperatorToolContribution,
  OperatorToolDefinition,
  OperatorToolFilter,
} from "../interfaces/operator.tool.interface";
import { EntityWriteTools } from "./entity-write.tools";
import { OperatorTestActionTool } from "./operator-test-action.tool";
import { SearchCommunitiesTool } from "./search-communities.tool";
import { SearchDocumentsTool } from "./search-documents.tool";

/**
 * Composes the operator's tool set for a single turn:
 * - the five graph tools (read-only, built per request with ctx + recorder)
 * - get_figure (when a figure is offered to this user and thread) and
 *   count_records, read-only, built with the binding and locale the operator
 *   resolved for the turn
 * - the retrieval tools: search_documents, plus search_communities unless the
 *   host sets `operator.communitySearch: false` (no :Community nodes to search)
 * - the generic entity write tools, but only when a catalogued type the caller
 *   can reach declares `chat.writable` — otherwise none are built
 * - the test-only destructive tool (non-production environments only)
 * - any app-contributed factories registered under the OPERATOR_TOOLS token,
 *   built per turn with the same ctx + recorder as the built-ins
 * - finally, the host's OPERATOR_TOOL_FILTER (when bound) narrows the set for
 *   this turn, after the duplicate-name guard; unbound, the set is unchanged
 */
@Injectable()
export class OperatorToolRegistry {
  constructor(
    private readonly resolveEntityTool: ResolveEntityTool,
    private readonly describeEntityTool: DescribeEntityTool,
    private readonly searchEntitiesTool: SearchEntitiesTool,
    private readonly readEntityTool: ReadEntityTool,
    private readonly traverseTool: TraverseTool,
    private readonly searchDocumentsTool: SearchDocumentsTool,
    private readonly searchCommunitiesTool: SearchCommunitiesTool,
    private readonly operatorTestActionTool: OperatorTestActionTool,
    @Optional() @Inject(OPERATOR_TOOLS) private readonly contributed?: OperatorToolContribution[],
    // Declared last, and optional in the type signature only, so the registry
    // stays constructible without the write-tool provider. Nest resolves it from
    // OperatorModule like every other built-in.
    private readonly entityWriteTools?: EntityWriteTools,
    @Optional() @Inject(OPERATOR_TOOL_FILTER) private readonly toolFilter?: OperatorToolFilter,
    // FiguresModule and GraphModule are global, so Nest always provides these;
    // last and optional only so existing positional constructions keep compiling.
    @Optional() private readonly getFigureTool?: GetFigureTool,
    @Optional() private readonly countRecordsTool?: CountRecordsTool,
  ) {}

  build(ctx: OperatorRetrievalContext, recorder: ToolCallRecord[]): OperatorToolDefinition[] {
    const userCtx: UserContext = {
      companyId: ctx.companyId,
      userId: ctx.userId,
      userModuleIds: ctx.userModuleIds,
      // Carry the run's scope through to the graph tools, which is the only way
      // their ScopeGuard checks can see which root this turn is confined to.
      scopeId: ctx.scopeId,
      scopeType: ctx.scopeType,
      // Set by the operator when it put these types' descriptions in its system
      // prompt: the read tools then skip their describe-first gate for them.
      ...(ctx.preDescribedTypes ? { preDescribedTypes: ctx.preDescribedTypes } : {}),
      // Set by the operator when it gave the type map without fields: the read
      // tools then run on an undescribed type and attach its description once.
      ...(ctx.describeOnFirstUse ? { describeOnFirstUse: ctx.describeOnFirstUse } : {}),
    };

    const definitions: OperatorToolDefinition[] = [
      { tool: this.resolveEntityTool.build(userCtx, recorder), destructive: false },
      { tool: this.describeEntityTool.build(userCtx, recorder), destructive: false },
      { tool: this.searchEntitiesTool.build(userCtx, recorder), destructive: false },
      { tool: this.readEntityTool.build(userCtx, recorder), destructive: false },
      { tool: this.traverseTool.build(userCtx, recorder), destructive: false },
    ];

    // The binding and locale come from the operator (compileGraph); the same
    // scope and catalog flags as the graph tools travel with them.
    const figureCtx: FigureToolContext = {
      ...userCtx,
      bound: ctx.figureBound ?? null,
      locale: ctx.locale ?? "en",
      ...(ctx.figureModuleIds ? { figureModuleIds: ctx.figureModuleIds } : {}),
    };
    // get_figure is not built when no figure is offered to this user and thread.
    const figureTool = this.getFigureTool?.build(figureCtx, recorder);
    if (figureTool) definitions.push({ tool: figureTool, destructive: false });
    if (this.countRecordsTool) {
      definitions.push({ tool: this.countRecordsTool.build(figureCtx, recorder), destructive: false });
    }

    definitions.push({ tool: this.searchDocumentsTool.build(ctx, recorder), destructive: false });

    // DRIFT costs an LLM call plus an embedding per call, so a host with no
    // :Community nodes opts out rather than paying for a guaranteed empty answer.
    if (baseConfig.operator?.communitySearch !== false) {
      // ctx carries the turn's cost attribution down into the DRIFT sub-agent.
      definitions.push({ tool: this.searchCommunitiesTool.build(recorder, ctx), destructive: false });
    }

    // Generic write tools. buildDefinitions() returns [] unless a catalogued
    // type the caller can reach is chat.writable, so hosts that opt none in keep
    // exactly the read-only tool set they had before. Spliced in before the
    // contributed spread so the duplicate-name guard below covers them too.
    definitions.push(...(this.entityWriteTools?.buildDefinitions(ctx, recorder) ?? []));

    if (baseConfig.environment.nodeEnv !== "production") {
      definitions.push(this.operatorTestActionTool.buildDefinition(recorder));
    }

    // Contributions are factories: build them per turn so they receive the
    // request context (company scoping) and the shared tool-call recorder.
    const all = [...definitions, ...(this.contributed ?? []).map((contribution) => contribution.build(ctx, recorder))];

    // Guard against name collisions: a contributed tool named like a built-in
    // would silently shadow it in the service's toolMap while both get bound to the model.
    const seen = new Set<string>();
    for (const definition of all) {
      const name = definition.tool.name;
      if (seen.has(name)) {
        throw new Error(
          `OperatorToolRegistry: duplicate tool name "${name}". ` +
            `A contributed OPERATOR_TOOLS contribution must not reuse the name of a built-in or another contributed tool.`,
        );
      }
      seen.add(name);
    }

    const filtered = this.toolFilter ? this.toolFilter.filter(all, ctx) : all;
    // Write-capable turn: the read tools render richtext mentions as links the
    // model can copy into a write. Set on the same object the read tools
    // captured, after the filter, so a turn whose writes were filtered out keeps
    // plain aliases. The tools read it at call time.
    userCtx.preserveMentions = filtered.some((d) => d.tool.name === "create_entity" || d.tool.name === "update_entity");
    userCtx.mentionRunHash = userCtx.preserveMentions && ctx.threadId ? runHashOf(ctx.threadId) : undefined;
    return filtered;
  }
}

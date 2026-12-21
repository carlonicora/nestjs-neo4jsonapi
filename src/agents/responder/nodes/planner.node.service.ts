import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { z } from "zod";
import { BaseConfigInterface, ConfigPromptsInterface } from "../../../config/interfaces";
import { LLMService } from "../../../core/llm/services/llm.service";
import { TokenUsageType } from "../../../foundations/tokenusage/enums/tokenusage.type";
import { buildScopeAttribution } from "../../common/usage-attribution";
import { GraphCatalogService } from "../../graph/services/graph.catalog.service";
import { ResponderContextState } from "../contexts/responder.context";

const PlannerOutputSchema = z.object({
  runGraph: z.boolean(),
  runContextualiser: z.boolean(),
  runDrift: z.boolean(),
  reasoning: z.string(),
  refinedQuestion: z.string(),
});

const PlannerInputSchema = z.object({
  rawQuestion: z.string(),
  catalog: z.string(),
  history: z.array(z.object({ role: z.string(), content: z.string() })),
  contentScope: z.object({ contentType: z.string(), contentId: z.string() }).nullable(),
  seedTitles: z.array(z.string()),
});

export const defaultPlannerPrompt = `
You decide which retrieval branches a unified assistant should run for a single user turn.

You have three branches to choose from (subset, not exclusive):
- runGraph        → traverses entities (accounts, orders, etc.) the user has access to via tools
- runContextualiser → multi-hop document retrieval (chunks, atomic facts, key concepts)
- runDrift        → community-level summary search

Decide based on the user's question, prior chat history, the available entity catalog, and any content scope.
You MUST select at least one branch. Prefer multiple branches in parallel when the question could plausibly draw on more than one.

seedTitles lists context sections the host application already guarantees will be present at the answer stage. Plan retrieval for what they do NOT cover — never pick a branch solely to re-fetch that same context.

A question about a business figure (a margin, a revenue, a cost, hours logged, a rate, a total over a period) or a counting question (how many records, a sum or an average of a field) uses the graph branch: set runGraph, whose tools compute figures and counts in code. Numbers come only from tool results: copy their display text; never add, average, round or convert them.

Refine the question into a single canonical form that all chosen branches can use.

When you produce refinedQuestion, preserve every proper-noun-looking span in the user's question verbatim. Do not change "and" to "or" (or vice versa) inside what could be a name; do not collapse, expand, split, or pluralise names. The graph branch uses refinedQuestion as the user's literal phrase to look up records — paraphrasing breaks the lookup. If you must restructure the question, do so around the names, not over them.

Return STRICTLY: { runGraph, runContextualiser, runDrift, reasoning, refinedQuestion }.
`;

@Injectable()
export class PlannerNodeService {
  private readonly logger = new Logger(PlannerNodeService.name);
  private readonly systemPrompt: string;

  constructor(
    private readonly llm: LLMService,
    private readonly catalog: GraphCatalogService,
    private readonly configService: ConfigService<BaseConfigInterface>,
  ) {
    const prompts = this.configService.get<ConfigPromptsInterface>("prompts");
    this.systemPrompt = prompts?.planner ?? defaultPlannerPrompt;
  }

  async execute(params: { state: ResponderContextState }): Promise<Partial<ResponderContextState>> {
    const state = params.state;
    const catalogText = this.catalog.getTypeIndexFor(state.userModuleIds ?? []);
    const history = (state.chatHistory ?? []).map((m) => ({ role: String(m.type), content: m.content }));
    const contentScope =
      state.contentId && state.contentType ? { contentType: state.contentType, contentId: state.contentId } : null;
    const seedTitles = (state.seedContexts ?? []).map((s) => s.title);

    try {
      const out = await this.llm.call<z.infer<typeof PlannerOutputSchema>>({
        systemPrompts: [this.systemPrompt],
        skipResponseLanguage: true,
        inputSchema: PlannerInputSchema,
        inputParams: {
          rawQuestion: state.rawQuestion,
          catalog: catalogText,
          history,
          contentScope,
          seedTitles,
        },
        outputSchema: PlannerOutputSchema,
        temperature: 0.0,
        metadata: {
          nodeName: "planner",
          agentName: "responder",
          userQuestion: state.rawQuestion,
        },
        ...buildScopeAttribution({
          tokenUsageType: TokenUsageType.Responder,
          scopeId: state.scopeId,
          scopeType: state.scopeType,
          scopeLabel: state.scopeLabel,
          assistantId: state.assistantId,
        }),
      });

      const branchPlan = {
        runGraph: out.runGraph,
        runContextualiser: out.runContextualiser,
        runDrift: out.runDrift,
        reasoning: out.reasoning,
      };
      const tokens = (out as any).tokenUsage ?? { input: 0, output: 0 };

      return {
        branchPlan,
        question: out.refinedQuestion,
        plannerError: null,
        // The planner's spend belongs in the ADDITIVE `tokens` channel, not just
        // in the trace. Reporting it only in `trace.planner` left `state.tokens`
        // (and therefore the turn's user-facing total) short by exactly one
        // planner call on every turn — the mirror of the 2C + A double-count,
        // and what the eval harness's token self-check caught on its first run.
        tokens,
        trace: {
          planner: { reasoning: out.reasoning, branchPlan, tokens },
          totalTokens: tokens,
        } as any,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`planner LLM failed — fallback engaged: ${message}`);
      const branchPlan = {
        runGraph: true,
        runContextualiser: true,
        runDrift: false,
        reasoning: "planner_fallback",
      };
      return {
        branchPlan,
        question: state.rawQuestion,
        plannerError: message,
        // The fallback made no successful call, so it contributes nothing — but
        // it says so explicitly rather than omitting the channel.
        tokens: { input: 0, output: 0 },
        trace: {
          planner: { reasoning: "planner_fallback", branchPlan, tokens: { input: 0, output: 0 } },
          totalTokens: { input: 0, output: 0 },
        } as any,
      };
    }
  }
}

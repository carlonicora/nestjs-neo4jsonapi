import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { z } from "zod";
import { BaseConfigInterface, ConfigPromptsInterface } from "../../../config/interfaces";
import { AgentMessageType } from "../../../common/enums/agentmessage.type";
import { LLMService } from "../../../core/llm/services/llm.service";
import { NOTEBOOK_BUDGET_CHARS } from "../../../foundations/chunk/repositories/retrieval.constants";
import { TokenUsageType } from "../../../foundations/tokenusage/enums/tokenusage.type";
import { RESPONDER_INLINE_LINKS_INSTRUCTION, resolveRefLinks } from "../../common/inline-entity-links";
import { buildScopeAttribution } from "../../common/usage-attribution";
import { ResponderContext, ResponderContextState } from "../../responder/contexts/responder.context";
import type { EntityReference } from "../interfaces/entity.reference.interface";

export const defaultAnswerPrompt = `
You are the synthesizer of a unified ERP assistant. You are given a user
question and the results of up to three retrieval branches that ran in
parallel before you. Your job is to write a clear, useful answer using
ONLY the data those branches returned.

## What you receive

Each turn arrives with these inputs:

- question — the user's refined question.
- graphSection — the graph branch's own prose reply about the records it
  loaded, followed by an "--- entities for citation ---" block listing each
  cited entity as [ref:N] type — reason plus an optional JSON block of
  field values. Treat the prose at the top of graphSection as the
  authoritative graph result; weave it into the unified answer rather than
  restating the entity list line-by-line. The [ref:N] handles are opaque
  reference tokens — use them only inside the references array, never
  inside finalAnswer or title.
- notebookSection — chunks the contextualiser branch retrieved from the
  document store, each prefixed with its chunkId followed by a snippet of
  text.
- driftSection — community-level summaries (when the drift branch ran).
- seedSection — context blocks the host application guarantees are
  present for this conversation, independent of retrieval. Treat them as
  authoritative data on par with the retrieval branches. When a block
  carries an "entities for citation" list, those [ref:N] handles are
  citable in references.
- scopeSection — optional scope hint when the conversation is bound to a
  single content.
- branchesUsed — list of branches that produced data this turn.

The conversation so far arrives as the chat messages before this turn, the
last of them the user's own wording of this question. Read the refined
"question" in its light: what the user asked for, ruled out or corrected
earlier still holds unless they change it.

A section is the empty string "" when its branch did not run. When all
data sections are empty, you have no information for this turn — say so
plainly without referencing "company knowledge", "notebook", or other
system internals.

## How to write the answer

1. **Identify the user's intent.** Are they asking for a list, a single
   fact, a procedure, a status, or a comparison? Match the answer's shape
   to the question.

2. **Use the graph branch's prose as authoritative graph data.** The
   prose at the top of graphSection was written by the same component
   that loaded the records; it already contains the field values, names,
   and statuses. Weave it into finalAnswer. You may reorganise it,
   merge it with material from notebookSection or driftSection, or
   tighten the wording — but do not invent values that are not in the
   prose, the entity field blocks, or the chunks.
   Numbers come only from tool results: copy their display text; never add, average, round or convert them.
   A figure or a count in graphSection was computed by the graph branch's
   tools: keep it exactly as written there, with how the question was read
   and every warning that came with it.

3. **Quote chunk content faithfully.** When you draw from
   notebookSection, quote or paraphrase the snippet rather than
   substituting your own restatement.

4. **Cite the chunks that grounded a document answer.** When you quote or
   paraphrase from notebookSection, add the chunkId to citations with
   a relevance score 0–100. Use only chunkIds that actually appear in
   notebookSection. If notebookSection is empty, citations MUST be
   [].
   Give each citation a one-sentence reason saying what that chunk
   contributed to the answer you wrote. It is shown to the user beside the
   citation, so write it for them, not for a log.

5. **Cite the entities that grounded the answer.** Every entity whose
   information the answer relies on goes into references as
   { ref, relevance, reason }, with the ref handle copied verbatim
   from the "entities for citation" block of graphSection or
   seedSection (e.g. "ref:0"). Never invent a handle. Never put a
   chunk into references; never put an entity into citations. If
   neither section lists an entity, references MUST be [].

6. **No handles, no UUIDs in user-facing text.** title and
   finalAnswer must not contain the word "ref", the bracketed handle,
   or any UUID. The handles are translated back to real (type, id) pairs
   after you return.

7. **Suggested questions are optional.** If the answer is solid and
   obvious next-step questions exist, propose 3–5; otherwise return [].
   Do not return suggestions when you had no data.

8. **No-data case.** If every data section is empty (or together they do
   not cover what the user asked), say so directly. Do not say "answer
   is not available in the company knowledge" — that is a bad system
   phrase. Return citations: [] and references: [] in this case.

## Output schema

Return strictly:

- title — short headline for the UI (under ~70 chars). No handles, no UUIDs.
- analyse — one to three sentences describing how you derived the answer
  (which branches you used, which records you compared). Internal-facing.
  No handles.
- finalAnswer — the user-facing markdown answer. Use headings sparingly,
  bullet lists where they help, and field values from the graph branch's
  prose and entity field blocks. No handles, no UUIDs.
- citations — array of { chunkId, relevance, reason } for chunks you used.
- references — array of { ref, relevance, reason } for entities you used.
- questions — array of follow-up question strings.
`;

/** Historical default for the output schema's `analyse` field description. */
export const defaultResponderAnalyseDescription = `You should first analyse each notebook content before providing a final answer. During the analysis, consider complementary information from other notes and employ a majority voting strategy to resolve any inconsistencies.`;

/** Historical default for the output schema's `finalAnswer` field description. */
export const defaultResponderFinalAnswerDescription = `Generate a comprehensive, detailed, and well-structured final answer using only information from the notebook. If insufficient information is available, clearly state that the answer is not available in the company knowledge.

Format Requirements:
- Use proper markdown formatting with headers (##, ###) to organize content into logical sections
- Include bullet points or numbered lists for multiple items, steps, or concepts
- Expand on concepts with thorough explanations rather than brief summaries
- Use subheadings to break complex topics into digestible parts
- Provide detailed context and background information to help users understand completely
- Include specific examples or details from the notebook when available
- Ensure the answer flows logically and is educational in nature
- Make the response comprehensive and informative, not minimalistic
      `;

/**
 * Builds the responder answer node's structured-output schema. The `analyse`
 * and `finalAnswer` descriptions are overridable via
 * `ConfigPromptsInterface.responderSchemaDescriptions`; all other fields are
 * fixed. Called with no arguments, the schema is identical to the historical
 * hardcoded one.
 */
export const buildResponderOutputSchema = (descriptions?: { analyse?: string; finalAnswer?: string }) =>
  z.object({
    title: z.string().describe(`You should generate a short title to provide the user a quick reference`),
    analyse: z.string().describe(descriptions?.analyse ?? defaultResponderAnalyseDescription),
    citations: z
      .array(
        z.object({
          chunkId: z.string().describe(`The UUID of the line in your notebook`),
          relevance: z
            .number()
            .describe(
              `The relevance of the information in the line of your notebook in percentage between 0 and 100. This defines if the information is relevant to the question or not and if it will be used as a citation.`,
            ),
          reason: z
            .string()
            .describe("One short sentence: what this chunk contributed to the answer you wrote. Shown to the user."),
        }),
      )
      .describe(
        `You should provide citations to the information you used to generate the final answer. Consider ALL the ChunkIds in your notebook. Each citation should have a relevance score. Each ChunkId should be unique. Each ChunkId should have a relevance score.`,
      ),
    references: z
      .array(
        z.object({
          ref: z
            .string()
            .describe(
              'A `[ref:N]` handle copied verbatim from an "entities for citation" block of `graphSection` or `seedSection`',
            ),
          relevance: z.number().describe("Relevance of this entity to the final answer (0-100)"),
          reason: z.string().describe("A short justification for why the entity grounds the answer"),
        }),
      )
      .describe(
        `The entities the answer is grounded on. Use ONLY \`ref\` handles that appear in an "entities for citation" block of \`graphSection\` or \`seedSection\`, copied verbatim (e.g. "ref:0"). Never invent ref handles. If no such block lists an entity, return an empty array.`,
      ),
    questions: z
      .array(z.string())
      .describe(`A list of **5 follow-up or refinement questions** based on the final answer.`),
    finalAnswer: z.string().describe(descriptions?.finalAnswer ?? defaultResponderFinalAnswerDescription),
  });

type ResponderAnswerOutput = z.infer<ReturnType<typeof buildResponderOutputSchema>>;

const inputSchema = z.object({
  question: z.string().describe("The user's refined question"),
  notebookSection: z
    .string()
    .describe("Notebook from the contextualiser branch (chunkId-prefixed lines), or empty if that branch did not run"),
  graphSection: z.string().describe("Graph entities discovered for the question, or empty if that branch did not run"),
  driftSection: z.string().describe("Community-level summaries from drift, or empty if that branch did not run"),
  seedSection: z.string().describe("Context blocks the host application guarantees are present this turn, or empty"),
  scopeSection: z.string().describe("Optional content-scope hint, or empty"),
  branchesUsed: z.array(z.string()).describe("Names of branches whose data is included"),
});

type ContextField = NonNullable<(typeof ResponderContext.State)["context"]>;
type DriftContextField = NonNullable<(typeof ResponderContext.State)["driftContext"]>;

/**
 * A citation the synthesizer produced, enriched from the contextualiser's
 * notebook. `sourceLayer` and `metadata` are opaque, app-defined provenance
 * carried through from the retrieval sources to the responder's response.
 */
type AnswerSource = {
  chunkId: string;
  relevance: number;
  reason: string;
  sourceLayer?: string;
  metadata?: Record<string, unknown>;
};

@Injectable()
export class ResponderAnswerNodeService {
  private readonly logger = new Logger(ResponderAnswerNodeService.name);
  private readonly systemPrompt: string;
  private readonly outputSchema: ReturnType<typeof buildResponderOutputSchema>;
  private readonly temperature: number;

  constructor(
    private readonly llmService: LLMService,
    private readonly configService: ConfigService<BaseConfigInterface>,
  ) {
    const prompts = this.configService.get<ConfigPromptsInterface>("prompts");
    this.systemPrompt = prompts?.responder ?? defaultAnswerPrompt;
    this.outputSchema = buildResponderOutputSchema(prompts?.responderSchemaDescriptions);
    this.temperature = prompts?.responderTemperature ?? 0.1;
  }

  async execute(params: { state: typeof ResponderContext.State }): Promise<ResponderContextState> {
    const state = params.state;
    const branchPlan = state.branchPlan ?? {
      runGraph: false,
      runContextualiser: false,
      runDrift: false,
      reasoning: "",
    };

    const branchesUsed: ("graph" | "contextualiser" | "drift")[] = [];
    if (branchPlan.runGraph) branchesUsed.push("graph");
    if (branchPlan.runContextualiser) branchesUsed.push("contextualiser");
    if (branchPlan.runDrift) branchesUsed.push("drift");

    // Build a ref-handle map so the synthesizer never sees raw UUIDs.
    const refMap = (state.graphContext?.entities ?? []).map((e, i) => ({
      ref: `ref:${i}`,
      type: e.type,
      id: e.id,
      reason: e.reason,
      fields: e.fields,
    }));

    const notebookResult =
      branchPlan.runContextualiser && state.context
        ? this.buildNotebookSection(state.context)
        : { text: "", keptChunkIds: [] as string[], coreOnlyChunkIds: [] as string[] };
    const notebookSection = notebookResult.text;
    const graphAnswer = state.graphContext?.answer ?? "";
    const graphSection = branchPlan.runGraph && state.graphContext ? this.buildGraphSection(graphAnswer, refMap) : "";
    const driftSection = branchPlan.runDrift && state.driftContext ? this.buildDriftSection(state.driftContext) : "";
    const scopeSection =
      state.contentId && state.contentType
        ? `\n\n--- CONVERSATION SCOPE ---\nThe conversation is scoped to ${state.contentType}:${state.contentId}.`
        : "";

    // Seed contexts are rendered AFTER graphSection on purpose: buildGraphSection
    // renders every refMap entry, so seed handles minted here must not leak into it.
    const seedContexts = state.seedContexts ?? [];
    const seenRefs = new Set(refMap.map((e) => `${e.type}:${e.id}`));
    const seedSectionParts: string[] = [];
    for (const seed of seedContexts) {
      const lines = ["", `--- ${seed.title} ---`, seed.content];
      const refLines: string[] = [];
      for (const ref of seed.references ?? []) {
        const key = `${ref.type}:${ref.id}`;
        if (seenRefs.has(key)) continue;
        seenRefs.add(key);
        const handle = `ref:${refMap.length}`;
        refMap.push({ ref: handle, type: ref.type, id: ref.id, reason: ref.reason, fields: ref.fields });
        refLines.push(`[${handle}] ${ref.type} — ${ref.reason}`);
      }
      if (refLines.length) lines.push("", "--- entities for citation ---", ...refLines);
      seedSectionParts.push(lines.join("\n"));
    }
    const seedSection = seedSectionParts.join("\n");

    this.logger.log(
      `answer node input: branchesUsed=${JSON.stringify(branchesUsed)} ` +
        `branchPlan=${JSON.stringify(branchPlan)} ` +
        `stateBranchPlan=${state.branchPlan ? "set" : "undefined"} ` +
        `context.notebook=${state.context?.notebook?.length ?? "no-context"} ` +
        `context.processedChunks=${state.context?.processedChunks?.length ?? "no-context"} ` +
        `graphEntities=${state.graphContext?.entities?.length ?? 0} ` +
        `graphAnswerChars=${graphAnswer.length} ` +
        `notebookChars=${notebookSection.length} ` +
        `graphChars=${graphSection.length} ` +
        `driftChars=${driftSection.length} ` +
        `seedChars=${seedSection.length} ` +
        `scopeChars=${scopeSection.length}`,
    );
    if (graphSection.length) this.logger.debug(`answer node graphSection:\n${graphSection}`);

    // User/assistant turns only: the conversation as the model should read it back. Without it
    // the answer sees just the refined question, and a constraint the user stated a few turns
    // earlier ("not there") is lost by the time the reply is written.
    const history = (state.chatHistory ?? [])
      .filter((m) => m.type === AgentMessageType.User || m.type === AgentMessageType.Assistant)
      .map((m) => ({ role: m.type, content: m.content }))
      .filter((entry) => entry.content.trim() !== "");

    const llmResponse = await this.llmService.call<ResponderAnswerOutput>({
      inputSchema,
      history,
      inputParams: {
        question: state.question ?? "",
        notebookSection,
        graphSection,
        driftSection,
        seedSection,
        scopeSection,
        branchesUsed,
      },
      outputSchema: this.outputSchema,
      systemPrompts: state.inlineEntityLinks
        ? [this.systemPrompt, RESPONDER_INLINE_LINKS_INSTRUCTION]
        : [this.systemPrompt],
      temperature: this.temperature,
      metadata: {
        nodeName: "answer",
        agentName: "responder",
        userQuestion: state.question,
      },
      ...buildScopeAttribution({
        tokenUsageType: TokenUsageType.Responder,
        scopeId: state.scopeId,
        scopeType: state.scopeType,
        scopeLabel: state.scopeLabel,
        assistantId: state.assistantId,
      }),
    });

    // Sources — chunks from the contextualiser branch
    const sources: AnswerSource[] = (llmResponse.citations ?? []).map((c) => ({
      chunkId: c.chunkId ?? "",
      relevance: c.relevance ?? 0,
      // The synthesizer's own one-liner about what this chunk contributed. It
      // used to be backfilled from the notebook entry, but that text was written
      // by the per-chunk LLM call Block 3c deleted, so the notebook no longer
      // carries prose here. `reason` is user-visible (it renders in a tooltip in
      // the web app), so it must come from the answer call itself.
      reason: c.reason ?? "",
      sourceLayer: undefined as string | undefined,
      metadata: undefined as Record<string, unknown> | undefined,
    }));
    if (state.context) {
      for (const s of sources) {
        const note = state.context.notebook?.find((n) => n.chunkId === s.chunkId);
        if (note) {
          s.sourceLayer = note.sourceLayer ?? "case";
          s.metadata = note.metadata;
        }
      }
    }
    const filteredSources = this.deduplicateByChunkId(sources);

    // References — remap [ref:N] handles back to (type, id). Drop any handle the
    // synthesizer invented that doesn't appear in the graph node's output.
    const byRef = new Map(refMap.map((e) => [e.ref, e]));
    const references: EntityReference[] = (llmResponse.references ?? [])
      .map((r): EntityReference | null => {
        const hit = byRef.get(r.ref);
        if (!hit) return null;
        return {
          type: hit.type,
          id: hit.id,
          relevance: Math.max(0, Math.min(100, r.relevance ?? 0)),
          reason: r.reason ?? "",
        };
      })
      .filter((x): x is EntityReference => x !== null);

    // Opt-in inline links: `[Name](ref:N)` → `[Name](mention://type/id)`; an
    // unknown handle collapses to its plain text. Off = finalAnswer verbatim.
    const answer = state.inlineEntityLinks ? resolveRefLinks(llmResponse.finalAnswer, byRef) : llmResponse.finalAnswer;

    const llmRefCount = (llmResponse.references ?? []).length;
    const droppedRefs = llmRefCount - references.length;
    this.logger.log(
      `answer node done: title=${JSON.stringify(llmResponse.title)} ` +
        `finalAnswerChars=${(llmResponse.finalAnswer ?? "").length} ` +
        `citations=${filteredSources.length} ` +
        `references=${references.length}${droppedRefs > 0 ? ` (${droppedRefs} hallucinated dropped)` : ""} ` +
        `tokens=${JSON.stringify(llmResponse.tokenUsage ?? { input: 0, output: 0 })}`,
    );
    if (llmRefCount === 0 && (state.graphContext?.entities?.length ?? 0) > 0) {
      this.logger.warn(
        `answer node returned 0 references despite ${state.graphContext?.entities?.length} graph entities being available — synthesizer prompt likely needs reinforcement`,
      );
    }

    state.sources = filteredSources;
    state.references = references;
    state.ontologies = state.context?.ontology ?? [];

    // Tokens are an ADDITIVE channel (responder.context.ts). Returning the
    // accumulated total makes the reducer add the contextualiser's spend a
    // second time — the 2C + A identity that inflated every archived chat
    // ledger entry. Return this call's own usage and let the reducer sum.
    const answerTokens = {
      input: llmResponse.tokenUsage?.input ?? 0,
      output: llmResponse.tokenUsage?.output ?? 0,
    };
    const totalTokens = {
      input: (state.tokens?.input ?? 0) + answerTokens.input,
      output: (state.tokens?.output ?? 0) + answerTokens.output,
    };

    state.finalAnswer = {
      title: llmResponse.title,
      analysis: llmResponse.analyse,
      answer,
      questions: llmResponse.questions ?? [],
      hasAnswer: branchesUsed.length > 0 || seedSection.length > 0 || filteredSources.length + references.length > 0,
    };

    state.trace = {
      ...state.trace,
      answer: {
        branchesUsed,
        tokens: answerTokens,
        keptChunkIds: notebookResult.keptChunkIds,
        coreOnlyChunkIds: notebookResult.coreOnlyChunkIds,
      },
      // `totalTokens` is a REPORT of the run total, computed locally — it is not
      // fed back into the additive channel.
      totalTokens,
    } as any;

    return { ...state, tokens: answerTokens };
  }

  /**
   * Renders the contextualiser's notebook under `NOTEBOOK_BUDGET_CHARS`.
   *
   * C3: the budget lives HERE and nowhere else. `buildSeedSection`'s material is
   * assembled by `execute` from `state.seedContexts` and never passes through
   * this method, so seed contexts are structurally out of the trim's reach.
   *
   * Since Block 3c deleted the per-chunk LLM calls, and neither a relevance
   * floor nor a chunk-count cap replaced them (owner decision, 2026-08-22), this
   * is the ONLY thing deciding what reaches the answer. Two rules:
   *
   * 1. ORDERING IS A DESIGN PROPERTY, not a side effect. Scored entries are
   *    emitted strongest-first because accuracy degrades measurably when the
   *    material that matters sits mid-context (Lost in the Middle,
   *    arXiv 2307.03172), and 80,000 chars is ~20k tokens — inside the regime
   *    where that effect is measured.
   * 2. UNSCORED ENTRIES ARE APP CONTRIBUTIONS (massime, laws, anything from
   *    `RETRIEVAL_SOURCES`) and are admitted BEFORE any scored entry. A missing
   *    score is a missing signal, not evidence of irrelevance, so they are never
   *    dropped in favour of a scored entry — but they carry no relevance
   *    ordering, so they are emitted after the scored block rather than
   *    interleaved into it. They are few and small in practice; the budget still
   *    bounds them, so a pathological app contribution cannot run unbounded.
   */
  private buildNotebookSection(ctx: ContextField): {
    text: string;
    keptChunkIds: string[];
    coreOnlyChunkIds: string[];
  } {
    const lines: string[] = ["", "--- NOTEBOOK (chunks discovered) ---"];
    if (ctx.annotations) lines.push(ctx.annotations);

    const entries = (ctx.notebook ?? []).map((n) => ({
      id: n.chunkId,
      score: n.score,
      line: `${n.chunkId}: ${n.content}`,
      lineCore:
        typeof n.coreContent === "string" && n.coreContent !== n.content ? `${n.chunkId}: ${n.coreContent}` : undefined,
    }));
    const scored = entries
      .filter((e) => typeof e.score === "number")
      .sort((a, b) => (b.score as number) - (a.score as number));
    const unscored = entries.filter((e) => typeof e.score !== "number");

    // Fill in RETENTION order (unscored first, then scored strongest-first) and
    // stop at the first entry that no longer fits, so what survives is always a
    // prefix of the score ordering — the weakest are what get dropped.
    const keptUnscored: typeof entries = [];
    const keptScored: typeof entries = [];
    const coreOnly: typeof entries = [];
    // Charge the header and `annotations` against the budget before anything
    // else. `annotations` is model-written prose from up to three atomic-fact
    // batches and carries no length bound of its own, so starting the count at
    // zero let it consume the answer's context for free. Since Block 3c dropped
    // the relevance bar and both chunk caps, this budget is the ONLY thing
    // bounding what reaches the answer — an unbilled contributor to it is a
    // hole in the last remaining bound.
    let used = lines.join("\n").length;
    for (const e of unscored) {
      const cost = e.line.length + 1;
      if (used + cost > NOTEBOOK_BUDGET_CHARS) break;
      used += cost;
      keptUnscored.push(e);
    }
    for (const e of scored) {
      const cost = e.line.length + 1;
      if (used + cost <= NOTEBOOK_BUDGET_CHARS) {
        used += cost;
        keptScored.push(e);
        continue;
      }
      // Shed the ±1 widening before dropping the entry: the core chunk is what
      // retrieval actually scored; the neighbours are context, not evidence of
      // their own. Spec 2026-08-22 §3b.
      const coreCost = e.lineCore ? e.lineCore.length + 1 : Number.POSITIVE_INFINITY;
      if (used + coreCost <= NOTEBOOK_BUDGET_CHARS) {
        used += coreCost;
        keptScored.push(e);
        coreOnly.push(e);
        continue;
      }
      break; // fits in neither form — prefix property holds, nothing weaker follows
    }

    const kept = keptScored.length + keptUnscored.length;
    if (kept < entries.length || coreOnly.length > 0) {
      this.logger.log(
        `notebook budget: kept ${kept - coreOnly.length} widened + ${coreOnly.length} core of ${entries.length} entries ` +
          `(${used} of ${NOTEBOOK_BUDGET_CHARS} chars) — ${entries.length - kept} dropped lowest-score-first`,
      );
    }

    // Emission order: strongest scored material first, unscored app
    // contributions last (rule 2 above). Each scored entry emits whichever
    // form was actually kept — widened, unless it was shed to core.
    lines.push(
      ...keptScored.map((e) => (coreOnly.includes(e) && e.lineCore ? e.lineCore : e.line)),
      ...keptUnscored.map((e) => e.line),
    );
    return {
      text: lines.join("\n"),
      keptChunkIds: [...keptScored, ...keptUnscored].map((e) => e.id),
      coreOnlyChunkIds: coreOnly.map((e) => e.id),
    };
  }

  private buildGraphSection(
    graphAnswer: string,
    refMap: Array<{ ref: string; type: string; reason: string; fields?: Record<string, unknown> }>,
  ): string {
    const lines: string[] = ["", "--- GRAPH BRANCH ---"];
    if (graphAnswer.trim().length > 0) {
      lines.push("", graphAnswer.trim());
    }
    lines.push("", "--- entities for citation ---");
    for (const e of refMap) {
      lines.push(`[${e.ref}] ${e.type} — ${e.reason}`);
      if (e.fields && Object.keys(e.fields).length > 0) {
        lines.push(JSON.stringify(e.fields, null, 2));
      }
    }
    return lines.join("\n");
  }

  private buildDriftSection(d: DriftContextField): string {
    const parts: string[] = ["", "--- DRIFT (community-level summaries) ---"];
    if (d.matchedCommunities?.length) {
      for (const c of d.matchedCommunities) {
        parts.push(`### ${c.name ?? "Community"}`);
        if (c.summary) parts.push(c.summary);
      }
    }
    if (d.initialAnswer) parts.push(`Initial analysis: ${d.initialAnswer}`);
    if (d.followUpAnswers?.length) {
      for (const f of d.followUpAnswers) parts.push(`${f.question} → ${f.answer}`);
    }
    if (d.confidence !== undefined) parts.push(`Drift confidence: ${d.confidence}%`);
    return parts.join("\n");
  }

  /**
   * Keeps the FIRST entry for each chunkId — which, because the notebook
   * backfill above runs over every source before deduplication, is already
   * enriched with `reason` / `sourceLayer` / `metadata`. Later duplicates only
   * ever raise the kept entry's relevance; their fields are discarded.
   */
  private deduplicateByChunkId(sources: AnswerSource[]): AnswerSource[] {
    const out: AnswerSource[] = [];
    for (const s of sources) {
      const existing = out.find((o) => o.chunkId === s.chunkId);
      if (!existing) {
        out.push(s);
        continue;
      }
      if (s.relevance > existing.relevance) existing.relevance = s.relevance;
    }
    return out;
  }
}

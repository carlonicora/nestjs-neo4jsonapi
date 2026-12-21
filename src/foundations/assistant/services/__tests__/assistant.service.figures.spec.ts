import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantService } from "../assistant.service";
import { AssistantMentionExtractor } from "../assistant-mention.extractor";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";
import { ScopeGuard } from "../../../../agents/graph/services/scope.guard";
import { AgentMessageType } from "../../../../common/enums/agentmessage.type";
import { modelRegistry } from "../../../../common/registries/registry";
import type { FieldAccessResolver } from "../../../../common/interfaces/field-access.interface";
import type { FigureDefinition, FigureResult } from "../../../../agents/figures/interfaces/figure.interface";
import { runFigure } from "../../../../agents/figures/services/figure.engine";
import { formatFigureValue } from "../../../../agents/figures/services/figure.format";
import { readingText, toToolOutput } from "../../../../agents/figures/services/figure.reading";

modelRegistry.register({ nodeName: "project", labelName: "Project", type: "projects" } as any);

const PROFITABILITY = "mod-profitability";
const CSV = "mod-csv";

function makeResult(overrides: Partial<FigureResult> = {}): FigureResult {
  return {
    resultId: "r-1",
    kind: "figure",
    figureId: "customer_value",
    moduleIds: [CSV],
    reading: {
      figure: { key: "bi_figures.figures.customer_value", label: "Customer value" },
      measures: [{ key: "k.revenue", label: "Revenue" }],
      filters: [],
      splits: [],
      period: { from: "2026-01-01", to: "2026-12-21" },
      wholePeriodTotal: false,
    },
    measures: [
      { key: "k.revenue", label: "Revenue", name: "revenue", format: "money" },
      { key: "k.margin", label: "Margin", name: "margin_amount", format: "money", restrictedTo: PROFITABILITY },
    ],
    totals: { revenue: 1234500, margin_amount: 200000 },
    figureValues: {},
    groups: [],
    other: null,
    groupCount: 0,
    rows: [
      { id: "acc-1", type: "accounts", name: "Rossi", dims: {}, values: { revenue: 1234500, margin_amount: 200000 } },
    ],
    rowCount: 1,
    warnings: [],
    notes: [],
    currency: "EUR",
    pageLink: null,
    asOf: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

const FIGURE_A = makeResult({ resultId: "fig-a" });
const FIGURE_B = makeResult({ resultId: "fig-b", kind: "count", figureId: "count_records" });

const FIGURE_CALLS = [
  { tool: "search_entities", input: {}, durationMs: 1 },
  { tool: "get_figure", input: { figure: "customer_value" }, durationMs: 2, figure: FIGURE_A },
  { tool: "get_figure", input: { figure: "customer_value" }, durationMs: 2, figure: FIGURE_A },
  { tool: "count_records", input: { type: "orders", operation: "count" }, durationMs: 2, figure: FIGURE_B },
  { tool: "get_figure", input: { figure: "crew_performance" }, durationMs: 2, error: "not available" },
];

const TRACE = {
  planner: {
    reasoning: "",
    branchPlan: { runGraph: true, runContextualiser: false, runDrift: false },
    tokens: { input: 0, output: 0 },
  },
  graph: {
    toolCalls: FIGURE_CALLS,
    entitiesDiscovered: 0,
    status: "success",
    tokens: { input: 0, output: 0 },
  },
  answer: { branchesUsed: ["graph"], tokens: { input: 1, output: 2 } },
  totalTokens: { input: 1, output: 2 },
};

const completed = (toolCalls: any[]) => ({
  kind: "completed" as const,
  answer: "The operator answer",
  questions: [],
  references: [],
  citations: [],
  toolCalls,
  tokens: { input: 3, output: 4 },
  skillsUsed: [],
});

const PENDING = {
  kind: "pending_approval" as const,
  toolName: "create_entity",
  toolArgs: { type: "orders" },
  summary: "Create an order",
};

const csvOnly: FieldAccessResolver = { allows: async ({ moduleId }) => moduleId === CSV };

function message(overrides: Partial<any>) {
  return {
    id: "m-1",
    type: "assistant-messages",
    role: "user",
    content: "hi",
    position: 0,
    company: { id: "c" },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const PRIOR_WITH_FIGURES = [
  message({ id: "pm-1", role: "user", content: "revenue this year?", position: 0 }),
  message({
    id: "pm-2",
    role: "assistant",
    content: "Revenue was 12k.",
    position: 1,
    figureResults: JSON.stringify([FIGURE_A, makeResult({ resultId: "lost", moduleIds: [PROFITABILITY] })]),
  }),
];

function buildSut(
  opts: {
    responderToolCalls?: any[];
    runResult?: any;
    resumeResult?: any;
    priorMessages?: any[];
    resolver?: FieldAccessResolver;
  } = {},
) {
  const priorMessages = opts.priorMessages ?? [];
  const responderResponse: any = {
    type: AgentMessageType.Assistant,
    graphContext: { entities: [], toolCalls: opts.responderToolCalls ?? FIGURE_CALLS, status: "success" },
    answer: { title: "T", analysis: "A", answer: "The answer", questions: [], hasAnswer: true },
    sources: [],
    references: [],
    trace: { ...TRACE, graph: { ...TRACE.graph, toolCalls: opts.responderToolCalls ?? FIGURE_CALLS } },
    tokens: { input: 1, output: 2 },
  };
  const responder = { run: vi.fn(async () => responderResponse) } as any;
  const operator = {
    run: vi.fn(async () => opts.runResult ?? completed(FIGURE_CALLS)),
    resume: vi.fn(async () => opts.resumeResult ?? completed(FIGURE_CALLS)),
  } as any;
  const userModules = { findModuleIdsForUser: vi.fn(async () => [CSV]) } as any;

  const repo = {
    create: vi.fn(async () => undefined),
    patch: vi.fn(async () => undefined),
    find: vi.fn(async () => [{ id: "asst-1", type: "assistants", title: "T" }]),
    findById: vi.fn(async () => ({ id: "asst-1", type: "assistants", title: "T", company: { id: "c" } })),
    findByRelatedEdge: vi.fn(async () => [{ id: "asst-1", type: "assistants", title: "T" }]),
    bindContent: vi.fn(async () => undefined),
  } as any;

  const assistantMessages = { createFromDTO: vi.fn(async () => ({ data: {} })) } as any;
  const assistantMessageRepo = {
    linkReferences: vi.fn(async () => undefined),
    linkCitations: vi.fn(async () => undefined),
    setTrace: vi.fn(async () => undefined),
    setFigureResults: vi.fn(async () => undefined),
    getNextPosition: vi.fn(async () => priorMessages.length),
    findByRelated: vi.fn(async () => [...priorMessages].reverse()),
    findById: vi.fn(async ({ id }: any) => message({ id })),
    findReferencedTypeIdPairs: vi.fn(async () => []),
  } as any;

  const assistantActions = {
    createPendingAction: vi.fn(async (p: any) => ({ id: "act-1", status: "pending", ...p })),
  } as any;
  const assistantActionRepo = {
    findById: vi.fn(async ({ id }: any) => ({
      id,
      status: "pending",
      toolName: "create_entity",
      toolArgs: JSON.stringify({ type: "orders" }),
      threadId: "asst-1:um-1",
      userModuleIds: JSON.stringify([CSV]),
      company: { id: "c" },
    })),
    resolveStatus: vi.fn(async () => true),
  } as any;

  const included = () => [
    {
      type: "assistant-messages",
      id: "m-9",
      attributes: {
        figureResults: JSON.stringify([FIGURE_A, makeResult({ resultId: "lost", moduleIds: [PROFITABILITY] })]),
      },
    },
  ];
  const jsonApi = {
    fieldAccessResolver: opts.resolver ?? csvOnly,
    buildSingle: vi.fn(async (_model: any, record: any) => ({
      data: { type: record?.type ?? "assistants", id: record?.id, attributes: {} },
      included: included(),
    })),
    buildList: vi.fn(async (_model: any, records: any[]) => ({
      data: records.map((r) => ({ type: "assistants", id: r.id, attributes: {} })),
      included: included(),
    })),
  } as any;

  const clsService = {
    get: (key: string) => (key === "userId" ? "u" : key === "companyId" ? "c" : undefined),
    has: () => true,
    set: vi.fn(),
  } as any;
  const graphCatalog = {
    hasType: vi.fn(() => true),
    getAllEntities: vi.fn(() => []),
    getEntityDetail: vi.fn((type: string) => ({
      type,
      moduleId: CSV,
      description: "",
      fields: [],
      relationships: [],
      textSearchFields: ["name"],
      nodeName: type,
      labelName: type,
    })),
  } as any;
  const entityServices = {
    get: vi.fn(() => ({ findRecordById: vi.fn(async ({ id }: any) => ({ id, name: `${id}-name` })) })),
  } as any;
  const responseLanguage = { resolve: vi.fn(async () => "it") } as any;

  const service = new AssistantService(
    jsonApi,
    repo,
    clsService,
    userModules,
    responder,
    assistantMessages,
    assistantMessageRepo,
    graphCatalog,
    entityServices,
    operator,
    assistantActions,
    assistantActionRepo,
    { sendMessageToUser: vi.fn(async () => undefined) } as any,
    { get: vi.fn() } as any,
    undefined as unknown as AssistantMentionExtractor,
    undefined as unknown as BlockNoteService,
    undefined as unknown as ScopeGuard,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    responseLanguage,
  );
  return { service, responder, operator, repo, assistantMessageRepo, jsonApi, responseLanguage, responderResponse };
}

const storedOf = (repo: any): FigureResult[] => JSON.parse(repo.setFigureResults.mock.calls[0][0].figureResults);

const hasFigure = (calls: any[]) => calls.some((call) => "figure" in call);

describe("AssistantService figure results", () => {
  beforeEach(() => vi.clearAllMocks());

  it("responder first message stores figure results via setFigureResults and strips figure from trace and meta.toolCalls", async () => {
    for (const run of ["first", "append"] as const) {
      const { service, assistantMessageRepo } = buildSut();
      const out =
        run === "first"
          ? await service.createWithFirstMessage({ companyId: "c", userId: "u", firstMessage: "revenue?" })
          : await service.appendMessage({ assistantId: "asst-1", companyId: "c", userId: "u", newMessage: "revenue?" });

      expect(assistantMessageRepo.setFigureResults).toHaveBeenCalledTimes(1);
      const call = assistantMessageRepo.setFigureResults.mock.calls[0][0];
      expect(call.messageId).toBe(assistantMessageRepo.setTrace.mock.calls[0][0].messageId);
      expect(storedOf(assistantMessageRepo).map((r) => r.resultId)).toEqual(["fig-a", "fig-b"]);

      const trace = JSON.parse(assistantMessageRepo.setTrace.mock.calls[0][0].trace);
      expect(trace.graph.toolCalls).toHaveLength(FIGURE_CALLS.length);
      expect(hasFigure(trace.graph.toolCalls)).toBe(false);
      expect(out.toolCalls).toHaveLength(FIGURE_CALLS.length);
      expect(hasFigure(out.toolCalls)).toBe(false);

      // The answer is read after the results are stored.
      const findOrder = assistantMessageRepo.findById.mock.invocationCallOrder.at(-1);
      expect(assistantMessageRepo.setFigureResults.mock.invocationCallOrder[0]).toBeLessThan(findOrder);
    }
  });

  it("responder turn without figure results stores nothing", async () => {
    const { service, assistantMessageRepo } = buildSut({
      responderToolCalls: [{ tool: "search_entities", input: {}, durationMs: 1 }],
    });
    await service.createWithFirstMessage({ companyId: "c", userId: "u", firstMessage: "hi" });
    expect(assistantMessageRepo.setFigureResults).not.toHaveBeenCalled();
  });

  it("operator completed outcome stores figure results", async () => {
    for (const run of ["first", "append", "resolve"] as const) {
      const { service, assistantMessageRepo } = buildSut();
      const out =
        run === "first"
          ? await service.createWithFirstMessageOperator({ companyId: "c", userId: "u", firstMessage: "revenue?" })
          : run === "append"
            ? await service.appendMessageOperator({
                assistantId: "asst-1",
                companyId: "c",
                userId: "u",
                newMessage: "revenue?",
              })
            : await service.resolveAction({ actionId: "act-1", approved: true });

      expect(assistantMessageRepo.setFigureResults).toHaveBeenCalledTimes(1);
      expect(storedOf(assistantMessageRepo).map((r) => r.resultId)).toEqual(["fig-a", "fig-b"]);
      if ("toolCalls" in out) expect(hasFigure(out.toolCalls)).toBe(false);
    }
  });

  it("pending_approval stores nothing; the resumed completed outcome stores the results gathered before the pause", async () => {
    // The pause: results gathered so far live only in the operator checkpoint.
    const paused = buildSut({ runResult: PENDING });
    const out = await paused.service.createWithFirstMessageOperator({
      companyId: "c",
      userId: "u",
      firstMessage: "revenue, then create an order",
    });
    expect(out.action).toBeDefined();
    expect(paused.assistantMessageRepo.setFigureResults).not.toHaveBeenCalled();

    // The resume: the checkpointed toolCalls (gathered before the pause) come back on the completed result.
    const resumed = buildSut({
      resumeResult: completed([
        { tool: "get_figure", input: { figure: "customer_value" }, durationMs: 2, figure: FIGURE_A },
        { tool: "create_entity", input: { type: "orders" }, durationMs: 3 },
      ]),
    });
    await resumed.service.resolveAction({ actionId: "act-1", approved: true });
    expect(resumed.assistantMessageRepo.setFigureResults).toHaveBeenCalledTimes(1);
    expect(storedOf(resumed.assistantMessageRepo).map((r) => r.resultId)).toEqual(["fig-a"]);
  });

  it("aborted turn stores nothing", async () => {
    const { service, operator, assistantMessageRepo } = buildSut();
    operator.run.mockRejectedValueOnce(new Error("aborted"));
    await expect(
      service.createWithFirstMessageOperator({ companyId: "c", userId: "u", firstMessage: "revenue?" }),
    ).rejects.toThrow("aborted");
    expect(assistantMessageRepo.setFigureResults).not.toHaveBeenCalled();
  });

  it("history appends figureResultsHistoryText to an assistant message's content", async () => {
    const expectHistory = (messages: Array<{ type: AgentMessageType; content: string }>) => {
      const user = messages.find((m) => m.content === "revenue this year?");
      expect(user).toBeDefined();
      const answer = messages.find(
        (m) => m.type === AgentMessageType.Assistant && m.content.startsWith("Revenue was 12k."),
      );
      expect(answer).toBeDefined();
      expect(answer!.content).toContain(readingText(FIGURE_A.reading, "it"));
      expect(answer!.content).toContain(`Revenue: ${formatFigureValue(1234500, "money", "EUR", "it")}`);
      // After the drop: no restricted measure, no result the reader lost.
      expect(answer!.content).not.toContain("Margin");
      expect(answer!.content.match(/Figure result:/g)).toHaveLength(1);
    };

    // runAgentTurn
    const responderSut = buildSut({ priorMessages: PRIOR_WITH_FIGURES });
    await responderSut.service.appendMessage({
      assistantId: "asst-1",
      companyId: "c",
      userId: "u",
      newMessage: "and last year?",
    });
    expectHistory(responderSut.responder.run.mock.calls[0][0].messages);
    expect(responderSut.responseLanguage.resolve).toHaveBeenCalled();

    // runOperatorTurn
    const operatorSut = buildSut({ priorMessages: PRIOR_WITH_FIGURES });
    await operatorSut.service.appendMessageOperator({
      assistantId: "asst-1",
      companyId: "c",
      userId: "u",
      newMessage: "and last year?",
    });
    expectHistory(operatorSut.operator.run.mock.calls[0][0].messages);

    // resolveAction
    const resumeSut = buildSut({ priorMessages: PRIOR_WITH_FIGURES });
    await resumeSut.service.resolveAction({ actionId: "act-1", approved: true });
    expectHistory(resumeSut.operator.resume.mock.calls[0][0].messages);

    // The stored content itself is unchanged.
    expect(PRIOR_WITH_FIGURES[1].content).toBe("Revenue was 12k.");
  });

  it("scripted model: the stored totals display equals the engine's formatFigureValue output", async () => {
    const definition: FigureDefinition = {
      id: "job_profitability",
      key: "bi_figures.figures.job_profitability",
      label: "Job profitability",
      description: "Job profitability",
      moduleId: CSV,
      rowType: "orders",
      measures: [
        {
          name: "invoiced",
          key: "bi_figures.measures.invoiced",
          label: "Invoiced",
          format: "money",
          total: { kind: "sum" },
          byMonth: true,
          onPage: true,
        },
      ],
      filters: [],
      splits: [],
      boundTo: [],
      covers: [],
      defaultSort: "invoiced",
      rowFlagWarnings: [],
      monthMode: "rowDate",
      resolvePeriod: ({ from, to }) => ({ from: from ?? "2026-01-01", to: to ?? "2026-12-21" }),
      rows: async () => ({
        rows: [
          { id: "o-1", type: "orders", name: "O-1", values: { invoiced: 123456 }, dims: {}, flags: {} },
          { id: "o-2", type: "orders", name: "O-2", values: { invoiced: 100001 }, dims: {}, flags: {} },
        ],
        currency: "EUR",
        warnings: [],
      }),
    };
    const input = { figure: "job_profitability", from: "2026-01-01", to: "2026-12-21" };
    const result = await runFigure({
      definition,
      input,
      userModuleIds: [CSV],
      locale: "en",
      now: new Date("2026-12-21T10:00:00Z"),
      resolveName: async () => null,
    });
    const output = toToolOutput(result, "en");
    const display = output.totals!.invoiced.display;

    // The scripted model copies the display text into its answer.
    const { service, assistantMessageRepo, responderResponse } = buildSut({
      responderToolCalls: [{ tool: "get_figure", input, durationMs: 5, figure: result }],
    });
    responderResponse.answer.answer = `Invoiced ${display}.`;
    const out = await service.createWithFirstMessage({ companyId: "c", userId: "u", firstMessage: "invoiced?" });

    const stored = storedOf(assistantMessageRepo)[0];
    expect(stored.totals!.invoiced).toBe(223457);
    expect(formatFigureValue(stored.totals!.invoiced, "money", stored.currency, "en")).toBe(display);
    expect(display).toBe(formatFigureValue(223457, "money", "EUR", "en"));
    expect(out.toolCalls.some((call) => "figure" in call)).toBe(false);
    expect(
      (assistantMessageRepo as any).setTrace.mock.calls[0][0].trace.includes(String(stored.totals!.invoiced)),
    ).toBe(false);
  });

  it("findById, find, patch and findByBoundContent filter messages in included", async () => {
    const { service } = buildSut();
    const check = (document: any) => {
      const stored = JSON.parse(document.included[0].attributes.figureResults);
      expect(stored.map((r: FigureResult) => r.resultId)).toEqual(["fig-a"]);
      expect(stored[0].totals).toEqual({ revenue: 1234500 });
    };
    check(await service.findById({ id: "asst-1" }));
    check(await service.find({ query: {} }));
    check(await service.patch({ id: "asst-1", title: "New" }));
    check(await service.findByBoundContent({ boundType: "projects", boundId: "p-1", query: {} }));
  });
});

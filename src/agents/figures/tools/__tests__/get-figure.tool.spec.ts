import { describe, expect, it, vi } from "vitest";
import { ToolCallRecord, ToolFactory } from "../../../graph/tools/tool.factory";
import { FigureBinding, FigureDefinition, FigureRowsInput, FigureToolOutput } from "../../interfaces/figure.interface";
import { FigureRegistry } from "../../services/figure.registry";
import { FigureToolContext, GetFigureTool } from "../get-figure.tool";

const PROFIT = "mod-profit";

function jobFigure() {
  const rows = vi.fn(async (_input: FigureRowsInput) => ({
    rows: [
      { id: "o1", type: "orders", name: "Order 1", values: { margin: 100 }, dims: {}, flags: {} },
      { id: "o2", type: "orders", name: "Order 2", values: { margin: 250 }, dims: {}, flags: {} },
    ],
    currency: "EUR",
    warnings: [],
  }));
  const definition: FigureDefinition = {
    id: "job_profitability",
    key: "bi_figures.figures.job_profitability",
    label: "Job profitability",
    description: "What each job earned.",
    moduleId: PROFIT,
    levels: [
      { name: "orders", key: "l.orders", label: "orders", rowType: "orders" },
      { name: "work-orders", key: "l.work-orders", label: "work orders", rowType: "work-orders" },
      { name: "projects", key: "l.projects", label: "projects", rowType: "projects" },
    ],
    defaultLevel: "orders",
    rowType: "orders",
    measures: [
      {
        name: "margin",
        key: "m.margin",
        label: "margin",
        format: "money",
        total: { kind: "sum" },
        byMonth: true,
        onPage: true,
      },
    ],
    filters: [
      { name: "client", key: "f.client", label: "client", type: "id", recordType: "accounts", pageFilter: true },
      {
        name: "job",
        key: "f.job",
        label: "job",
        type: "id",
        recordType: { orders: "orders", "work-orders": "work-orders", projects: "projects" },
        pageFilter: false,
      },
    ],
    splits: [{ name: "record", key: "s.record", label: "record" }],
    boundTo: [
      { type: "projects", levels: ["projects", "orders", "work-orders"], defaultLevel: "projects", pageFilter: false },
      { type: "orders", levels: ["orders", "work-orders"], defaultLevel: "orders", pageFilter: false },
      { type: "work-orders", levels: ["work-orders"], defaultLevel: "work-orders", pageFilter: false },
      { type: "accounts", fillsFilter: "client", pageFilter: true },
    ],
    covers: ["orders"],
    defaultSort: "margin",
    rowFlagWarnings: [],
    monthMode: "rowDate",
    resolvePeriod: (input) => ({ from: input.from ?? "2026-01-01", to: input.to ?? "2026-12-31" }),
    rows,
  };
  return { definition, rows };
}

function setup(
  records: Record<string, Record<string, { name?: string; code?: string }>> = {},
  options: { allows?: (moduleId: string) => boolean; adjust?: (definition: FigureDefinition) => void } = {},
) {
  const { definition, rows } = jobFigure();
  options.adjust?.(definition);
  const services: Record<string, any> = {};
  for (const [type, byId] of Object.entries(records)) {
    services[type] = {
      findRecordById: vi.fn(async ({ id }: { id: string }) => (byId[id] ? { id, ...byId[id] } : null)),
    };
  }
  const entityRegistry: any = { get: vi.fn((type: string) => services[type]) };
  const allows = vi.fn(async ({ moduleId }: { moduleId: string; action: "read" | "update" }) =>
    options.allows ? options.allows(moduleId) : true,
  );
  const jsonApiService: any = { fieldAccessResolver: { allows } };
  const tool = new GetFigureTool(
    new ToolFactory({} as any, {} as any),
    new FigureRegistry([definition]),
    entityRegistry,
    jsonApiService,
  );
  return { tool, rows, entityRegistry, allows, definition };
}

function ctx(bound: FigureBinding = null, userModuleIds: string[] = [PROFIT]): FigureToolContext {
  return { companyId: "c", userId: "u", userModuleIds, bound, locale: "en" };
}

const PROJECT = { type: "projects", id: "p1", name: "Project One" };
const ACCOUNT = { type: "accounts", id: "a1", name: "Client One" };

describe("GetFigureTool.build", () => {
  it("no figure offered → build returns null", () => {
    const { tool } = setup();
    expect(tool.build(ctx(null, []), [])).toBeNull();
    expect(tool.build(ctx("unreadable"), [])).toBeNull();
    expect(tool.build(ctx({ type: "parts", id: "x", name: "X" }), [])).toBeNull();
  });

  it("tells the model today's date, so 'this year' becomes this year's dates (C9)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
    try {
      const { tool } = setup();
      expect(tool.build(ctx(PROJECT), [])!.description).toContain("Today is 2026-12-21.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("builds get_figure with the offered catalogue in its description", async () => {
    const { tool } = setup();
    const recorder: ToolCallRecord[] = [];
    const built = tool.build(ctx(PROJECT), recorder)!;
    expect(built.name).toBe("get_figure");
    expect(built.description).toContain('Figure "job_profitability"');
    expect(built.description).toContain("copy the display text");
    expect(built.description).toContain(
      "This assistant is limited to one record: every figure is computed for that record only, and the result's reading names it.",
    );
    // The bound record's name never reaches the tool description (06-llm-calls rules 3, 7).
    expect(built.description).not.toContain("Project One");
    const out = JSON.parse(await built.invoke({ figure: "job_profitability" }));
    expect(out.totals.margin.value).toBe(350);
    expect(recorder).toHaveLength(1);
  });
});

describe("GetFigureTool.invoke", () => {
  it("rejects a figure not offered with 'not available'", async () => {
    const { tool, rows } = setup();
    const recorder: ToolCallRecord[] = [];
    const out = (await tool.invoke({ figure: "job_profitability" }, ctx(null, ["other"]), recorder)) as {
      error: string;
    };
    expect(out.error).toContain("not available");
    const unknown = (await tool.invoke({ figure: "nope" }, ctx(), recorder)) as { error: string };
    expect(unknown.error).toContain("not available");
    expect(rows).not.toHaveBeenCalled();
    expect(recorder.every((call) => call.figure === undefined)).toBe(true);
  });

  it("an id filter whose value is not the bound id answers 'this assistant is limited to <name>'", async () => {
    const { tool, rows } = setup({
      accounts: { a1: { name: "Client One" }, a2: { name: "Client Two" } },
      projects: { p2: { name: "Other" } },
    });

    // client filter in an account-bound thread
    const client = (await tool.invoke(
      { figure: "job_profitability", filters: { client: "a2" } },
      ctx(ACCOUNT),
      [],
    )) as {
      error: string;
    };
    expect(client.error).toBe("this assistant is limited to Client One");

    // job filter in a project-bound thread
    const job = (await tool.invoke(
      { figure: "job_profitability", level: "projects", filters: { job: "p2" } },
      ctx(PROJECT),
      [],
    )) as { error: string };
    expect(job.error).toBe("this assistant is limited to Project One");

    // a record the reader cannot read answers "not found" first
    const missing = (await tool.invoke(
      { figure: "job_profitability", filters: { client: "gone" } },
      ctx(ACCOUNT),
      [],
    )) as {
      error: string;
    };
    expect(missing.error).toBe("client not found");
    expect(rows).not.toHaveBeenCalled();

    // the bound id itself is accepted
    await tool.invoke({ figure: "job_profitability", filters: { client: "a1" } }, ctx(ACCOUNT), []);
    expect(rows).toHaveBeenCalledTimes(1);
  });

  it("level not in the bound rule's levels answers 'limited to'", async () => {
    const { tool, rows } = setup();
    const out = (await tool.invoke(
      { figure: "job_profitability", level: "projects" },
      ctx({ type: "orders", id: "o1", name: "Order 1" }),
      [],
    )) as { error: string };
    expect(out.error).toBe("this assistant is limited to Order 1");
    expect(rows).not.toHaveBeenCalled();
  });

  it("no level asked takes the bound rule's defaultLevel", async () => {
    const { tool, rows } = setup();
    const bound = { type: "work-orders", id: "w1", name: "WO 1" };
    await tool.invoke({ figure: "job_profitability" }, ctx(bound), []);
    expect(rows).toHaveBeenCalledTimes(1);
    expect(rows.mock.calls[0][0].level).toBe("work-orders");
    expect(rows.mock.calls[0][0].bound).toEqual(bound);
  });

  it("the binding fills the rule's fillsFilter", async () => {
    const { tool, rows } = setup({ accounts: { a1: { name: "Client One" } } });
    const recorder: ToolCallRecord[] = [];
    await tool.invoke({ figure: "job_profitability" }, ctx(ACCOUNT), recorder);
    expect(rows.mock.calls[0][0].filters).toEqual({ client: "a1" });
    // The reading names the bound record with its type label (C19: "limited to account Client One").
    expect(recorder[0].figure!.reading.bound).toEqual({
      ...ACCOUNT,
      typeLabel: { key: "bi_figures.bound_types.accounts", label: "account" },
    });
    expect(
      ((await tool.invoke({ figure: "job_profitability" }, ctx(ACCOUNT), [])) as FigureToolOutput).reading,
    ).toContain("limited to account Client One");
  });

  it("records the FigureResult on the tool-call record", async () => {
    const { tool } = setup();
    const recorder: ToolCallRecord[] = [];
    const out = (await tool.invoke({ figure: "job_profitability" }, ctx(), recorder)) as FigureToolOutput;
    expect(recorder).toHaveLength(1);
    const figure = recorder[0].figure!;
    expect(figure.figureId).toBe("job_profitability");
    expect(figure.resultId).toBe(out.resultId);
    expect(figure.totals).toEqual({ margin: 350 });
    expect(figure.rows.map((row) => row.id).sort()).toEqual(["o1", "o2"]);
    expect(recorder[0].error).toBeUndefined();
  });

  it("returns toToolOutput without rows", async () => {
    const { tool } = setup();
    const out = (await tool.invoke({ figure: "job_profitability" }, ctx(), [])) as FigureToolOutput;
    expect(out).not.toHaveProperty("rows");
    expect(out.totals!.margin.value).toBe(350);
    expect(typeof out.totals!.margin.display).toBe("string");
    expect(typeof out.reading).toBe("string");
  });

  it("FigureValidationError becomes { error }", async () => {
    const { tool } = setup();
    const recorder: ToolCallRecord[] = [];
    const out = (await tool.invoke({ figure: "job_profitability", measures: ["nope"] }, ctx(), recorder)) as {
      error: string;
    };
    expect(typeof out.error).toBe("string");
    expect(out.error.length).toBeGreaterThan(0);
    expect(recorder[0].error).toBe(out.error);
    expect(recorder[0].figure).toBeUndefined();
  });

  it("resolveName reads the named record through EntityServiceRegistry (type from recordType, or recordType[level]) and answers '<filter label> not found' when missing", async () => {
    const { tool, entityRegistry, rows } = setup({
      accounts: { a1: { name: "Client One" } },
      "work-orders": { w1: { code: "WO-001" } },
    });

    const recorder: ToolCallRecord[] = [];
    await tool.invoke(
      { figure: "job_profitability", level: "work-orders", filters: { client: "a1", job: "w1" } },
      ctx(),
      recorder,
    );
    expect(entityRegistry.get).toHaveBeenCalledWith("accounts");
    expect(entityRegistry.get).toHaveBeenCalledWith("work-orders");
    expect(rows.mock.calls[0][0].filterNames).toEqual({ client: "Client One", job: "WO-001" });
    expect(recorder[0].figure!.reading.filters.map((filter) => filter.value)).toEqual(["Client One", "WO-001"]);

    const missing = (await tool.invoke({ figure: "job_profitability", filters: { client: "gone" } }, ctx(), [])) as {
      error: string;
    };
    expect(missing.error).toBe("client not found");
    const missingJob = (await tool.invoke(
      { figure: "job_profitability", level: "projects", filters: { job: "w1" } },
      ctx(),
      [],
    )) as { error: string };
    expect(missingJob.error).toBe("job not found");
  });
});

describe("GetFigureTool — round 1 review fixes", () => {
  it("restricted measures follow the field-access resolver, not ctx.userModuleIds (C10)", async () => {
    const MARGIN = "mod-margin";
    const adjust = (definition: FigureDefinition) => {
      definition.measures.push({
        name: "secret_margin",
        key: "m.secret_margin",
        label: "secret margin",
        format: "money",
        total: { kind: "sum" },
        byMonth: true,
        onPage: true,
        restrictedTo: MARGIN,
      });
    };
    const denied = setup({}, { adjust, allows: (moduleId) => moduleId !== MARGIN });
    const recorder: ToolCallRecord[] = [];
    const out = (await denied.tool.invoke(
      { figure: "job_profitability" },
      ctx(null, [PROFIT, MARGIN]),
      recorder,
    )) as FigureToolOutput;
    expect(denied.allows).toHaveBeenCalledWith({ moduleId: MARGIN, action: "read" });
    expect(out.totals).not.toHaveProperty("secret_margin");
    expect(recorder[0].figure!.measures.map((m) => m.name)).toEqual(["margin"]);
    const asked = (await denied.tool.invoke(
      { figure: "job_profitability", measures: ["secret_margin"] },
      ctx(null, [PROFIT, MARGIN]),
      [],
    )) as { error: string };
    expect(asked.error).toContain("not available");

    // the resolver allowing it gives the measure even when userModuleIds misses it
    const allowed = setup({}, { adjust, allows: () => true });
    const withMargin = (await allowed.tool.invoke(
      { figure: "job_profitability" },
      ctx(null, [PROFIT]),
      [],
    )) as FigureToolOutput;
    expect(withMargin.totals).toHaveProperty("secret_margin");
  });

  it("bound thread: a job filter inside the bound record passes through; outside answers 'limited to' (C19)", async () => {
    const withinBound = vi.fn(async (input: { filter: string; id: string; level?: string }) => input.id === "o-in");
    const { tool, rows } = setup(
      { orders: { "o-in": { name: "Order In" }, "o-out": { name: "Order Out" } } },
      { adjust: (definition) => Object.assign(definition, { withinBound }) },
    );

    const recorder: ToolCallRecord[] = [];
    const inside = (await tool.invoke(
      { figure: "job_profitability", level: "orders", filters: { job: "o-in" } },
      ctx(PROJECT),
      recorder,
    )) as FigureToolOutput;
    expect(inside).not.toHaveProperty("error");
    expect(withinBound).toHaveBeenCalledWith({ filter: "job", id: "o-in", level: "orders" }, PROJECT);
    expect(rows.mock.calls[0][0].filters).toEqual({ job: "o-in" });
    expect(rows.mock.calls[0][0].bound).toEqual(PROJECT);

    const outside = (await tool.invoke(
      { figure: "job_profitability", level: "orders", filters: { job: "o-out" } },
      ctx(PROJECT),
      [],
    )) as { error: string };
    expect(outside.error).toBe("this assistant is limited to Project One");
    expect(rows).toHaveBeenCalledTimes(1);
  });
});

describe("GetFigureTool — round 3: one module source for description and call (C10)", () => {
  const CSV = "mod-csv";

  function customerValue(): FigureDefinition {
    return {
      ...jobFigure().definition,
      id: "customer_value",
      key: "bi_figures.figures.customer_value",
      label: "Customer value",
      moduleId: CSV,
      levels: undefined,
      defaultLevel: undefined,
      measures: [
        {
          name: "revenue",
          key: "m.revenue",
          label: "revenue",
          format: "money",
          total: { kind: "sum" },
          byMonth: true,
          onPage: true,
        },
        {
          name: "margin_amount",
          key: "m.margin_amount",
          label: "margin",
          format: "money",
          total: { kind: "sum" },
          byMonth: true,
          onPage: true,
          restrictedTo: PROFIT,
        },
      ],
      filters: [],
      boundTo: [],
      defaultSort: "revenue",
      rows: vi.fn(async () => ({
        rows: [
          { id: "a1", type: "accounts", name: "A", values: { revenue: 10, margin_amount: 3 }, dims: {}, flags: {} },
        ],
        currency: "EUR",
        warnings: [],
      })),
    };
  }

  it("resolver denies Profitability while userModuleIds holds it: description and call both leave the margin out", async () => {
    const allows = vi.fn(async ({ moduleId }: { moduleId: string }) => moduleId !== PROFIT);
    const tool = new GetFigureTool(
      new ToolFactory({} as any, {} as any),
      new FigureRegistry([jobFigure().definition, customerValue()]),
      { get: vi.fn() } as any,
      { fieldAccessResolver: { allows } } as any,
    );

    const figureModuleIds = await tool.resolveModuleIds([PROFIT, CSV]);
    expect(figureModuleIds).toEqual([CSV]);
    const figureCtx: FigureToolContext = { ...ctx(null, [PROFIT, CSV]), figureModuleIds };

    const built = tool.build(figureCtx, [])!;
    // The job figure (Profitability's own page) and the customer margin are not offered.
    expect(built.description).not.toContain('Figure "job_profitability"');
    expect(built.description).toContain('Figure "customer_value"');
    expect(built.description).toContain("revenue (money)");
    expect(built.description).not.toContain("margin_amount");

    allows.mockClear();
    const out = (await tool.invoke({ figure: "customer_value" }, figureCtx, [])) as FigureToolOutput;
    // The call reads the same module ids: no second resolver round, same measures.
    expect(allows).not.toHaveBeenCalled();
    expect(Object.keys(out.totals)).toEqual(["revenue"]);
    const job = (await tool.invoke({ figure: "job_profitability" }, figureCtx, [])) as { error: string };
    expect(job.error).toContain("not available");
  });

  it("the resolver allowing Profitability lists the margin in the description", async () => {
    const tool = new GetFigureTool(
      new ToolFactory({} as any, {} as any),
      new FigureRegistry([jobFigure().definition, customerValue()]),
      { get: vi.fn() } as any,
      { fieldAccessResolver: { allows: vi.fn(async () => true) } } as any,
    );
    const figureModuleIds = await tool.resolveModuleIds([CSV]);
    const built = tool.build({ ...ctx(null, [CSV]), figureModuleIds }, [])!;
    expect(built.description).toContain('Figure "job_profitability"');
    expect(built.description).toContain("margin_amount (money)");
  });
});

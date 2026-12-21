import { describe, expect, it } from "vitest";
import { FigureDefinition, FigureRowsInput, FigureRowsResult } from "../../interfaces/figure.interface";
import { FigureRegistry } from "../figure.registry";

const PROFIT = "mod-profit";
const CREW = "mod-crew";
const VALUE = "mod-value";

class FakeJobFigure implements FigureDefinition {
  readonly id = "job_profitability";
  readonly key = "bi_figures.figures.job_profitability";
  readonly label = "Job profitability";
  readonly description = "What each job earned.";
  readonly moduleId = PROFIT;
  readonly levels = [
    { name: "orders", key: "bi_figures.levels.orders", label: "orders", rowType: "orders" },
    { name: "projects", key: "bi_figures.levels.projects", label: "projects", rowType: "projects" },
  ];
  readonly defaultLevel = "orders";
  readonly rowType = "orders";
  readonly measures = [
    {
      name: "margin",
      key: "m.margin",
      label: "margin",
      format: "money" as const,
      total: { kind: "sum" as const },
      byMonth: true,
      onPage: true,
    },
    {
      name: "hours",
      key: "m.hours",
      label: "hours",
      format: "hours" as const,
      total: { kind: "sum" as const },
      byMonth: true,
      onPage: false,
      onlyWithSplits: ["technician"],
    },
  ];
  readonly filters = [
    { name: "client", key: "f.client", label: "client", type: "id" as const, recordType: "accounts", pageFilter: true },
    {
      name: "status",
      key: "f.status",
      label: "status",
      type: "enum" as const,
      values: [
        { value: "in_progress", key: "v.in_progress", label: "in progress" },
        { value: "finished", key: "v.finished", label: "finished" },
      ],
      pageFilter: true,
    },
  ];
  readonly splits = [
    { name: "client", key: "s.client", label: "client" },
    { name: "technician", key: "s.technician", label: "technician", requiresModule: CREW },
    { name: "month", key: "s.month", label: "month" },
  ];
  readonly boundTo = [{ type: "projects", levels: ["projects", "orders"], pageFilter: false }];
  readonly covers = ["orders"];
  readonly defaultSort = "margin";
  readonly rowFlagWarnings = [];
  readonly monthMode = "rowDate" as const;
  constructor(private readonly source: string) {}
  resolvePeriod(input: { from?: string; to?: string }) {
    return { from: input.from ?? "2026-01-01", to: input.to ?? "2026-12-31" };
  }
  async rows(_input: FigureRowsInput): Promise<FigureRowsResult> {
    return { rows: [], currency: this.source, warnings: [] };
  }
}

function valueFigure(): FigureDefinition {
  return {
    id: "customer_value",
    key: "bi_figures.figures.customer_value",
    label: "Customer value",
    description: "What each customer brought in.",
    moduleId: VALUE,
    rowType: "accounts",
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
        label: "margin amount",
        format: "money",
        total: { kind: "sum" },
        byMonth: true,
        onPage: true,
        restrictedTo: PROFIT,
      },
    ],
    filters: [
      { name: "account", key: "f.account", label: "account", type: "id", recordType: "accounts", pageFilter: true },
    ],
    splits: [{ name: "month", key: "s.month", label: "month" }],
    boundTo: [{ type: "accounts", fillsFilter: "account", pageFilter: true }],
    covers: [],
    defaultSort: "revenue",
    rowFlagWarnings: [],
    monthMode: "periodRuns",
    resolvePeriod: (input) => ({ from: input.from ?? "2026-01-01", to: input.to ?? "2026-12-31" }),
    rows: async () => ({ rows: [], currency: "EUR", warnings: [] }),
  };
}

function registry() {
  return new FigureRegistry([new FakeJobFigure("EUR"), valueFigure()]);
}

describe("FigureRegistry", () => {
  it("covers answers for the whole catalogue, whatever the reader holds (C20)", () => {
    expect(registry().covers("orders")).toBe(true);
    expect(registry().covers("invoices")).toBe(false);
  });

  it("offers only figures whose module the user holds", () => {
    const offered = registry().offered({ userModuleIds: [VALUE], bound: null });
    expect(offered.map((d) => d.id)).toEqual(["customer_value"]);
    expect(registry().offered({ userModuleIds: [], bound: null })).toEqual([]);
  });

  it("drops measures, filters and splits whose module is missing", async () => {
    const reg = registry();
    const [job] = reg.offered({ userModuleIds: [PROFIT], bound: null });
    expect(job.splits.map((s) => s.name)).toEqual(["client", "month"]);
    // hours is offered only with the technician split, which this reader cannot ask
    expect(job.measures.map((m) => m.name)).toEqual(["margin"]);
    expect(job.filters.map((f) => f.name)).toEqual(["client", "status"]);

    const [value] = reg.offered({ userModuleIds: [VALUE], bound: null });
    expect(value.measures.map((m) => m.name)).toEqual(["revenue"]);

    // cloned: the registered definition keeps everything, and the copy keeps its methods and fields
    const original = reg.get("job_profitability")!;
    expect(job).not.toBe(original);
    expect(original.measures.map((m) => m.name)).toEqual(["margin", "hours"]);
    expect(original.splits).toHaveLength(3);
    expect(job).toBeInstanceOf(FakeJobFigure);
    expect(
      (await job.rows({ filters: {}, filterNames: {}, period: { from: "a", to: "b" }, splits: [] })).currency,
    ).toBe("EUR");

    const both = reg.offered({ userModuleIds: [PROFIT, CREW, VALUE], bound: null });
    expect(both[0].splits.map((s) => s.name)).toEqual(["client", "technician", "month"]);
    expect(both[0].measures.map((m) => m.name)).toEqual(["margin", "hours"]);
    expect(both[1].measures.map((m) => m.name)).toEqual(["revenue", "margin_amount"]);
  });

  it("bound thread offers only figures whose boundTo lists the bound type", () => {
    const all = [PROFIT, VALUE];
    expect(
      registry()
        .offered({ userModuleIds: all, bound: { type: "projects", id: "p1", name: "Project A" } })
        .map((d) => d.id),
    ).toEqual(["job_profitability"]);
    expect(
      registry()
        .offered({ userModuleIds: all, bound: { type: "accounts", id: "a1", name: "Account A" } })
        .map((d) => d.id),
    ).toEqual(["customer_value"]);
    expect(registry().offered({ userModuleIds: all, bound: { type: "parts", id: "x", name: "X" } })).toEqual([]);
  });

  it("bound 'unreadable' offers nothing", () => {
    expect(registry().offered({ userModuleIds: [PROFIT, VALUE], bound: "unreadable" })).toEqual([]);
  });

  it("bound null offers every allowed figure", () => {
    expect(
      registry()
        .offered({ userModuleIds: [PROFIT, VALUE], bound: null })
        .map((d) => d.id),
    ).toEqual(["job_profitability", "customer_value"]);
  });

  it("describe lists figure ids, levels, measures, filters, splits", () => {
    const reg = registry();
    const text = reg.describe(reg.offered({ userModuleIds: [PROFIT, VALUE], bound: null }), [PROFIT, VALUE]);
    expect(text).toContain('Figure "job_profitability"');
    expect(text).toContain('Figure "customer_value"');
    expect(text).toContain("orders (default), projects");
    expect(text).toContain("margin (money)");
    expect(text).toContain("client (record id of accounts)");
    expect(text).toContain("status (one of in_progress, finished)");
    expect(text).toContain("Splits: client, month");
    expect(text).toContain("margin_amount");

    // a reader without Profitability: no restricted names, even when handed the full definitions
    const restricted = reg.describe([reg.get("customer_value")!], [VALUE]);
    expect(restricted).toContain("revenue");
    expect(restricted).not.toContain("margin");
    const noCrew = reg.describe([reg.get("job_profitability")!], [PROFIT]);
    expect(noCrew).not.toContain("technician");
    expect(noCrew).not.toContain("hours");
    expect(reg.describe([reg.get("job_profitability")!], [VALUE])).toBe("");
  });

  it("describe names the figure-level values every call returns (C6)", () => {
    const winRate = {
      name: "win_rate_pct",
      key: "m.win_rate_pct",
      label: "Win rate",
      format: "percent" as const,
    };
    const reg = new FigureRegistry([{ ...valueFigure(), figureValueMeasures: [winRate] }]);
    expect(reg.describe([reg.get("customer_value")!], [VALUE])).toContain(
      "Always returned in figureValues, one value for the whole period: win_rate_pct (Win rate, percent)",
    );
    expect(registry().describe([registry().get("customer_value")!], [VALUE])).not.toContain("Always returned");
  });

  it("throws at construction when two contributions reuse an id", () => {
    expect(() => new FigureRegistry([valueFigure(), valueFigure()])).toThrow(
      "A FIGURE_DEFINITIONS contribution must not reuse the id customer_value",
    );
  });

  it("works with no contribution", () => {
    const reg = new FigureRegistry(undefined);
    expect(reg.offered({ userModuleIds: [PROFIT], bound: null })).toEqual([]);
    expect(reg.get("job_profitability")).toBeUndefined();
  });
});

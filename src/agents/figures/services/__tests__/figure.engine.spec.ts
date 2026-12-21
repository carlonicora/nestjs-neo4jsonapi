import { describe, expect, it, vi } from "vitest";
import {
  FigureDefinition,
  FigureMeasure,
  FigureRow,
  FigureRowsInput,
  FigureRowsResult,
} from "../../interfaces/figure.interface";
import { FigureValidationError, runFigure } from "../figure.engine";

const sum = { kind: "sum" } as const;

function measure(name: string, extra: Partial<FigureMeasure> = {}): FigureMeasure {
  return {
    name,
    key: `figures.measures.${name}`,
    label: name.replace(/_/g, " "),
    format: "money",
    total: sum,
    byMonth: true,
    onPage: true,
    ...extra,
  };
}

function row(id: string, values: Record<string, number | null>, extra: Partial<FigureRow> = {}): FigureRow {
  return { id, type: "orders", name: `Order ${id}`, values, dims: {}, flags: {}, ...extra };
}

const JOB_MEASURES: FigureMeasure[] = [
  measure("invoiced"),
  measure("actual_cost"),
  measure("margin"),
  measure("margin_pct", {
    format: "percent",
    total: { kind: "ratio", numerator: "margin", denominator: "invoiced", scale: 100 },
  }),
  measure("estimate_error_pct", {
    format: "percent",
    total: {
      kind: "ratio",
      numerator: "est_actual",
      subtract: "est_estimated",
      denominator: "est_estimated",
      scale: 100,
    },
    notWithSplits: ["technician"],
  }),
  measure("job_count", { format: "count", notWithSplits: ["technician"], onPage: false }),
  measure("hours", { format: "hours", onlyWithSplits: ["technician"] }),
  measure("secret_margin", { restrictedTo: "P" }),
];

type FakeOptions = Partial<FigureDefinition> & {
  rowsFor?: (input: FigureRowsInput) => FigureRow[];
  rowsResult?: Partial<FigureRowsResult>;
};

function fakeDefinition(rows: FigureRow[], options: FakeOptions = {}) {
  const { rowsFor, rowsResult, ...overrides } = options;
  const rowsSpy = vi.fn(async (input: FigureRowsInput): Promise<FigureRowsResult> => ({
    rows: rowsFor ? rowsFor(input) : rows,
    currency: "EUR",
    warnings: [],
    ...rowsResult,
  }));
  const definition: FigureDefinition = {
    id: "job_profitability",
    key: "figures.job_profitability",
    label: "Job profitability",
    description: "Job figures",
    moduleId: "M",
    levels: [
      { name: "orders", key: "levels.orders", label: "orders", rowType: "orders" },
      { name: "projects", key: "levels.projects", label: "projects", rowType: "projects" },
    ],
    defaultLevel: "orders",
    rowType: "orders",
    measures: JOB_MEASURES,
    filters: [
      { name: "client", key: "filters.client", label: "client", type: "id", recordType: "accounts", pageFilter: true },
      {
        name: "status",
        key: "filters.status",
        label: "status",
        type: "enum",
        pageFilter: true,
        values: [
          { value: "in_progress", key: "values.in_progress", label: "in progress" },
          { value: "finished", key: "values.finished", label: "finished" },
        ],
      },
      {
        name: "rental",
        key: "filters.rental",
        label: "rental",
        type: "enum",
        pageFilter: false,
        notForLevels: ["projects"],
        values: [
          { value: "rental", key: "values.rental", label: "rental" },
          { value: "sale", key: "values.sale", label: "sale" },
        ],
      },
    ],
    splits: [
      { name: "client", key: "splits.client", label: "client" },
      { name: "status", key: "splits.status", label: "status" },
      { name: "rental", key: "splits.rental", label: "rental", notForLevels: ["projects"] },
      { name: "technician", key: "splits.technician", label: "technician", requiresModule: "C" },
      { name: "month", key: "splits.month", label: "month" },
      { name: "record", key: "splits.record", label: "record" },
    ],
    boundTo: [
      { type: "accounts", fillsFilter: "client", pageFilter: true },
      { type: "projects", levels: ["orders"], pageFilter: false },
    ],
    covers: ["orders"],
    defaultSort: "margin",
    hiddenColumns: ["est_actual", "est_estimated"],
    rowFlagWarnings: [{ flag: "costs_incomplete", key: "warnings.costs_incomplete", label: "costs not recorded yet" }],
    monthMode: "rowDate",
    resolvePeriod: ({ from, to }) => ({ from: from ?? "2026-01-01", to: to ?? "2026-12-31" }),
    rows: rowsSpy,
    ...overrides,
  };
  return { definition, rowsSpy };
}

const NOW = new Date("2026-12-21T10:00:00.000Z");

function run(definition: FigureDefinition, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return runFigure({
    definition,
    input: { figure: definition.id, ...input },
    userModuleIds: ["M", "P", "C"],
    locale: "en",
    now: NOW,
    resolveName: async (_type, id) => (id === "missing" ? null : `Name ${id}`),
    ...extra,
  });
}

describe("runFigure", () => {
  it("sum and ratio totals recompute from unrounded sums", async () => {
    const { definition } = fakeDefinition([
      row("a", { margin: 100, invoiced: 1000 }),
      row("b", { margin: -50, invoiced: 0 }),
    ]);
    const result = await run(definition, { measures: ["margin", "margin_pct"] });
    expect(result.totals).toEqual({ margin: 50, margin_pct: 5 });
  });

  it("ratio is null when the denominator sums to 0", async () => {
    const { definition } = fakeDefinition([row("a", { margin: 100, invoiced: 0 })]);
    const result = await run(definition, { measures: ["margin_pct"] });
    expect(result.totals).toEqual({ margin_pct: null });
  });

  it("weighted total skips rows with a null value or weight", async () => {
    const { definition } = fakeDefinition(
      [
        row("a", { days: 10, weight: 1 }),
        row("b", { days: 20, weight: 3 }),
        row("c", { days: null, weight: 100 }),
        row("d", { days: 1000, weight: null }),
      ],
      {
        measures: [measure("days", { format: "days", total: { kind: "weighted", weight: "weight" } })],
        defaultSort: "days",
      },
    );
    const result = await run(definition);
    expect(result.totals).toEqual({ days: 17.5 });
  });

  it("subtract ratio gives estimate error", async () => {
    const { definition } = fakeDefinition([row("a", { est_actual: 120, est_estimated: 100 })]);
    const result = await run(definition, { measures: ["estimate_error_pct"] });
    expect(result.totals).toEqual({ estimate_error_pct: 20 });
    expect(result.rows[0].values).not.toHaveProperty("est_actual");
  });

  it("page-totals cut uses totals() for the whole period and per month", async () => {
    const totals = vi.fn(async (input: FigureRowsInput) => ({
      margin: input.period.from === "2026-01-01" && input.period.to === "2026-02-28" ? 999 : 7,
    }));
    const { definition } = fakeDefinition(
      [row("a", { margin: 1 }, { date: "2026-01-05" }), row("b", { margin: 2 }, { date: "2026-02-05" })],
      { totals },
    );

    const whole = await run(definition, {
      measures: ["margin"],
      filters: { status: "finished" },
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(totals).toHaveBeenCalledTimes(1);
    expect(whole.totals).toEqual({ margin: 999 });

    totals.mockClear();
    const monthly = await run(definition, {
      measures: ["margin"],
      splits: ["month"],
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(totals).toHaveBeenCalledTimes(3);
    expect(monthly.totals).toEqual({ margin: 999 });
    expect(monthly.groups.map((group) => [group.dims.month, group.values.margin])).toEqual([
      ["2026-01", 7],
      ["2026-02", 7],
    ]);
    expect(totals.mock.calls.map(([input]) => input.period)).toContainEqual({ from: "2026-02-01", to: "2026-02-28" });

    totals.mockClear();
    const records = await run(definition, {
      measures: ["margin"],
      splits: ["record"],
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(totals).toHaveBeenCalledTimes(1);
    expect(records.totals).toEqual({ margin: 999 });
  });

  it("a filter or binding without pageFilter falls back to the total rules", async () => {
    const totals = vi.fn(async () => ({ margin: 999 }));
    const { definition } = fakeDefinition([row("a", { margin: 1 }), row("b", { margin: 2 })], { totals });

    const filtered = await run(definition, { measures: ["margin"], filters: { rental: "rental" } });
    expect(filtered.totals).toEqual({ margin: 3 });

    const bound = await run(
      definition,
      { measures: ["margin"] },
      { bound: { type: "projects", id: "p1", name: "Villa" } },
    );
    expect(bound.totals).toEqual({ margin: 3 });
    // The reading names the bound record with its type label (C19).
    expect(bound.reading.bound).toEqual({
      type: "projects",
      id: "p1",
      name: "Villa",
      typeLabel: { key: "bi_figures.bound_types.projects", label: "project" },
    });
    expect(totals).not.toHaveBeenCalled();
  });

  it("page link only for a page cut", async () => {
    const pageLink = vi.fn(() => "/profitability?client=c1");
    const { definition } = fakeDefinition([row("a", { margin: 1 }, { date: "2026-01-01" })], { pageLink });

    const linked = await run(definition, { measures: ["margin"], filters: { client: "c1" } });
    expect(linked.pageLink).toBe("/profitability?client=c1");
    expect(pageLink).toHaveBeenCalledWith(expect.objectContaining({ filterNames: { client: "Name c1" } }));

    pageLink.mockClear();
    for (const input of [
      { measures: ["margin"], splits: ["month"] },
      { measures: ["margin"], splits: ["record"] },
      { measures: ["margin"], splits: ["client"] },
      { measures: ["margin", "job_count"] },
      { measures: ["margin"], filters: { rental: "sale" } },
    ]) {
      const result = await run(definition, input);
      expect(result.pageLink).toBeNull();
    }
    expect(pageLink).not.toHaveBeenCalled();
  });

  it("onlyWithSplits measures appear only with that split", async () => {
    const { definition } = fakeDefinition([
      row("a", { margin: 10, hours: 2 }, { dims: { technician: "u1" }, dimLabels: { technician: "Mario" } }),
    ]);
    const plain = await run(definition);
    expect(plain.measures.map((m) => m.name)).not.toContain("hours");

    const byTechnician = await run(definition, { splits: ["technician"] });
    expect(byTechnician.measures.map((m) => m.name)).toContain("hours");
    expect(byTechnician.measures.map((m) => m.name)).not.toContain("job_count");
    expect(byTechnician.groups[0].labels.technician).toBe("Mario");
  });

  it("a sort measure not asked for is added to the result (C8)", async () => {
    const { definition } = fakeDefinition([row("a", { margin: 1, invoiced: 5 })]);
    const result = await run(definition, { measures: ["margin"], sort: "invoiced" });
    expect(result.measures.map((m) => m.name)).toEqual(["margin", "invoiced"]);
  });

  it("record split with a month split: top limit records by the whole-period sort measure, each shown by month (C8)", async () => {
    const { definition, rowsSpy } = fakeDefinition([], {
      monthMode: "periodRuns",
      rowsFor: (input) =>
        input.period.from === "2026-01-01" && input.period.to === "2026-02-28"
          ? [row("a", { margin: 10 }), row("b", { margin: 30 }), row("c", { margin: 20 })]
          : input.period.from === "2026-01-01"
            ? [row("a", { margin: 4 }), row("b", { margin: 15 }), row("c", { margin: 20 })]
            : [row("a", { margin: 6 }), row("b", { margin: 15 })],
    });
    const result = await run(definition, {
      measures: ["margin"],
      splits: ["record", "month"],
      limit: 2,
      from: "2026-01-01",
      to: "2026-02-28",
    });
    expect(rowsSpy).toHaveBeenCalledTimes(3);
    expect(result.groups.map((g) => [g.recordId, g.dims.month, g.values.margin])).toEqual([
      ["b", "2026-01", 15],
      ["b", "2026-02", 15],
      ["c", "2026-01", 20],
    ]);
    expect(result.groupCount).toBe(3);
    expect(result.other).toBeNull();
  });

  it("no rows: zero or empty totals and the no_records note", async () => {
    const { definition } = fakeDefinition([]);
    const result = await run(definition, { measures: ["margin", "margin_pct"] });
    expect(result.totals).toEqual({ margin: 0, margin_pct: null });
    expect(result.rowCount).toBe(0);
    expect(result.notes.map((note) => note.key)).toContain("bi_figures.notes.no_records");
    expect(result.reading.figure.label).toBe("Job profitability");
  });

  it("sort on a restricted or unknown measure answers 'not available'", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { sort: "secret_margin" }, { userModuleIds: ["M"] })).rejects.toThrow(
      new FigureValidationError("sort by secret margin is not available"),
    );
    await expect(run(definition, { sort: "nope" })).rejects.toThrow(/not available/);
  });

  it("unknown measure, filter, split or level answers a validation error naming the allowed ones", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { measures: ["nope"] })).rejects.toThrow(/unknown measure "nope".*margin_pct/);
    await expect(run(definition, { filters: { nope: "x" } })).rejects.toThrow(
      /unknown filter "nope".*client, status, rental/,
    );
    await expect(run(definition, { splits: ["nope"] })).rejects.toThrow(/unknown split "nope".*client.*record/);
    await expect(run(definition, { level: "nope" })).rejects.toThrow(/unknown level "nope".*orders, projects/);
    await expect(run(definition, { filters: { status: "nope" } })).rejects.toThrow(/in_progress, finished/);

    const { definition: flat } = fakeDefinition([], { levels: undefined, defaultLevel: undefined });
    await expect(run(flat, { level: "orders" })).rejects.toThrow(FigureValidationError);
  });

  it("a filter or split with notForLevels for the asked level answers '<label> is not available for <level label>'", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { level: "projects", filters: { rental: "rental" } })).rejects.toThrow(
      "rental is not available for projects",
    );
    await expect(run(definition, { level: "projects", splits: ["rental"] })).rejects.toThrow(
      "rental is not available for projects",
    );
  });

  it("enum filter values show their label in the reading", async () => {
    const { definition } = fakeDefinition([]);
    const result = await run(definition, { filters: { status: "in_progress", client: "c1" } });
    expect(result.reading.filters).toEqual([
      { key: "filters.status", label: "status", value: "in progress", valueKey: "values.in_progress" },
      { key: "filters.client", label: "client", value: "Name c1" },
    ]);
  });

  it("an enum filter's reading carries the chosen value's label key as valueKey", async () => {
    const { definition } = fakeDefinition([]);
    const result = await run(definition, { filters: { rental: "rental" } });
    expect(result.reading.filters).toEqual([
      { key: "filters.rental", label: "rental", value: "rental", valueKey: "values.rental" },
    ]);
  });

  it("an id filter whose record is missing answers '<filter label> not found'", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { filters: { client: "missing" } })).rejects.toThrow("client not found");
  });

  it("monthMode periodRuns runs rows() once per clipped month and the total from the whole-period run", async () => {
    const { definition, rowsSpy } = fakeDefinition([], {
      monthMode: "periodRuns",
      rowsFor: (input) => [
        row("a", { margin: input.period.from === "2026-01-15" && input.period.to === "2026-03-10" ? 100 : 1 }),
      ],
    });
    const result = await run(definition, {
      measures: ["margin"],
      splits: ["month"],
      from: "2026-01-15",
      to: "2026-03-10",
    });
    expect(rowsSpy.mock.calls.map(([input]) => input.period)).toEqual([
      { from: "2026-01-15", to: "2026-03-10" },
      { from: "2026-01-15", to: "2026-01-31" },
      { from: "2026-02-01", to: "2026-02-28" },
      { from: "2026-03-01", to: "2026-03-10" },
    ]);
    expect(result.totals).toEqual({ margin: 100 });
    expect(result.groups.map((g) => [g.dims.month, g.values.margin])).toEqual([
      ["2026-01", 1],
      ["2026-02", 1],
      ["2026-03", 1],
    ]);
    expect(result.rows.map((r) => r.dims.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(result.reading.wholePeriodTotal).toBe(true);
    expect(result.notes.map((note) => note.key)).toContain("bi_figures.notes.whole_period_total");
  });

  it("monthMode rowDate groups the whole-period rows by FigureRow.date month", async () => {
    const { definition, rowsSpy } = fakeDefinition([
      row("a", { margin: 5 }, { date: "2026-03-02" }),
      row("b", { margin: 7 }, { date: "2026-01-20" }),
      row("c", { margin: 1 }, { date: "2026-03-30" }),
    ]);
    const result = await run(definition, {
      measures: ["margin"],
      splits: ["month"],
      from: "2026-01-01",
      to: "2026-03-31",
    });
    expect(rowsSpy).toHaveBeenCalledTimes(1);
    expect(result.groups.map((g) => [g.dims.month, g.values.margin])).toEqual([
      ["2026-01", 7],
      ["2026-02", 0],
      ["2026-03", 6],
    ]);
    expect(result.totals).toEqual({ margin: 13 });
    expect(result.notes.map((note) => note.key)).toContain("bi_figures.notes.whole_period_total");
  });

  it("more than 24 months answers the §7 message", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { splits: ["month"], from: "2024-01-01", to: "2026-01-31" })).rejects.toThrow(
      new FigureValidationError("period too long for a monthly split, at most 24 months"),
    );
    await expect(run(definition, { splits: ["month"], from: "2024-01-01", to: "2025-12-31" })).resolves.toBeTruthy();
  });

  it("at most two splits, one of them by month", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { splits: ["client", "status"] })).rejects.toThrow(
      "at most two splits, one of them by month",
    );
    await expect(run(definition, { splits: ["client", "status", "month"] })).rejects.toThrow(
      "at most two splits, one of them by month",
    );
    await expect(run(definition, { splits: ["client", "month"] })).resolves.toBeTruthy();
  });

  it("top 50 groups plus Other for summable measures", async () => {
    const rows = Array.from({ length: 60 }, (_, index) =>
      row(
        `r${index}`,
        { margin: 100 - index, invoiced: 1000 },
        { dims: { client: `c${index}` }, dimLabels: { client: `Client ${index}` } },
      ),
    );
    const { definition } = fakeDefinition(rows);
    const result = await run(definition, { measures: ["margin", "margin_pct"], splits: ["client"] });
    expect(result.groups).toHaveLength(50);
    expect(result.groupCount).toBe(60);
    expect(result.groups[0]).toMatchObject({ dims: { client: "c0" }, labels: { client: "Client 0" } });
    const restMargin = rows.slice(50).reduce((total, r) => total + (r.values.margin ?? 0), 0);
    expect(result.other?.values.margin).toBe(restMargin);
    expect(result.other?.values.margin_pct).toBeCloseTo((restMargin / 10000) * 100);
  });

  it("record split returns ranked rows, limit default 10, capped at 50 with a note, no Other", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => row(`r${index}`, { margin: index }));
    const { definition } = fakeDefinition(rows);

    const ranked = await run(definition, { measures: ["margin"], splits: ["record"] });
    expect(ranked.groups).toHaveLength(10);
    expect(ranked.groups[0]).toMatchObject({ recordId: "r59", recordType: "orders", labels: { record: "Order r59" } });
    expect(ranked.other).toBeNull();
    expect(ranked.groupCount).toBe(60);

    const capped = await run(definition, { measures: ["margin"], splits: ["record"], limit: 80 });
    expect(capped.groups).toHaveLength(50);
    expect(capped.notes.map((note) => note.key)).toContain("bi_figures.notes.limit_capped");
    expect(capped.other).toBeNull();
  });

  it("limit without record or built-in split is a validation error", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { limit: 5 })).rejects.toThrow(FigureValidationError);
    await expect(run(definition, { limit: 5, splits: ["client"] })).rejects.toThrow(FigureValidationError);
  });

  it("built-in split has no totals, keeps the rows' order and returns ≤ 50 groups, first 50 of N", async () => {
    const rows = Array.from({ length: 55 }, (_, index) => row(`s${index}`, { reached: index }, { type: "" }));
    const { definition } = fakeDefinition(rows, {
      levels: undefined,
      defaultLevel: undefined,
      measures: [measure("reached", { format: "count", total: { kind: "none" } })],
      defaultSort: "reached",
      splits: [],
      builtInSplit: { name: "steps", key: "splits.steps", label: "steps" },
    });
    const result = await run(definition);
    expect(result.totals).toBeNull();
    expect(result.groups).toHaveLength(50);
    expect(result.groupCount).toBe(55);
    expect(result.groups.slice(0, 3).map((g) => g.dims.steps)).toEqual(["s0", "s1", "s2"]);
    expect(result.other).toBeNull();
  });

  it("restricted measures are dropped when the module is missing", async () => {
    const { definition } = fakeDefinition([row("a", { margin: 1, secret_margin: 9 }, { dims: { client: "c" } })]);
    const result = await run(definition, { splits: ["client"] }, { userModuleIds: ["M"] });
    expect(result.measures.map((m) => m.name)).not.toContain("secret_margin");
    expect(result.totals).not.toHaveProperty("secret_margin");
    expect(result.groups[0].values).not.toHaveProperty("secret_margin");
    expect(result.rows[0].values).not.toHaveProperty("secret_margin");
    await expect(run(definition, { measures: ["secret_margin"] }, { userModuleIds: ["M"] })).rejects.toThrow(
      "secret margin is not available",
    );
  });

  it("a split needing a module the user lacks answers 'not available'", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { splits: ["technician"] }, { userModuleIds: ["M"] })).rejects.toThrow(
      "split by technician is not available",
    );
  });

  it("measures not allowed with a split answer 'not available by technician'", async () => {
    const { definition } = fakeDefinition([]);
    await expect(run(definition, { measures: ["job_count"], splits: ["technician"] })).rejects.toThrow(
      "job count is not available by technician",
    );
  });

  it("month split leaves out measures with byMonth false and adds the waiting note", async () => {
    const { definition } = fakeDefinition([], {
      monthMode: "periodRuns",
      measures: [
        measure("reached", { format: "count" }),
        measure("waiting_count", { format: "count", byMonth: false }),
      ],
      defaultSort: "reached",
    });
    const result = await run(definition, { splits: ["month"], from: "2026-01-01", to: "2026-02-28" });
    expect(result.measures.map((m) => m.name)).toEqual(["reached"]);
    expect(result.notes.map((note) => note.key)).toContain("bi_figures.notes.waiting_not_by_month");

    await expect(run(definition, { measures: ["waiting_count"], splits: ["month"] })).rejects.toThrow(
      "not available by month",
    );
  });

  it("rows capped at 500, rowCount keeps N", async () => {
    const rows = Array.from({ length: 620 }, (_, index) => row(`r${index}`, { margin: 1 }));
    const { definition } = fakeDefinition(rows);
    const result = await run(definition, { measures: ["margin"] });
    expect(result.rows).toHaveLength(500);
    expect(result.rowCount).toBe(620);
    expect(result.totals).toEqual({ margin: 620 });
  });

  it("warnings from row flags and page counts; count > 0 only", async () => {
    const { definition } = fakeDefinition(
      [
        row("a", { margin: 1 }, { flags: { costs_incomplete: true } }),
        row("b", { margin: 1 }, { flags: { costs_incomplete: false } }),
        row("c", { margin: 1 }, { flags: { costs_incomplete: true } }),
      ],
      {
        rowFlagWarnings: [
          { flag: "costs_incomplete", key: "warnings.costs_incomplete", label: "costs not recorded yet" },
          { flag: "rate_missing", key: "warnings.rate_missing", label: "rate missing" },
        ],
        rowsResult: {
          warnings: [
            { key: "warnings.missing_end_date", label: "missing end date", count: 4 },
            { key: "warnings.cost_missing", label: "cost missing", count: 0 },
          ],
        },
      },
    );
    const result = await run(definition, { measures: ["margin"] });
    expect(result.warnings).toEqual([
      { key: "warnings.costs_incomplete", label: "costs not recorded yet", count: 2 },
      { key: "warnings.missing_end_date", label: "missing end date", count: 4 },
    ]);
  });

  it("reading carries resolved filter names and the bound record", async () => {
    const resolveName = vi.fn(async (_type: string, id: string) => `Resolved ${id}`);
    const { definition } = fakeDefinition([]);
    const bound = { type: "accounts", id: "c1", name: "Rossi Srl" };
    const result = await run(definition, { measures: ["margin"], filters: { client: "c1" } }, { bound, resolveName });
    expect(resolveName).toHaveBeenCalledWith("accounts", "c1");
    expect(result.reading).toMatchObject({
      figure: { key: "figures.job_profitability", label: "Job profitability" },
      measures: [{ key: "figures.measures.margin", label: "margin" }],
      level: { key: "levels.orders", label: "orders" },
      filters: [{ key: "filters.client", label: "client", value: "Resolved c1" }],
      period: { from: "2026-01-01", to: "2026-12-31" },
      bound,
      wholePeriodTotal: false,
    });
    expect(result).toMatchObject({
      kind: "figure",
      figureId: "job_profitability",
      currency: "EUR",
      asOf: NOW.toISOString(),
    });
    expect(result.moduleIds).toEqual(["M"]);
    expect(result.resultId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("the page period error becomes a validation error with the page's message", async () => {
    const { definition } = fakeDefinition([], {
      resolvePeriod: () => {
        throw new Error("from must be before to");
      },
    });
    await expect(run(definition, { from: "2026-02-01", to: "2026-01-01" })).rejects.toThrow(
      new FigureValidationError("from must be before to"),
    );
  });
});

describe("runFigure — round 1 review fixes", () => {
  it("copies the definition's page and figureValueMeasures into the result (C17, C6)", async () => {
    const page = { key: "bi_figures.pages.profitability", label: "Profitability" };
    const figureValueMeasures = [
      { name: "win_rate_pct", key: "bi_figures.measures.win_rate_pct", label: "win rate", format: "percent" as const },
    ];
    const { definition } = fakeDefinition([row("a", { margin: 1 })], { page, figureValueMeasures });
    const result = await run(definition, { measures: ["margin"] });
    expect(result.page).toEqual(page);
    expect(result.figureValueMeasures).toEqual(figureValueMeasures);
  });

  it("pageFor names the page for this cut and wins over page (C17, §6)", async () => {
    const page = { key: "bi_figures.pages.customer_supplier_value", label: "Customer and supplier value" };
    const accountPage = { key: "bi_figures.pages.account_value", label: "Account value" };
    const { definition } = fakeDefinition([row("a", { margin: 1 })], { page, pageFor: () => accountPage });
    const result = await run(definition, { measures: ["margin"] });
    expect(result.page).toEqual(accountPage);
  });

  it("a warning restricted to a module the user lacks is dropped, row-flag or page-level (C10, anti-goal 2)", async () => {
    const { definition } = fakeDefinition(
      [row("a", { margin: 1 }, { flags: { margin_rate_missing: true, costs_incomplete: true } })],
      {
        rowFlagWarnings: [
          { flag: "costs_incomplete", key: "warnings.costs_incomplete", label: "costs not recorded yet" },
          {
            flag: "margin_rate_missing",
            key: "warnings.margin_rate_missing",
            label: "margin rate missing",
            restrictedTo: "P",
          },
        ],
        rowsResult: {
          warnings: [{ key: "warnings.margin_cost", label: "margin cost missing", count: 3, restrictedTo: "P" }],
        },
      },
    );
    const without = await run(definition, { measures: ["margin"] }, { userModuleIds: ["M"] });
    expect(without.warnings.map((w) => w.key)).toEqual(["warnings.costs_incomplete"]);

    const holding = await run(definition, { measures: ["margin"] });
    expect(holding.warnings).toEqual([
      { key: "warnings.costs_incomplete", label: "costs not recorded yet", count: 1 },
      { key: "warnings.margin_rate_missing", label: "margin rate missing", count: 1, restrictedTo: "P" },
      { key: "warnings.margin_cost", label: "margin cost missing", count: 3, restrictedTo: "P" },
    ]);
  });

  it("a month split on a figure that declares none answers 'not available by month' (§7 supplier price change)", async () => {
    const { definition } = fakeDefinition([], { splits: [{ name: "record", key: "splits.record", label: "record" }] });
    await expect(run(definition, { splits: ["month"] })).rejects.toThrow(
      new FigureValidationError("not available by month"),
    );
  });
});

describe("runFigure — record count label (§6)", () => {
  it("names the records read with the level: '14 orders', key bi_figures.record_counts.orders", async () => {
    const rows = Array.from({ length: 14 }, (_, index) => row(`o${index}`, { margin: 1 }));
    const { definition } = fakeDefinition(rows);
    const result = await run(definition, { measures: ["margin"] });
    expect(result.rowsLabel).toEqual({
      key: "bi_figures.record_counts.orders",
      label: "14 orders",
      params: { count: "14" },
    });
  });

  it("uses the singular for one record and the rows' type when the figure has no level", async () => {
    const { definition } = fakeDefinition([row("a", { margin: 1 }, { type: "accounts" })], {
      levels: undefined,
      defaultLevel: undefined,
    });
    const result = await run(definition, { measures: ["margin"] });
    expect(result.rowsLabel?.label).toBe("1 account");
  });

  it("counts each record once when split by month", async () => {
    const { definition } = fakeDefinition([
      row("a", { margin: 1 }, { date: "2026-01-10" }),
      row("b", { margin: 1 }, { date: "2026-02-10" }),
    ]);
    const result = await run(definition, { measures: ["margin"], splits: ["month"] });
    expect(result.rowsLabel?.label).toBe("2 orders");
  });

  it("has no label without records or for a type with no name", async () => {
    expect((await run(fakeDefinition([]).definition, { measures: ["margin"] })).rowsLabel).toBeUndefined();
    const { definition } = fakeDefinition([row("s", { margin: 1 }, { type: "" })], {
      levels: undefined,
      defaultLevel: undefined,
    });
    expect((await run(definition, { measures: ["margin"] })).rowsLabel).toBeUndefined();
  });
});

describe("runFigure — naming the built-in split (C6)", () => {
  it("accepts the built-in split among the splits, as it always applies", async () => {
    const rows = [row("s1", { reached: 3 }, { type: "" }), row("s2", { reached: 1 }, { type: "" })];
    const { definition } = fakeDefinition(rows, {
      levels: undefined,
      defaultLevel: undefined,
      measures: [measure("reached", { format: "count", total: { kind: "none" } })],
      defaultSort: "reached",
      splits: [],
      builtInSplit: { name: "steps", key: "splits.steps", label: "steps" },
    });
    const named = await run(definition, { splits: ["steps"] });
    const plain = await run(definition);
    expect(named.groups).toEqual(plain.groups);
    expect(named.reading.splits).toEqual(plain.reading.splits);
  });
});

describe("runFigure — naming a figure-level value (C6)", () => {
  it("accepts a figure-level value among the measures and returns it, with the default measures when nothing else is named", async () => {
    const figureValueMeasures = [
      { name: "win_rate_pct", key: "m.win_rate_pct", label: "win rate", format: "percent" as const },
    ];
    const { definition } = fakeDefinition([row("a", { margin: 1, invoiced: 2 })], {
      figureValueMeasures,
    });
    const plain = await run(definition);
    const named = await run(definition, { measures: ["win_rate_pct"] });
    expect(named.measures.map((measure) => measure.name)).toEqual(plain.measures.map((measure) => measure.name));
    const mixed = await run(definition, { measures: ["win_rate_pct", "margin"] });
    expect(mixed.measures.map((measure) => measure.name)).toEqual(["margin"]);
  });
});

import { describe, expect, it } from "vitest";
import { FigureReading, FigureResult } from "../../interfaces/figure.interface";
import { boundTypeLabel, readingBound, readingText, toToolOutput } from "../figure.reading";

const reading: FigureReading = {
  figure: { key: "f.job", label: "Job profitability" },
  measures: [
    { key: "m.margin", label: "margin" },
    { key: "m.margin_pct", label: "margin %" },
  ],
  level: { key: "l.orders", label: "orders" },
  filters: [{ key: "f.client", label: "client", value: "Rossi Srl" }],
  splits: [{ key: "s.month", label: "month" }],
  period: { from: "2026-01-01", to: "2026-12-21" },
  bound: {
    type: "projects",
    id: "p1",
    name: "Villa Rossi",
    typeLabel: { key: "bi_figures.bound_types.projects", label: "project" },
  },
  wholePeriodTotal: true,
};

function result(extra: Partial<FigureResult> = {}): FigureResult {
  return {
    resultId: "r1",
    kind: "figure",
    figureId: "job_profitability",
    moduleIds: ["M"],
    reading,
    measures: [
      { name: "margin", key: "m.margin", label: "margin", format: "money" },
      { name: "margin_pct", key: "m.margin_pct", label: "margin %", format: "percent" },
    ],
    totals: { margin: 1240000, margin_pct: 18.21 },
    figureValues: { win_rate_pct: 40 },
    groups: [{ dims: { month: "2026-01" }, labels: { month: "Jan 2026" }, values: { margin: 100, margin_pct: null } }],
    other: { dims: {}, labels: {}, values: { margin: 5 } },
    groupCount: 1,
    rows: [{ id: "o1", type: "orders", name: "O1", dims: {}, values: { margin: 100 } }],
    rowCount: 1,
    warnings: [{ key: "w.costs", label: "costs not recorded yet", count: 2 }],
    notes: [{ key: "n.whole", label: "total is for the whole period" }],
    currency: "EUR",
    pageLink: null,
    asOf: "2026-12-21T10:00:00.000Z",
    ...extra,
  };
}

describe("readingText", () => {
  it("leaves the period out when the reading has none (a count)", () => {
    const text = readingText({ ...reading, period: { from: "", to: "" } }, "en");
    expect(text).not.toContain("–");
    expect(text).toContain("limited to project Villa Rossi");
  });

  it("joins figure · measures · level · filters · splits · period · bound with ' · '", () => {
    expect(readingText(reading, "en")).toBe(
      "Job profitability · margin, margin % · orders · client Rossi Srl · by month · Jan 1, 2026 – Dec 21, 2026 · limited to project Villa Rossi",
    );
  });

  it("names the bound record with its type, and without one when the type has no label (C19)", () => {
    const bound = { type: "work-orders", id: "w1", name: "WO-12" };
    expect(readingText({ ...reading, bound: readingBound(bound) }, "en")).toContain("limited to work order WO-12");
    expect(readingText({ ...reading, bound: { type: "parts", id: "x", name: "Bolt" } }, "en")).toContain(
      "limited to Bolt",
    );
  });

  it("labels the four bound types with their bi_figures.bound_types key (C19)", () => {
    expect(["accounts", "projects", "orders", "work-orders"].map(boundTypeLabel)).toEqual([
      { key: "bi_figures.bound_types.accounts", label: "account" },
      { key: "bi_figures.bound_types.projects", label: "project" },
      { key: "bi_figures.bound_types.orders", label: "order" },
      { key: "bi_figures.bound_types.work-orders", label: "work order" },
    ]);
    expect(boundTypeLabel("parts")).toBeUndefined();
    expect(readingBound({ type: "parts", id: "x", name: "Bolt" })).toEqual({ type: "parts", id: "x", name: "Bolt" });
  });

  it("leaves out what the reading does not have", () => {
    expect(readingText({ ...reading, level: undefined, filters: [], splits: [], bound: undefined }, "en")).toBe(
      "Job profitability · margin, margin % · Jan 1, 2026 – Dec 21, 2026",
    );
  });
});

describe("toToolOutput", () => {
  it("gives every value raw and as display text, without rows", () => {
    const output = toToolOutput(result(), "en");
    expect(output).toEqual({
      resultId: "r1",
      reading: readingText(reading, "en"),
      totals: {
        margin: { value: 1240000, display: "€12,400.00" },
        margin_pct: { value: 18.21, display: "18.2%" },
      },
      figureValues: { win_rate_pct: { value: 40, display: "40.0%" } },
      groups: [
        {
          label: "Jan 2026",
          values: { margin: { value: 100, display: "€1.00" }, margin_pct: { value: null, display: "—" } },
        },
      ],
      other: { values: { margin: { value: 5, display: "€0.05" } } },
      warnings: ["costs not recorded yet (2)"],
      notes: ["total is for the whole period"],
    });
    expect(output).not.toHaveProperty("rows");
  });

  it("a total over several currencies shows each currency's value", () => {
    const output = toToolOutput(
      result({ currencies: { EUR: { margin: 100 }, USD: { margin: 200 } }, totals: { margin: null } }),
      "en",
    );
    expect(output.totals?.margin.display).toBe("€1.00; $2.00");
  });

  it("a built-in split has no totals", () => {
    expect(toToolOutput(result({ totals: null }), "en").totals).toBeNull();
  });
});

describe("toToolOutput — round 1 review fixes", () => {
  it("adds 'first <shown> of <groupCount>' when groups were cut and there is no Other group (C6)", () => {
    const groups = Array.from({ length: 50 }, (_, index) => ({
      dims: { steps: `s${index}` },
      labels: { steps: `Step ${index}` },
      values: { margin: index },
    }));
    const cut = toToolOutput(result({ groups, groupCount: 55, other: null, notes: [] }), "en");
    expect(cut.notes).toEqual(["first 50 of 55"]);

    // an Other group holds the rest: no note
    expect(toToolOutput(result({ groups, groupCount: 55, notes: [] }), "en").notes).toEqual([]);
    // every group shown: no note
    expect(toToolOutput(result({ groups, groupCount: 50, other: null, notes: [] }), "en").notes).toEqual([]);
  });

  it("counts a record split by month once per record, not once per month", () => {
    const groups = ["r1", "r2"].flatMap((id) =>
      ["2026-01", "2026-02"].map((month) => ({
        dims: { record: id, month },
        labels: { record: id, month },
        values: { margin: 1 },
      })),
    );
    expect(toToolOutput(result({ groups, groupCount: 12, other: null, notes: [] }), "en").notes).toEqual([
      "first 2 of 12",
    ]);
    expect(toToolOutput(result({ groups, groupCount: 2, other: null, notes: [] }), "en").notes).toEqual([]);
  });

  it("figure-level values take label and format from figureValueMeasures", () => {
    const output = toToolOutput(
      result({
        figureValues: { win_rate: 40 },
        figureValueMeasures: [{ name: "win_rate", key: "m.win_rate", label: "win rate", format: "percent" }],
      }),
      "en",
    );
    expect(output.figureValues).toEqual({ win_rate: { value: 40, display: "40.0%", label: "win rate" } });
  });
});

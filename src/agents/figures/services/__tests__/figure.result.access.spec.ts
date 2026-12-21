import { describe, expect, it, vi } from "vitest";
import type { ToolCallRecord } from "../../../graph/tools/tool.factory";
import type { FigureResult } from "../../interfaces/figure.interface";
import { formatFigureValue } from "../figure.format";
import { readingText } from "../figure.reading";
import {
  collectFigureResults,
  figureResultsHistoryText,
  filterFigureResults,
  filterFigureResultsInDocument,
  withoutFigures,
} from "../figure.result.access";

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
      measures: [
        { key: "bi_figures.measures.revenue", label: "Revenue" },
        { key: "bi_figures.measures.margin_amount", label: "Margin" },
      ],
      filters: [],
      splits: [],
      period: { from: "2026-01-01", to: "2026-12-21" },
      wholePeriodTotal: false,
    },
    measures: [
      { key: "bi_figures.measures.revenue", label: "Revenue", name: "revenue", format: "money" },
      {
        key: "bi_figures.measures.margin_amount",
        label: "Margin",
        name: "margin_amount",
        format: "money",
        restrictedTo: PROFITABILITY,
      },
    ],
    totals: { revenue: 1234500, margin_amount: 200000 },
    figureValues: {},
    groups: [
      { dims: { client: "c-1" }, labels: { client: "Rossi" }, values: { revenue: 1000000, margin_amount: 150000 } },
    ],
    other: { dims: {}, labels: {}, values: { revenue: 234500, margin_amount: 50000 } },
    groupCount: 2,
    rows: [
      { id: "acc-1", type: "accounts", name: "Rossi", dims: {}, values: { revenue: 1000000, margin_amount: 150000 } },
      {
        id: "acc-gone",
        type: "accounts",
        name: "Deleted Srl",
        dims: {},
        values: { revenue: 234500, margin_amount: 50000 },
      },
    ],
    rowCount: 2,
    warnings: [],
    notes: [],
    currency: "EUR",
    pageLink: null,
    asOf: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

const allowsOnly =
  (...held: string[]) =>
  (moduleId: string) =>
    held.includes(moduleId);

describe("figure.result.access", () => {
  describe("filterFigureResults", () => {
    it("filterFigureResults drops a result whose moduleIds the reader lacks", async () => {
      const kept = makeResult({ resultId: "kept" });
      const lost = makeResult({ resultId: "lost", moduleIds: [PROFITABILITY] });
      const out = await filterFigureResults(JSON.stringify([kept, lost]), allowsOnly(CSV));
      expect(JSON.parse(out!).map((r: FigureResult) => r.resultId)).toEqual(["kept"]);

      const none = await filterFigureResults(JSON.stringify([lost]), allowsOnly(CSV));
      expect(none).toBeUndefined();
    });

    it("drops restricted measures from measures, totals, groups, other and rows", async () => {
      const out = JSON.parse((await filterFigureResults(JSON.stringify([makeResult()]), allowsOnly(CSV)))!)[0];
      expect(out.measures.map((m: { name: string }) => m.name)).toEqual(["revenue"]);
      expect(out.totals).toEqual({ revenue: 1234500 });
      expect(out.groups[0].values).toEqual({ revenue: 1000000 });
      expect(out.other.values).toEqual({ revenue: 234500 });
      expect(out.rows.map((r: { values: unknown }) => r.values)).toEqual([{ revenue: 1000000 }, { revenue: 234500 }]);

      const withProfitability = JSON.parse(
        (await filterFigureResults(JSON.stringify([makeResult()]), allowsOnly(CSV, PROFITABILITY)))!,
      )[0];
      expect(withProfitability.totals).toEqual({ revenue: 1234500, margin_amount: 200000 });
    });

    it("keeps rows of records as saved", async () => {
      const out = JSON.parse(
        (await filterFigureResults(JSON.stringify([makeResult()]), allowsOnly(CSV, PROFITABILITY)))!,
      )[0];
      expect(out.rows.map((r: { id: string }) => r.id)).toEqual(["acc-1", "acc-gone"]);
      expect(out.rows[1].name).toBe("Deleted Srl");
    });

    it("returns undefined for undefined input", async () => {
      const allows = vi.fn(() => true);
      await expect(filterFigureResults(undefined, allows)).resolves.toBeUndefined();
      await expect(filterFigureResults("not json", allows)).resolves.toBeUndefined();
      expect(allows).not.toHaveBeenCalled();
    });
  });

  describe("figureResultsHistoryText", () => {
    it("figureResultsHistoryText renders each kept result's reading and totals display, after the drop", async () => {
      const result = makeResult();
      const lost = makeResult({ resultId: "lost", moduleIds: [PROFITABILITY], figureId: "job_profitability" });
      const text = await figureResultsHistoryText(JSON.stringify([result, lost]), allowsOnly(CSV), "en");

      expect(text).toContain(readingText(result.reading, "en"));
      expect(text).toContain(`Revenue: ${formatFigureValue(1234500, "money", "EUR", "en")}`);
      expect(text).not.toContain("Margin:");
      expect(text).not.toContain(formatFigureValue(200000, "money", "EUR", "en"));
      // The lost result is gone entirely: one reading only.
      expect(text.match(/Figure result:/g)).toHaveLength(1);

      await expect(figureResultsHistoryText(undefined, allowsOnly(CSV), "en")).resolves.toBe("");
    });
  });

  describe("collectFigureResults", () => {
    it("collectFigureResults dedupes identical inputs, keeps order, skips records with error", () => {
      const a = makeResult({ resultId: "a" });
      const b = makeResult({ resultId: "b" });
      const c = makeResult({ resultId: "c" });
      const calls: ToolCallRecord[] = [
        { tool: "search_entities", input: { type: "accounts" }, durationMs: 1 },
        { tool: "get_figure", input: { figure: "customer_value", from: "2026-01-01" }, durationMs: 1, figure: a },
        { tool: "count_records", input: { type: "orders", operation: "count" }, durationMs: 1, figure: b },
        // Same input as the first get_figure, keys in another order.
        { tool: "get_figure", input: { from: "2026-01-01", figure: "customer_value" }, durationMs: 1, figure: a },
        { tool: "get_figure", input: { figure: "crew_performance" }, durationMs: 1, error: "not available", figure: c },
      ];
      expect(collectFigureResults(calls).map((r) => r.resultId)).toEqual(["a", "b"]);
    });
  });

  describe("withoutFigures", () => {
    it("withoutFigures removes figure from every record", () => {
      const calls: ToolCallRecord[] = [
        { tool: "get_figure", input: { figure: "x" }, durationMs: 2, figure: makeResult() },
        { tool: "search_entities", input: {}, durationMs: 1 },
      ];
      const stripped = withoutFigures(calls);
      expect(stripped).toEqual([
        { tool: "get_figure", input: { figure: "x" }, durationMs: 2 },
        { tool: "search_entities", input: {}, durationMs: 1 },
      ]);
      expect(stripped.some((call) => "figure" in call)).toBe(false);
      // The input list is not changed.
      expect(calls[0].figure).toBeDefined();
    });
  });

  describe("filterFigureResultsInDocument", () => {
    it("filterFigureResultsInDocument rewrites assistant-messages in data and included and leaves other types alone", async () => {
      const stored = JSON.stringify([makeResult(), makeResult({ resultId: "lost", moduleIds: [PROFITABILITY] })]);
      const document = {
        data: { type: "assistants", id: "a-1", attributes: { title: "T", figureResults: stored } },
        included: [
          { type: "assistant-messages", id: "m-1", attributes: { content: "x", figureResults: stored } },
          {
            type: "assistant-messages",
            id: "m-2",
            attributes: { content: "y", figureResults: JSON.stringify([makeResult({ moduleIds: [PROFITABILITY] })]) },
          },
          { type: "assistant-messages", id: "m-3", attributes: { content: "z" } },
        ],
      };
      await filterFigureResultsInDocument(document, allowsOnly(CSV));

      expect(document.data.attributes.figureResults).toBe(stored);
      const m1 = JSON.parse(document.included[0].attributes.figureResults as string);
      expect(m1.map((r: FigureResult) => r.resultId)).toEqual(["r-1"]);
      expect(m1[0].totals).toEqual({ revenue: 1234500 });
      expect("figureResults" in document.included[1].attributes).toBe(false);
      expect(document.included[2].attributes).toEqual({ content: "z" });

      const list = { data: [{ type: "assistant-messages", id: "m-4", attributes: { figureResults: stored } }] };
      await filterFigureResultsInDocument(list, allowsOnly(CSV));
      expect(JSON.parse(list.data[0].attributes.figureResults)).toHaveLength(1);
    });
  });
});

describe("figure.result.access — restricted warnings (C14)", () => {
  it("drops a warning whose restrictedTo the reader no longer holds, on read and in history", async () => {
    const warnings = [
      { key: "bi_figures.warnings.rate_missing", label: "rate missing", count: 1 },
      {
        key: "bi_figures.warnings.margin_rate_missing",
        label: "margin rate missing",
        count: 2,
        restrictedTo: PROFITABILITY,
      },
    ];
    const json = JSON.stringify([makeResult({ warnings })]);

    const lost = JSON.parse((await filterFigureResults(json, allowsOnly(CSV)))!);
    expect(lost[0].warnings.map((w: { key: string }) => w.key)).toEqual(["bi_figures.warnings.rate_missing"]);

    const held = JSON.parse((await filterFigureResults(json, allowsOnly(CSV, PROFITABILITY)))!);
    expect(held[0].warnings).toHaveLength(2);

    // only restricted warnings: the result is still rewritten without them
    const onlyRestricted = JSON.stringify([
      makeResult({ warnings: [warnings[1]], measures: [makeResult().measures[0]] }),
    ]);
    const rewritten = JSON.parse((await filterFigureResults(onlyRestricted, allowsOnly(CSV)))!);
    expect(rewritten[0].warnings).toEqual([]);

    const history = await figureResultsHistoryText(json, allowsOnly(CSV), "en");
    expect(history).not.toContain("margin rate missing");
  });
});

import { describe, expect, it, vi } from "vitest";
import { ClsService } from "nestjs-cls";
import { UNRESTRICTED_FIELD_ACCESS } from "../../../../common/interfaces/field-access.interface";
import type { FieldAccessResolver } from "../../../../common/interfaces/field-access.interface";
import type { FigureResult } from "../../../../agents/figures/interfaces/figure.interface";
import { AssistantMessageService } from "../assistant-message.service";

const PROFITABILITY = "mod-profitability";
const CSV = "mod-csv";

function result(overrides: Partial<FigureResult> = {}): FigureResult {
  return {
    resultId: "r-1",
    kind: "figure",
    figureId: "customer_value",
    moduleIds: [CSV],
    reading: {
      figure: { key: "bi_figures.figures.customer_value", label: "Customer value" },
      measures: [],
      filters: [],
      splits: [],
      period: { from: "2026-01-01", to: "2026-12-21" },
      wholePeriodTotal: false,
    },
    measures: [
      { key: "k.revenue", label: "Revenue", name: "revenue", format: "money" },
      { key: "k.margin", label: "Margin", name: "margin_amount", format: "money", restrictedTo: PROFITABILITY },
    ],
    totals: { revenue: 100, margin_amount: 20 },
    figureValues: {},
    groups: [],
    other: null,
    groupCount: 0,
    rows: [],
    rowCount: 0,
    warnings: [],
    notes: [],
    currency: "EUR",
    pageLink: null,
    asOf: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

const STORED = JSON.stringify([result(), result({ resultId: "r-2", moduleIds: [PROFITABILITY] })]);

function buildSut(resolver: FieldAccessResolver) {
  const repository = {
    findById: vi.fn(async ({ id }: { id: string }) => ({ id, figureResults: STORED })),
    findByRelated: vi.fn(async () => [
      { id: "m-1", figureResults: STORED },
      { id: "m-2", figureResults: STORED },
    ]),
  } as any;
  const jsonApi = {
    fieldAccessResolver: resolver,
    buildSingle: vi.fn(async (_model: unknown, record: any) => ({
      data: { type: "assistant-messages", id: record.id, attributes: { figureResults: record.figureResults } },
    })),
    buildList: vi.fn(async (_model: unknown, records: any[]) => ({
      data: records.map((record) => ({
        type: "assistant-messages",
        id: record.id,
        attributes: { figureResults: record.figureResults },
      })),
    })),
  } as any;
  const cls = { get: vi.fn(), has: vi.fn(() => false) } as unknown as ClsService;
  return new AssistantMessageService(jsonApi, repository, cls, { get: () => undefined } as any);
}

const csvOnly: FieldAccessResolver = { allows: async ({ moduleId }) => moduleId === CSV };

describe("AssistantMessageService figure results on read", () => {
  it("findById rewrites the figureResults attribute in the document", async () => {
    const document = await buildSut(csvOnly).findById({ id: "m-1" });
    const stored = JSON.parse(document.data.attributes!.figureResults);
    expect(stored.map((r: FigureResult) => r.resultId)).toEqual(["r-1"]);
    expect(stored[0].totals).toEqual({ revenue: 100 });
  });

  it("findByRelated rewrites every message", async () => {
    const document = await buildSut(csvOnly).findByRelated({
      relationship: "assistant",
      id: "a-1",
      query: {},
    });
    expect(document.data).toHaveLength(2);
    for (const message of document.data) {
      const stored = JSON.parse(message.attributes!.figureResults);
      expect(stored.map((r: FigureResult) => r.resultId)).toEqual(["r-1"]);
      expect(stored[0].measures.map((m: { name: string }) => m.name)).toEqual(["revenue"]);
    }
  });

  it("UNRESTRICTED_FIELD_ACCESS → nothing dropped", async () => {
    const document = await buildSut(UNRESTRICTED_FIELD_ACCESS).findById({ id: "m-1" });
    expect(JSON.parse(document.data.attributes!.figureResults)).toEqual(JSON.parse(STORED));
  });
});

describe("AssistantMessageService cited records on read", () => {
  const cited = () => ({
    data: {
      type: "assistant-messages",
      id: "m-1",
      attributes: {},
      relationships: { references: { data: [{ type: "tasks", id: "t-lost" }] } },
    },
    included: [{ type: "tasks", id: "t-lost", attributes: { name: "Secret" } }],
  });

  it.each(["findById", "findByRelated"] as const)("%s leaves out a record the reader lost", async (method) => {
    const repository = { findById: vi.fn(async () => ({})), findByRelated: vi.fn(async () => [{}]) } as any;
    const jsonApi = {
      fieldAccessResolver: UNRESTRICTED_FIELD_ACCESS,
      buildSingle: vi.fn(async () => cited()),
      buildList: vi.fn(async () => ({ ...cited(), data: [cited().data] })),
    } as any;
    const entityServices = { get: () => ({ findReadableIds: async () => [] }) } as any;
    const service = new AssistantMessageService(jsonApi, repository, { get: vi.fn() } as any, entityServices);
    const document = await service[method]({ id: "m-1", relationship: "assistant", query: {} } as any);
    expect(JSON.stringify(document)).not.toMatch(/Secret|t-lost/);
  });
});

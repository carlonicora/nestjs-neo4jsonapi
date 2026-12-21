import { describe, expect, it, vi } from "vitest";
import { CountRecordsTool } from "../count-records.tool";
import { ToolCallRecord, ToolFactory } from "../tool.factory";
import { FigureRegistry } from "../../../figures/services/figure.registry";
import type { FigureDefinition } from "../../../figures/interfaces/figure.interface";
import type { AggregateRow } from "../../../../core/neo4j/abstracts/abstract.repository";

const M_WORK = "mod-work";
const M_USERS = "mod-users";
const M_ACCOUNTS = "mod-accounts";

const projectScope = {
  path: [
    {
      key: "project",
      dtoKey: "project",
      cypherLabel: "FOR_PROJECT",
      cypherDirection: "out" as const,
      targetLabel: "Project",
      targetType: "projects",
    },
  ],
  rootType: "projects",
  rootLabel: "Project",
};

const rel = (name: string, targetType: string, cypherLabel: string) => ({
  name,
  dtoKey: name,
  sourceType: "work-orders",
  targetType,
  cardinality: "one" as const,
  description: "",
  cypherDirection: "out" as const,
  cypherLabel,
  isReverse: false,
});

const entities: Record<string, any> = {
  "work-orders": {
    type: "work-orders",
    moduleId: M_WORK,
    description: "",
    nodeName: "workOrder",
    labelName: "WorkOrder",
    personal: false,
    generatedFields: [],
    fields: [
      { name: "name", type: "string", description: "", filterable: true, sortable: true },
      { name: "status", type: "string", description: "", filterable: true, sortable: true },
      { name: "total", type: "number", description: "", filterable: true, sortable: true, kind: { type: "money" } },
      { name: "currency", type: "string", description: "", filterable: true, sortable: true },
      { name: "closedOn", type: "date", description: "", filterable: true, sortable: true },
    ],
    relationships: [
      rel("closedBy", "users", "CLOSED_BY"),
      rel("account", "accounts", "FOR_ACCOUNT"),
      rel("project", "projects", "FOR_PROJECT"),
    ],
    scope: projectScope,
  },
  invoices: {
    type: "invoices",
    moduleId: M_WORK,
    description: "",
    nodeName: "invoice",
    labelName: "Invoice",
    personal: false,
    generatedFields: [],
    fields: [
      { name: "amount", type: "number", description: "", filterable: true, sortable: true, kind: { type: "money" } },
    ],
    relationships: [],
  },
  receipts: {
    type: "receipts",
    moduleId: M_WORK,
    description: "",
    nodeName: "receipt",
    labelName: "Receipt",
    personal: false,
    generatedFields: [],
    fields: [
      {
        name: "yen",
        type: "number",
        description: "",
        filterable: true,
        sortable: true,
        kind: { type: "money", minorUnits: 0 },
      },
      {
        name: "fils",
        type: "number",
        description: "",
        filterable: true,
        sortable: true,
        kind: { type: "money", minorUnits: 3 },
      },
      { name: "currency", type: "string", description: "", filterable: true, sortable: true },
    ],
    relationships: [],
  },
  users: {
    type: "users",
    moduleId: M_USERS,
    description: "",
    nodeName: "user",
    labelName: "User",
    personal: false,
    generatedFields: [],
    fields: [{ name: "name", type: "string", description: "", filterable: true, sortable: true }],
    relationships: [],
  },
  projects: {
    type: "projects",
    moduleId: M_WORK,
    description: "",
    nodeName: "project",
    labelName: "Project",
    personal: false,
    generatedFields: [],
    fields: [{ name: "name", type: "string", description: "", filterable: true, sortable: true }],
    relationships: [],
    scope: { path: [], rootType: "projects", rootLabel: "Project" },
  },
  externals: {
    type: "externals",
    moduleId: M_WORK,
    description: "",
    nodeName: "external",
    labelName: "External",
    personal: false,
    generatedFields: [],
    fields: [],
    relationships: [],
  },
  "service-scoped": {
    type: "service-scoped",
    moduleId: M_WORK,
    description: "",
    nodeName: "svc",
    labelName: "Svc",
    personal: false,
    generatedFields: [],
    fields: [],
    relationships: [],
    scope: { path: [], rootType: "projects", rootLabel: "Project", viaService: true },
  },
  // Not readable with the test modules: the account relationship is not shown.
  accounts: { type: "accounts", moduleId: M_ACCOUNTS },
};

const catalog: any = {
  getEntityDetail: (type: string, modules: string[]) => {
    const entity = entities[type];
    return entity && modules.includes(entity.moduleId) ? entity : null;
  },
  getAccessibleTypes: (modules: string[]) =>
    Object.keys(entities).filter((t) => modules.includes(entities[t].moduleId)),
};

const coveringFigure = {
  id: "job_profitability",
  key: "bi_figures.figures.job_profitability",
  label: "Job profitability",
  description: "",
  moduleId: M_WORK,
  rowType: "work-orders",
  measures: [],
  filters: [],
  splits: [],
  boundTo: [],
  covers: ["work-orders"],
  defaultSort: "margin",
  rowFlagWarnings: [],
  monthMode: "rowDate",
} as unknown as FigureDefinition;

const buildSut = (rows: AggregateRow[] | ((params: any) => AggregateRow[]) = []) => {
  const aggregateRecords = vi.fn(async (params: any) => (typeof rows === "function" ? rows(params) : rows));
  const workOrders = { aggregateRecords, findRecordById: vi.fn(async () => null) };
  const users = {
    findRecordById: vi.fn(async ({ id }: { id: string }) => (id === "user-1" ? { id, name: "Mario" } : null)),
    findRecordsByIds: vi.fn(async ({ ids }: { ids: string[] }) =>
      ids.filter((id) => id === "user-1").map((id) => ({ id, record: { id, name: "Mario" } })),
    ),
  };
  const projects = {
    findRecordById: vi.fn(async ({ id }: { id: string }) => ({ id, name: id === "p1" ? "Villa Rossi" : "Other" })),
  };
  const services: Record<string, any> = {
    "work-orders": workOrders,
    invoices: { aggregateRecords, findRecordById: vi.fn() },
    receipts: { aggregateRecords, findRecordById: vi.fn() },
    users,
    projects: { ...projects, aggregateRecords },
    externals: { aggregateRecords, resolveByText: vi.fn() },
    "service-scoped": { aggregateRecords },
  };
  const registry: any = { get: (type: string) => services[type] };
  const factory = new ToolFactory(catalog, registry);
  const scopeGuard = { isInScope: vi.fn(async () => true) };
  const figures = new FigureRegistry([coveringFigure]);
  const tool = new CountRecordsTool(factory, catalog, registry, scopeGuard as any, figures);
  return { tool, aggregateRecords, scopeGuard, services };
};

const ctx = { companyId: "c1", userId: "u1", userModuleIds: [M_WORK, M_USERS] };
const row = (over: Partial<AggregateRow>): AggregateRow => ({
  key: null,
  label: null,
  hidden: false,
  currency: null,
  value: null,
  count: 0,
  ...over,
});

describe("CountRecordsTool", () => {
  it("refuses a type not in the user's catalog with 'not available'", async () => {
    const { tool, aggregateRecords } = buildSut();
    const out: any = await tool.invoke({ type: "accounts", operation: "count" }, ctx, []);
    expect(out.error).toMatch(/not available/);
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("refuses external-source and service-scoped types", async () => {
    const { tool, aggregateRecords } = buildSut();
    const external: any = await tool.invoke({ type: "externals", operation: "count" }, ctx, []);
    expect(external.error).toMatch(/not available/);
    const scoped: any = await tool.invoke({ type: "service-scoped", operation: "count" }, ctx, []);
    expect(scoped.error).toMatch(/not available/);
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("validates filters exactly as search_entities", async () => {
    const { tool, aggregateRecords } = buildSut([row({ value: 1, count: 1 })]);
    const unknown: any = await tool.invoke(
      { type: "work-orders", operation: "count", filters: [{ field: "secret", op: "eq", value: "x" }] },
      ctx,
      [],
    );
    expect(unknown.error).toContain('Field "secret" is not available on work-orders.');
    expect(unknown.error).toContain("Valid filter fields for work-orders");

    // Only fields the catalog shows (C20): createdAt is not one of them here.
    const notInCatalog: any = await tool.invoke({ type: "work-orders", operation: "max", field: "createdAt" }, ctx, []);
    expect(notInCatalog.error).toBeDefined();

    const badOp: any = await tool.invoke(
      { type: "work-orders", operation: "count", filters: [{ field: "total", op: "like", value: "1" }] },
      ctx,
      [],
    );
    expect(badOp.error).toBeDefined();

    const badDate: any = await tool.invoke(
      { type: "work-orders", operation: "count", filters: [{ field: "closedOn", op: "gte", value: "March" }] },
      ctx,
      [],
    );
    expect(badDate.error).toMatch(/Invalid filter value "March" for date field "closedOn"/);

    const malformed: any = await tool.invoke({ type: "work-orders", operation: "count", filters: [42] }, ctx, []);
    expect(malformed.error).toBeDefined();
    expect(aggregateRecords).not.toHaveBeenCalled();

    await tool.invoke({ type: "work-orders", operation: "count", filters: { status: "closed" } }, ctx, []);
    expect(aggregateRecords).toHaveBeenCalledWith(
      expect.objectContaining({ filters: [{ field: "status", op: "eq", value: "closed" }] }),
    );
  });

  it("sum/avg need number or money; min/max also date", async () => {
    const { tool, aggregateRecords } = buildSut([row({ value: Date.parse("2026-03-02"), count: 2 })]);
    const sumText: any = await tool.invoke({ type: "work-orders", operation: "sum", field: "status" }, ctx, []);
    expect(sumText.error).toMatch(/sum needs a number or money field.*\[total\]/);
    const avgDate: any = await tool.invoke({ type: "work-orders", operation: "avg", field: "closedOn" }, ctx, []);
    expect(avgDate.error).toMatch(/avg needs a number or money field/);
    const maxText: any = await tool.invoke({ type: "work-orders", operation: "max", field: "name" }, ctx, []);
    expect(maxText.error).toMatch(/max needs a number, money or date field/);
    expect(aggregateRecords).not.toHaveBeenCalled();

    const recorder: any[] = [];
    const minDate: any = await tool.invoke({ type: "work-orders", operation: "min", field: "closedOn" }, ctx, recorder);
    expect(minDate.totals.value.display).toBe(
      new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(new Date("2026-03-02")),
    );
    expect(recorder[0].figure.measures.find((m: any) => m.name === "value").format).toBe("date");
  });

  it("more than one link answers 'at most one linked record, as a filter or a split'", async () => {
    const { tool, aggregateRecords } = buildSut();
    const two: any = await tool.invoke(
      {
        type: "work-orders",
        operation: "count",
        link: [
          { relationship: "closedBy", id: "user-1" },
          { relationship: "project", id: "p1" },
        ],
      },
      ctx,
      [],
    );
    expect(two.error).toBe("at most one linked record, as a filter or a split");
    const filterAndSplit: any = await tool.invoke(
      { type: "work-orders", operation: "count", link: { relationship: "closedBy", id: "user-1" }, groupBy: "project" },
      ctx,
      [],
    );
    expect(filterAndSplit.error).toBe("at most one linked record, as a filter or a split");
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("linked record not found answers 'not found'", async () => {
    const { tool, aggregateRecords } = buildSut();
    const out: any = await tool.invoke(
      { type: "work-orders", operation: "count", link: { relationship: "closedBy", id: "user-9" } },
      ctx,
      [],
    );
    expect(out.error).toMatch(/not found/);
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("passes a link filter to the aggregate with the related label", async () => {
    const { tool, aggregateRecords } = buildSut([row({ value: 4, count: 4 })]);
    const out: any = await tool.invoke(
      { type: "work-orders", operation: "count", link: { relationship: "closedBy", id: "user-1" } },
      ctx,
      [],
    );
    expect(aggregateRecords).toHaveBeenCalledWith(
      expect.objectContaining({
        link: { cypherLabel: "CLOSED_BY", cypherDirection: "out", relatedLabel: "User", relatedId: "user-1" },
      }),
    );
    expect(out.totals.count.display).toBe("4");
    expect(out.reading).toContain("closedBy Mario");
  });

  it("applies the scope search_entities applies", async () => {
    const { tool, aggregateRecords } = buildSut([row({ value: 2, count: 2 })]);
    const scoped = { ...ctx, scopeId: "p1", scopeType: "projects" };
    const out: any = await tool.invoke({ type: "work-orders", operation: "count" }, scoped, []);
    const params = aggregateRecords.mock.calls[0][0];
    expect(params.extraWhere.clause).toMatch(/^EXISTS \{ MATCH .*workOrder.*FOR_PROJECT.*Project.*\$countScopeRootId/);
    expect(params.extraWhere.params).toEqual({ countScopeRootId: "p1" });
    // The reading names the bound record with its type (C19).
    expect(out.reading).toContain("limited to project Villa Rossi");

    aggregateRecords.mockClear();
    await tool.invoke({ type: "work-orders", operation: "count" }, ctx, []);
    expect(aggregateRecords.mock.calls[0][0].extraWhere).toBeUndefined();
  });

  it("bound thread: a link id outside the scope answers 'this assistant is limited to <name>'", async () => {
    const { tool, aggregateRecords, scopeGuard } = buildSut();
    scopeGuard.isInScope.mockResolvedValue(false);
    const scoped = { ...ctx, scopeId: "p1", scopeType: "projects" };
    const out: any = await tool.invoke(
      { type: "work-orders", operation: "count", link: { relationship: "project", id: "p2" } },
      scoped,
      [],
    );
    expect(out.error).toBe("this assistant is limited to Villa Rossi");
    expect(scopeGuard.isInScope).toHaveBeenCalledWith({ type: "projects", id: "p2", ctx: scoped });
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("money sum on a type a figure covers adds the plain_total warning", async () => {
    const { tool } = buildSut([row({ value: 123456, count: 3, currency: "EUR" })]);
    const recorder: ToolCallRecord[] = [];
    const out: any = await tool.invoke({ type: "work-orders", operation: "sum", field: "total" }, ctx, recorder);
    expect(recorder[0].figure!.warnings.map((w) => w.key)).toEqual(["bi_figures.notes.plain_total"]);
    expect(out.warnings[0]).toMatch(/plain total, not the Business Intelligence figure/);
    expect(out.totals.value.display).toBe(
      new Intl.NumberFormat("en", { style: "currency", currency: "EUR" }).format(1234.56),
    );

    const countRecorder: ToolCallRecord[] = [];
    await tool.invoke({ type: "work-orders", operation: "count" }, ctx, countRecorder);
    expect(countRecorder[0].figure!.warnings).toEqual([]);
  });

  it("stores the bound record's type label in the reading (C19)", async () => {
    const { tool } = buildSut([row({ value: 2, count: 2 })]);
    const recorder: ToolCallRecord[] = [];
    await tool.invoke(
      { type: "work-orders", operation: "count" },
      { ...ctx, scopeId: "p1", scopeType: "projects" },
      recorder,
    );
    expect(recorder[0].figure!.reading.bound).toEqual({
      type: "projects",
      id: "p1",
      name: "Villa Rossi",
      typeLabel: { key: "bi_figures.bound_types.projects", label: "project" },
    });
  });

  it("a money sum on a type a figure covers is flagged whatever figures the asker is offered (C20)", async () => {
    const { tool } = buildSut([row({ value: 123456, count: 3, currency: "EUR" })]);
    // Without the figure's module the sum is still a plain total, not the figure.
    const denied: ToolCallRecord[] = [];
    await tool.invoke(
      { type: "work-orders", operation: "sum", field: "total" },
      { ...ctx, figureModuleIds: [M_USERS] },
      denied,
    );
    expect(denied[0].figure!.warnings.map((w) => w.key)).toEqual(["bi_figures.notes.plain_total"]);

    const allowed: ToolCallRecord[] = [];
    await tool.invoke(
      { type: "work-orders", operation: "sum", field: "total" },
      { ...ctx, figureModuleIds: [M_WORK, M_USERS] },
      allowed,
    );
    expect(allowed[0].figure!.warnings.map((w) => w.key)).toEqual(["bi_figures.notes.plain_total"]);
  });

  it("passes currencyField 'currency' only when the descriptor has a currency field", async () => {
    const { tool, aggregateRecords } = buildSut([row({ value: 500, count: 1 })]);
    await tool.invoke({ type: "work-orders", operation: "sum", field: "total" }, ctx, []);
    expect(aggregateRecords.mock.calls[0][0].currencyField).toBe("currency");
    aggregateRecords.mockClear();
    const out: any = await tool.invoke({ type: "invoices", operation: "sum", field: "amount" }, ctx, []);
    expect(aggregateRecords.mock.calls[0][0]).not.toHaveProperty("currencyField");
    // No currency code: the amount shows as a plain number in major units.
    expect(out.totals.value).toEqual({ value: 5, display: "5" });
  });

  it("totals money per currency when the records differ", async () => {
    const { tool } = buildSut([
      row({ currency: "EUR", value: 1000, count: 2 }),
      row({ currency: "USD", value: 500, count: 1 }),
    ]);
    const recorder: ToolCallRecord[] = [];
    const out: any = await tool.invoke({ type: "work-orders", operation: "sum", field: "total" }, ctx, recorder);
    const figure = recorder[0].figure!;
    expect(figure.currencies).toEqual({ EUR: { value: 1000, count: 2 }, USD: { value: 500, count: 1 } });
    expect(figure.totals).toEqual({ value: null, count: 3 });
    expect(out.totals.value.display).toContain(
      new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(5),
    );
  });

  it("relationship not on the type or not shown by the catalog answers a validation error naming the allowed ones", async () => {
    const { tool, aggregateRecords } = buildSut();
    const hidden: any = await tool.invoke(
      { type: "work-orders", operation: "count", link: { relationship: "account", id: "a1" } },
      ctx,
      [],
    );
    expect(hidden.error).toBe(
      'Relationship "account" is not available on work-orders. Relationships you can use: [closedBy, project].',
    );
    const unknown: any = await tool.invoke({ type: "work-orders", operation: "count", groupBy: "nothing" }, ctx, []);
    expect(unknown.error).toContain("Relationships: [closedBy, project]");
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("field not in the user's catalog answers 'not available'", async () => {
    const { tool, aggregateRecords } = buildSut();
    const out: any = await tool.invoke({ type: "work-orders", operation: "sum", field: "margin" }, ctx, []);
    expect(out.error).toBe('Field "margin" is not available on work-orders.');
    expect(aggregateRecords).not.toHaveBeenCalled();
  });

  it("no records: zero and the no_records note", async () => {
    const { tool } = buildSut([row({ value: 0, count: 0 })]);
    const recorder: ToolCallRecord[] = [];
    const out: any = await tool.invoke({ type: "work-orders", operation: "count" }, ctx, recorder);
    expect(out.totals.count).toEqual({ value: 0, display: "0" });
    expect(out.notes).toEqual(["no records match"]);
    expect(recorder[0].figure!.notes.map((n) => n.key)).toEqual(["bi_figures.notes.no_records"]);
  });

  it("link split shows None and Not shown groups and links real records", async () => {
    const { tool, aggregateRecords } = buildSut((params) =>
      params.groupBy
        ? [
            row({ key: "user-1", label: "Mario", value: 4, count: 4 }),
            row({ key: null, value: 2, count: 2 }),
            row({ key: null, hidden: true, value: 1, count: 1 }),
          ]
        : [row({ value: 7, count: 7 })],
    );
    const recorder: ToolCallRecord[] = [];
    const out: any = await tool.invoke({ type: "work-orders", operation: "count", groupBy: "closedBy" }, ctx, recorder);
    expect(aggregateRecords.mock.calls[1][0]).toMatchObject({
      groupBy: { link: true },
      link: { cypherLabel: "CLOSED_BY", relatedLabel: "User" },
    });
    expect(out.groups.map((g: any) => [g.label, g.values.count.value])).toEqual([
      ["Mario", 4],
      ["None", 2],
      ["Not shown", 1],
    ]);
    expect(recorder[0].figure!.groups[0]).toMatchObject({ recordType: "users", recordId: "user-1" });
    expect(recorder[0].figure!.moduleIds).toEqual([M_WORK, M_USERS]);
  });

  it("stores a count FigureResult (kind 'count', no rows, no pageLink, top 50 + Other)", async () => {
    const groupRows = Array.from({ length: 60 }, (_, i) =>
      row({ key: `s${i}`, label: `s${i}`, currency: "EUR", value: 1000 - i, count: 1 }),
    );
    const { tool } = buildSut((params) =>
      params.groupBy
        ? groupRows
        : [row({ currency: "EUR", value: groupRows.reduce((s, r) => s + r.value!, 0), count: 60 })],
    );
    const recorder: ToolCallRecord[] = [];
    const out: any = await tool.invoke(
      { type: "work-orders", operation: "sum", field: "total", groupBy: "status" },
      { ...ctx, locale: "it" } as any,
      recorder,
    );
    const figure = recorder[0].figure!;
    expect(recorder[0].tool).toBe("count_records");
    expect(figure.kind).toBe("count");
    expect(figure.figureId).toBe("count_records");
    expect(figure.rows).toEqual([]);
    expect(figure.rowCount).toBe(0);
    expect(figure.pageLink).toBeNull();
    expect(figure.groups).toHaveLength(50);
    expect(figure.groupCount).toBe(60);
    expect(figure.groups[0].dims).toEqual({ status: "s0" });
    const restSum = groupRows.slice(50).reduce((s, r) => s + r.value!, 0);
    expect(figure.other!.values).toEqual({ count: 10, value: restSum });
    expect(out.groups).toHaveLength(50);
    expect(out.other.values.count.value).toBe(10);
    expect(out).not.toHaveProperty("rows");
  });

  it("a refused call stores no figure", async () => {
    const { tool } = buildSut();
    const recorder: ToolCallRecord[] = [];
    await tool.invoke({ type: "work-orders", operation: "sum", field: "status" }, ctx, recorder);
    expect(recorder[0].error).toBeDefined();
    expect(recorder[0].figure).toBeUndefined();
  });
});

describe("CountRecordsTool — round 1 review fixes", () => {
  it("money with minorUnits 0 and 3 shows the right amount (stored as cents of the 2-decimal display)", async () => {
    const yen = buildSut([row({ currency: "JPY", value: 1500, count: 1 })]);
    const yenRecorder: ToolCallRecord[] = [];
    const yenOut: any = await yen.tool.invoke({ type: "receipts", operation: "sum", field: "yen" }, ctx, yenRecorder);
    expect(yenOut.totals.value.display).toBe(
      new Intl.NumberFormat("en", { style: "currency", currency: "JPY" }).format(1500),
    );
    expect(yenRecorder[0].figure!.totals!.value).toBe(150000);

    const kwd = buildSut([row({ currency: "KWD", value: 1234, count: 1 })]);
    const kwdOut: any = await kwd.tool.invoke({ type: "receipts", operation: "sum", field: "fils" }, ctx, []);
    expect(kwdOut.totals.value.display).toBe(
      new Intl.NumberFormat("en", { style: "currency", currency: "KWD" }).format(1.234),
    );
  });

  it("link split: a group key the target type's service does not return folds into Not shown (company scope)", async () => {
    const { tool, services } = buildSut((params) =>
      params.groupBy
        ? [
            row({ key: "user-1", label: "Mario", value: 4, count: 4 }),
            row({ key: "user-other-company", label: "Leaked Name", value: 3, count: 3 }),
            row({ key: null, hidden: true, value: 1, count: 1 }),
          ]
        : [row({ value: 8, count: 8 })],
    );
    const recorder: ToolCallRecord[] = [];
    const out: any = await tool.invoke({ type: "work-orders", operation: "count", groupBy: "closedBy" }, ctx, recorder);
    expect(services.users.findRecordsByIds).toHaveBeenCalledWith({ ids: ["user-1", "user-other-company"] });
    expect(out.groups.map((g: any) => [g.label, g.values.count.value])).toEqual([
      ["Mario", 4],
      ["Not shown", 4],
    ]);
    expect(JSON.stringify(recorder[0].figure)).not.toContain("Leaked Name");
    expect(JSON.stringify(recorder[0].figure)).not.toContain("user-other-company");
  });

  it("every stored label has a translation key with params for its runtime parts (C15, C29)", async () => {
    const { tool } = buildSut((params) =>
      params.groupBy
        ? [row({ key: "open", value: 5, count: 2, currency: "EUR" })]
        : [row({ value: 5, count: 2, currency: "EUR" })],
    );
    const recorder: ToolCallRecord[] = [];
    await tool.invoke(
      {
        type: "work-orders",
        operation: "sum",
        field: "total",
        filters: [{ field: "status", op: "eq", value: "open" }],
        groupBy: "status",
      },
      ctx,
      recorder,
    );
    const figure = recorder[0].figure!;
    expect(figure.reading.figure).toEqual({
      key: "bi_figures.figures.count_records",
      label: "Count of work-orders",
      params: { type: "work-orders" },
    });
    expect(figure.measures.map(({ key, label, params }) => ({ key, label, params }))).toEqual([
      { key: "bi_figures.count_records.sum", label: "Sum of total", params: { field: "total" } },
      { key: "bi_figures.count_records.count", label: "records", params: undefined },
    ]);
    expect(figure.reading.filters[0]).toMatchObject({
      key: "bi_figures.count_records.filter",
      label: "status eq",
      params: { field: "status", op: "eq" },
      value: "open",
    });
    expect(figure.reading.splits).toEqual([
      { key: "bi_figures.count_records.split", label: "status", params: { field: "status" } },
    ]);

    const withRecorder: ToolCallRecord[] = [];
    await tool.invoke({ type: "work-orders", operation: "count", field: "closedOn" }, ctx, withRecorder);
    expect(withRecorder[0].figure!.measures[0]).toMatchObject({
      key: "bi_figures.count_records.count_with",
      label: "records with closedOn",
      params: { field: "closedOn" },
    });

    const linkRecorder: ToolCallRecord[] = [];
    await tool.invoke(
      { type: "work-orders", operation: "count", link: { relationship: "closedBy", id: "user-1" } },
      ctx,
      linkRecorder,
    );
    expect(linkRecorder[0].figure!.reading.filters[0]).toEqual({
      key: "bi_figures.count_records.link",
      label: "closedBy",
      params: { relationship: "closedBy" },
      value: "Mario",
    });
  });
});

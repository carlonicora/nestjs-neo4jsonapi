import { vi, beforeEach, describe, it, expect } from "vitest";
import { SearchEntitiesTool } from "../search-entities.tool";
import { ToolFieldFormatterService } from "../../services/field-formatting";
import { GraphCatalogService } from "../../services/graph.catalog.service";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";

describe("SearchEntitiesTool", () => {
  const formatter = new ToolFieldFormatterService(new BlockNoteService());

  const catalog: any = {
    getEntityDetail: (type: string) =>
      type === "accounts"
        ? {
            type: "accounts",
            moduleId: "11111111-1111-1111-1111-111111111111",
            description: "A",
            fields: [
              { name: "name", type: "string", description: "Display name.", filterable: true, sortable: true },
              { name: "status", type: "string", description: "Status.", filterable: true, sortable: true },
            ],
            relationships: [],
            nodeName: "account",
            labelName: "Account",
            textSearchFields: ["name"],
            summary: (d: any) => d.name,
          }
        : null,
  };
  const registryGet = vi.fn();
  // The service is resolved before filter validation (its capabilities decide
  // the operators), so each test starts from an unused registry.
  beforeEach(() => registryGet.mockReset());
  const ctx = { companyId: "c", userId: "u", userModuleIds: ["11111111-1111-1111-1111-111111111111"] };
  const factory: any = {
    resolveEntity: (t: string) => catalog.getEntityDetail(t) ?? { error: "nope" },
    resolveService: (t: string) => registryGet(t),
    capture: async (_r: any, fn: any, rec: any[]) => {
      const v = await fn();
      rec.push({});
      return v;
    },
  };

  // Second argument is the search service; this tool no longer calls it,
  // so a bare spy suffices.
  const unusedSearch: any = {};

  it("refuses an undescribed type with the type's compact schema", async () => {
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts" }, ctx, []);
    expect(out.error).toMatch(/describe_entity/);
    expect(typeof out.schema).toBe("string");
    expect(out.schema).toContain(
      "## accounts\nA\nFields:\n- name (string) [filter O1]: Display name.\n- status (string) [filter O1]: Status.",
    );
    expect(out.schema).toContain("- O1: eq, ne, in, like, isNull, isNotNull");
  });

  it("rejects filter on undescribed field with explicit error", async () => {
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke(
      { type: "accounts", filters: [{ field: "secret", op: "eq", value: "x" }] },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toMatch(/secret/);
  });

  it("an unknown filter field returns the filterable list", async () => {
    registryGet.mockReturnValue({ filterCapabilities: () => [{ field: "name", operators: ["eq", "like"] }] });
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke(
      { type: "accounts", filters: [{ field: "secret", op: "eq", value: "x" }] },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toContain(
      'Field "secret" is not available on accounts. Valid filter fields for accounts: name (eq, like).\nSortable fields: name, status.',
    );
    expect(out.error).not.toMatch(/status \(/);
    expect(out.error).toContain("use the traverse tool");
  });

  it("rejects sort on undescribed field", async () => {
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts", sort: [{ field: "ghost", direction: "asc" }] }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.error).toMatch(/ghost/);
  });

  it("rejects an unknown sort direction instead of sorting ascending", async () => {
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts", sort: [{ field: "name", direction: "descending" }] }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.error).toContain("asc | desc");
    expect(registryGet).not.toHaveBeenCalled();
  });

  it("rejects `like` on number field", async () => {
    const factoryNum: any = {
      ...factory,
      resolveEntity: () => ({
        ...catalog.getEntityDetail("accounts"),
        fields: [{ name: "amount", type: "number", filterable: true, sortable: true }],
      }),
    };
    const tool = new SearchEntitiesTool(factoryNum, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke(
      { type: "accounts", filters: [{ field: "amount", op: "like", value: "x" }] },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toMatch(/like.*not valid/i);
  });

  it("returns a malformed date filter value as a tool error and never reads", async () => {
    const svc = { findRecords: vi.fn(async () => []) };
    registryGet.mockReturnValue(svc);
    const factoryDate: any = {
      ...factory,
      resolveEntity: () => ({
        ...catalog.getEntityDetail("accounts"),
        fields: [{ name: "startsOn", type: "date", filterable: true, sortable: true }],
      }),
    };
    const tool = new SearchEntitiesTool(factoryDate, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke(
      { type: "accounts", filters: [{ field: "startsOn", op: "gte", value: "next week" }] },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toBe(
      'Invalid filter value "next week" for date field "startsOn". Expected a date as YYYY-MM-DD, for example "2024-01-15" (anything after the 10th character is ignored).',
    );
    expect(svc.findRecords).not.toHaveBeenCalled();

    const ok: any = await tool.invoke(
      { type: "accounts", filters: [{ field: "startsOn", op: "gte", value: "2024-01-15" }] },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(ok.error).toBeUndefined();
    expect(svc.findRecords).toHaveBeenCalledTimes(1);
  });

  it("clamps limit to [1, 50]", async () => {
    const svc = { findRecords: vi.fn(async () => []) };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    await tool.invoke({ type: "accounts", limit: 5000 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    // Clamped to 50, then probes one extra record to detect truncation.
    expect(svc.findRecords).toHaveBeenCalledWith(expect.objectContaining({ limit: 51 }));
  });

  it("never calls readDetailFields", async () => {
    const svc = {
      findRecords: vi.fn(async () => [{ id: "a1", name: "Acme", status: "open" }]),
      readDetailFields: vi.fn(async () => ({ body: "x" })),
    };
    registryGet.mockReturnValue(svc);
    const detailFactory: any = {
      ...factory,
      resolveEntity: (t: string) =>
        t === "accounts"
          ? {
              ...catalog.getEntityDetail("accounts"),
              detailFields: [{ name: "body", type: "string", description: "b", filterable: false, sortable: false }],
            }
          : { error: "nope" },
    };
    const tool = new SearchEntitiesTool(detailFactory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items).toHaveLength(1);
    expect(svc.readDetailFields).not.toHaveBeenCalled();
  });

  it("fetches limit+1, slices to limit, and flags hasMore + note when more records exist", async () => {
    const svc = {
      findRecords: vi.fn(async () => [
        { id: "a1", name: "one", status: "active" },
        { id: "a2", name: "two", status: "active" },
        { id: "a3", name: "three", status: "active" },
      ]),
    };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts", limit: 2 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(svc.findRecords).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
    expect(out.items).toHaveLength(2);
    expect(out).not.toHaveProperty("matchMode");
    expect(out.hasMore).toBe(true);
    expect(out.note).toBe(
      'Only the first 2 matches are shown. Call this tool again with a higher "limit" (max 50) to fetch the rest.',
    );
  });

  it("returns validation error for map form with unknown op", async () => {
    const svc = { findRecords: vi.fn(async () => []) };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke(
      { type: "accounts", filters: [{ field: "name", op: "contains", value: "acme" }] },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toContain('Operator "contains" is not valid');
    expect(out.error).toContain('use "like" for a substring');
    expect(svc.findRecords).not.toHaveBeenCalled();
  });

  it("runs a map form filter as eq instead of dropping it", async () => {
    const svc = { findRecords: vi.fn(async () => []) };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    await tool.invoke({ type: "accounts", filters: { name: "Acme" } }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(svc.findRecords).toHaveBeenCalledWith(
      expect.objectContaining({ filters: [{ field: "name", op: "eq", value: "Acme" }] }),
    );
  });

  it("tells the caller to narrow filters when limit is 50 and hasMore", async () => {
    const svc = {
      findRecords: vi.fn(async () =>
        Array.from({ length: 51 }, (_, i) => ({ id: `a${i}`, name: `n${i}`, status: "active" })),
      ),
    };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts", limit: 50 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items).toHaveLength(50);
    expect(out.hasMore).toBe(true);
    expect(out.note).toBe("Only the first 50 matches are shown. Narrow the filters; the limit cannot exceed 50.");
  });

  it("omits hasMore and note when the result fits within the limit", async () => {
    const svc = { findRecords: vi.fn(async () => [{ id: "a1", name: "one", status: "active" }]) };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts", limit: 2 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items).toHaveLength(1);
    expect("hasMore" in out).toBe(false);
    expect("note" in out).toBe(false);
  });

  it("returns per-item score=null and no matchMode for filter-only queries", async () => {
    const svc = { findRecords: vi.fn().mockResolvedValue([{ id: "a1", name: "foo", status: "active" }]) };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);

    expect(out).not.toHaveProperty("matchMode");
    expect(out.items[0].score).toBeNull();
  });

  it("Zod schema rejects a `text` property at the build() surface", () => {
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const built: any = tool.build(ctx, []);
    const parsed = built.schema.safeParse({ type: "accounts", text: "Faby" });
    expect(parsed.success).toBe(false);
  });

  it("tool description does not mention name search or matchMode cascade", () => {
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const built: any = tool.build(ctx, []);
    expect(built.description).not.toMatch(/name/i);
    expect(built.description).not.toMatch(/matchMode/);
    expect(built.description).toMatch(/resolve_entity/);
  });

  it("materialises items when the entity is a bridge", async () => {
    const moduleId = "44444444-4444-4444-4444-444444444444";
    const items = {
      type: "items",
      moduleId,
      description: "An item.",
      fields: [{ name: "name", type: "string", description: "n", filterable: true, sortable: true }],
      relationships: [],
      nodeName: "item",
      labelName: "Item",
    };
    const bomEntries: any = {
      type: "bom-entries",
      moduleId,
      description: "Junction record.",
      fields: [{ name: "position", type: "number", description: "row", filterable: true, sortable: true }],
      relationships: [
        {
          name: "item",
          sourceType: "bom-entries",
          targetType: "items",
          cardinality: "one",
          description: "x",
          cypherDirection: "out",
          cypherLabel: "FOR_ITEM",
          isReverse: false,
        },
      ],
      nodeName: "bomEntry",
      labelName: "BomEntry",
      bridge: { materialiseTo: ["item"] },
      summary: (d: any) => `row #${d.position ?? "?"}`,
    };

    const svc = {
      findRecords: vi.fn(async () => [
        { id: "be-1", position: 1 },
        { id: "be-2", position: 2 },
      ]),
    };
    const itemEdgeSvc = {
      findRelatedRecordsByEdge: vi.fn(async (params: any) =>
        params.relatedId === "be-1" ? [{ id: "it-1", name: "A" }] : [{ id: "it-2", name: "B" }],
      ),
    };

    const bridgeFactory: any = {
      resolveEntity: (t: string) => (t === "bom-entries" ? bomEntries : items),
      resolveService: (t: string) => (t === "bom-entries" ? svc : undefined),
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const bridgeCatalog: any = { getEntityDetail: (t: string) => (t === "items" ? items : null) };
    const bridgeRegistry: any = { get: (t: string) => (t === "items" ? itemEdgeSvc : undefined) };

    const tool = new SearchEntitiesTool(
      bridgeFactory,
      unusedSearch,
      bridgeCatalog,
      bridgeRegistry,
      {} as any,
      formatter,
    );
    const out: any = await tool.invoke({ type: "bom-entries" }, { ...ctx, userModuleIds: [moduleId] }, [
      { tool: "describe_entity", input: { type: "bom-entries" }, durationMs: 0 },
    ]);

    expect(out).not.toHaveProperty("matchMode");
    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toMatchObject({
      id: "be-1",
      type: "bom-entries",
      summary: "row #1",
      score: null,
      __materialised: ["item"],
    });
    expect(out.items[0].item).toMatchObject({ id: "it-1", type: "items" });
  });

  it("stages list projection: short fields inline, long field name withheld to availableOnRead", async () => {
    const longBio = "z".repeat(250);
    const notesCatalog: any = {
      getEntityDetail: (type: string) =>
        type === "articles"
          ? {
              type: "articles",
              moduleId: "55555555-5555-5555-5555-555555555555",
              description: "An article.",
              fields: [
                { name: "name", type: "string", filterable: true, sortable: true },
                { name: "bio", type: "string", filterable: true, sortable: true },
              ],
              relationships: [],
              nodeName: "article",
              labelName: "Article",
              summary: (d: any) => d.name,
            }
          : null,
    };
    const svc = { findRecords: vi.fn(async () => [{ id: "article1", name: "Short", bio: longBio }]) };
    const stagedFactory: any = {
      resolveEntity: (t: string) => notesCatalog.getEntityDetail(t) ?? { error: "nope" },
      resolveService: () => svc,
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const tool = new SearchEntitiesTool(stagedFactory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "articles" }, ctx, [
      { tool: "describe_entity", input: { type: "articles" }, durationMs: 0 },
    ]);
    expect(out.items[0].fields.name).toBe("Short");
    expect(out.items[0].fields.bio).toBeUndefined();
    expect(out.items[0].availableOnRead).toEqual(["bio"]);
  });
  it("search_entities envelope carries applied and no matchMode", async () => {
    const svc = { findRecords: vi.fn(async () => [{ id: "a1", name: "Acme", status: "open" }]) };
    registryGet.mockReturnValue(svc);
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke(
      { type: "accounts", filters: { name: "Acme", status: ["open", "won"] }, sort: "name desc", limit: 7 },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out).not.toHaveProperty("matchMode");
    expect(out.applied).toEqual({
      filters: [
        { field: "name", op: "eq", value: "Acme" },
        { field: "status", op: "in", value: ["open", "won"] },
      ],
      sort: [{ field: "name", direction: "desc" }],
      limit: 7,
    });
    expect(svc.findRecords).toHaveBeenCalledWith(
      expect.objectContaining({ filters: out.applied.filters, orderByFields: out.applied.sort, limit: 8 }),
    );
    expect(out.items).toHaveLength(1);
  });

  it("applied carries the clamped limit", async () => {
    registryGet.mockReturnValue({ findRecords: vi.fn(async () => []) });
    const tool = new SearchEntitiesTool(factory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts", limit: 5000 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.applied).toEqual({ filters: [], sort: [], limit: 50 });
  });

  describe("filter capabilities", () => {
    const judgements = {
      type: "judgements",
      moduleId: "m",
      description: "A judgement.",
      fields: [
        { name: "year", type: "string", filterable: true, sortable: true },
        { name: "name", type: "string", filterable: true, sortable: true },
      ],
      relationships: [],
      nodeName: "judgement",
      labelName: "Judgement",
    };
    const capabilitySvc = () => ({
      filterCapabilities: () => [{ field: "year", operators: ["eq", "gt", "gte", "lt", "lte"] }],
      findRecords: vi.fn(async () => []),
    });
    const capabilityFactory = (svc: unknown): any => ({
      resolveEntity: () => judgements,
      resolveService: () => svc,
      capture: factory.capture,
    });
    const described = [{ tool: "describe_entity", input: { type: "judgements" }, durationMs: 0 }];

    it("search_entities validates operators against the service capabilities when present", async () => {
      const svc = capabilitySvc();
      const tool = new SearchEntitiesTool(
        capabilityFactory(svc),
        unusedSearch,
        {} as any,
        {} as any,
        {} as any,
        formatter,
      );

      // `lte` is not in the string type table, but the source supports it: capabilities win.
      const accepted: any = await tool.invoke(
        { type: "judgements", filters: [{ field: "year", op: "lte", value: "2024" }] },
        ctx,
        described,
      );
      expect(accepted.error).toBeUndefined();
      expect(svc.findRecords).toHaveBeenCalledWith(
        expect.objectContaining({ filters: [{ field: "year", op: "lte", value: "2024" }] }),
      );

      // `in` is in the string type table, but the source does not support it.
      svc.findRecords.mockClear();
      const rejected: any = await tool.invoke(
        { type: "judgements", filters: [{ field: "year", op: "in", value: ["2023", "2024"] }] },
        ctx,
        described,
      );
      expect(rejected.error).toContain('Operator "in" is not valid for field "year"');
      expect(rejected.error).toContain("[eq, gt, gte, lt, lte]");
      expect(rejected.error).not.toContain("like");
      expect(svc.findRecords).not.toHaveBeenCalled();
    });

    it("rejects a filter on a field the capabilities do not list", async () => {
      const svc = capabilitySvc();
      const tool = new SearchEntitiesTool(
        capabilityFactory(svc),
        unusedSearch,
        {} as any,
        {} as any,
        {} as any,
        formatter,
      );
      const out: any = await tool.invoke(
        { type: "judgements", filters: [{ field: "name", op: "eq", value: "x" }] },
        ctx,
        described,
      );
      expect(out.error).toContain('Field "name" cannot be filtered on judgements');
      expect(out.error).toContain("Filterable fields on judgements: [year]");
      expect(svc.findRecords).not.toHaveBeenCalled();
    });
  });

  it("search_entities items carry generated for AI fields present in the output", async () => {
    registryGet.mockReturnValue({
      findRecords: vi.fn(async () => [
        { id: "a1", name: "Acme", status: "open" },
        { id: "a2", name: "Beta" },
      ]),
    });
    const generatedFactory: any = {
      ...factory,
      resolveEntity: () => ({ ...catalog.getEntityDetail("accounts"), generatedFields: ["status"] }),
    };
    const tool = new SearchEntitiesTool(generatedFactory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const out: any = await tool.invoke({ type: "accounts" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items[0].generated).toEqual(["status"]);
    expect(out.items[1]).not.toHaveProperty("generated");
  });

  it("refuses to sort by a restricted number to a user without its module", async () => {
    const [moduleId] = ctx.userModuleIds;
    const costModuleId = "99999999-9999-9999-9999-999999999999";
    const realCatalog = new GraphCatalogService({
      loadAll: () => [
        {
          model: { type: "entries", nodeName: "entry", labelName: "Entry" },
          description: "A logged entry.",
          moduleId,
          isCompanyScoped: true,
          fields: {
            name: { type: "string", description: "Display name." },
            rate: { type: "number", description: "Hourly rate.", restrictedTo: costModuleId },
          },
          relationships: {},
        },
      ],
    } as any);
    realCatalog.buildCatalog();
    const svc = { findRecords: vi.fn(async () => []) };
    registryGet.mockReturnValue(svc);
    const restrictedFactory: any = {
      ...factory,
      resolveEntity: (type: string, user: typeof ctx) => realCatalog.getEntityDetail(type, user.userModuleIds),
    };
    const tool = new SearchEntitiesTool(restrictedFactory, unusedSearch, {} as any, {} as any, {} as any, formatter);
    const search = (user: typeof ctx): Promise<any> =>
      tool.invoke({ type: "entries", sort: [{ field: "rate", direction: "desc" }] }, user, [
        { tool: "describe_entity", input: { type: "entries" }, durationMs: 0 },
      ]);

    expect((await search(ctx)).error).toBe(
      'Field "rate" is not available for sort on entries. Sortable fields on entries: [name].',
    );
    expect(svc.findRecords).not.toHaveBeenCalled();

    expect((await search({ ...ctx, userModuleIds: [moduleId, costModuleId] })).error).toBeUndefined();
    expect(svc.findRecords).toHaveBeenCalledTimes(1);
  });
});

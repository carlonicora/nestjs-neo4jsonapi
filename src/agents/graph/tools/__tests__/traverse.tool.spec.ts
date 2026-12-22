import { vi } from "vitest";
import { TraverseTool, traverseInputSchema } from "../traverse.tool";
import { withBatch } from "./batch-double";
import { ToolFieldFormatterService } from "../../services/field-formatting";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";
import { ToolFactory } from "../tool.factory";
import { ExternalSourceUnavailableError } from "../../../../common/interfaces/external.entity.source.interface";

/** The service of the record a traverse starts from: every id is readable. */
const readableSource = { findRecordById: vi.fn(async ({ id }: { id: string }) => ({ id })) };

describe("TraverseTool", () => {
  const formatter = new ToolFieldFormatterService(new BlockNoteService());

  const accounts: any = {
    type: "accounts",
    moduleId: "11111111-1111-1111-1111-111111111111",
    description: "A",
    fields: [{ name: "name", type: "string", description: "Display name.", filterable: true, sortable: true }],
    relationships: [
      {
        name: "orders",
        targetType: "orders",
        cardinality: "many",
        description: "x",
        cypherDirection: "out",
        cypherLabel: "PLACED",
        isReverse: false,
        sourceType: "accounts",
      },
    ],
    nodeName: "account",
    labelName: "Account",
    summary: (d: any) => d.name,
  };
  const orders: any = {
    type: "orders",
    moduleId: "22222222-2222-2222-2222-222222222222",
    description: "An order",
    fields: [
      { name: "total", type: "number", filterable: true, sortable: true },
      { name: "createdAt", type: "datetime", filterable: true, sortable: true },
    ],
    relationships: [],
    nodeName: "order",
    labelName: "Order",
    summary: (d: any) => `#${d.id}`,
  };
  const ctx = {
    companyId: "c",
    userId: "u",
    userModuleIds: ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"],
  };
  const targetSvc = {
    findRelatedRecordsByEdge: vi.fn(async () => [{ id: "o1", total: 100, createdAt: "2026-04-01" }]),
  };
  const factory: any = {
    resolveEntity: (t: string) => (t === "accounts" ? accounts : t === "orders" ? orders : { error: "nope" }),
    resolveService: (t: string) => (t === "orders" ? targetSvc : readableSource),
    capture: async (_r: any, fn: any, rec: any[]) => {
      const v = await fn();
      rec.push({});
      return v;
    },
  };

  it("refuses an undescribed source type with the type's compact schema", async () => {
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "orders" }, ctx, []);
    expect(out.error).toMatch(/describe_entity/);
    expect(typeof out.schema).toBe("string");
    expect(out.schema).toContain(
      "## accounts\nA\nFields:\n- name (string) [filter O1]: Display name.\nRelationships:\n- orders -> orders (many): x",
    );
    expect(out.schema).toContain("- O1: eq, ne, in, like, isNull, isNotNull");
  });

  it("lists nothing from a record the user cannot read, with the message of an id that does not exist", async () => {
    targetSvc.findRelatedRecordsByEdge.mockClear();
    readableSource.findRecordById.mockResolvedValueOnce(null as any);
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "hidden", relationship: "orders" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out).toEqual({ error: "No accounts with id hidden." });
    expect(targetSvc.findRelatedRecordsByEdge).not.toHaveBeenCalled();
  });

  it("traverses via catalog edge spec and applies target-field filter + sort", async () => {
    targetSvc.findRelatedRecordsByEdge.mockClear();
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke(
      {
        fromType: "accounts",
        fromId: "a1",
        relationship: "orders",
        filters: [{ field: "total", op: "gte", value: 50 }],
        sort: [{ field: "createdAt", direction: "desc" }],
        limit: 1,
      },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(targetSvc.findRelatedRecordsByEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        cypherLabel: "PLACED",
        cypherDirection: "in", // inverted from source-perspective "out"
        relatedLabel: "Account",
        relatedId: "a1",
        filters: [{ field: "total", op: "gte", value: 50 }],
        orderByFields: [{ field: "createdAt", direction: "desc" }],
        limit: 2, // probes one extra record beyond the requested limit of 1
      }),
    );
    expect(out.items[0]).toMatchObject({ id: "o1", type: "orders", summary: "#o1" });
  });

  it("returns a malformed datetime filter value as a tool error and never reads", async () => {
    targetSvc.findRelatedRecordsByEdge.mockClear();
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke(
      {
        fromType: "accounts",
        fromId: "a1",
        relationship: "orders",
        filters: [{ field: "createdAt", op: "in", value: ["2024-01-15T10:30:00Z", "next week"] }],
      },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    // The tools refuse "in" on a datetime field before the value is checked.
    expect(out.error).toContain('Operator "in" is not valid for field "createdAt"');
    expect(targetSvc.findRelatedRecordsByEdge).not.toHaveBeenCalled();

    const outGte: any = await tool.invoke(
      {
        fromType: "accounts",
        fromId: "a1",
        relationship: "orders",
        filters: [{ field: "createdAt", op: "gte", value: "next week" }],
      },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(outGte.error).toContain(
      'Invalid filter value "next week" for datetime field "createdAt". Expected an ISO 8601 datetime',
    );
    expect(targetSvc.findRelatedRecordsByEdge).not.toHaveBeenCalled();
  });

  it("fetches limit+1, slices to limit, and flags hasMore + note when more records exist", async () => {
    targetSvc.findRelatedRecordsByEdge.mockClear();
    targetSvc.findRelatedRecordsByEdge.mockResolvedValueOnce([
      { id: "o1", total: 100, createdAt: "2026-04-01" },
      { id: "o2", total: 200, createdAt: "2026-04-02" },
      { id: "o3", total: 300, createdAt: "2026-04-03" },
    ]);
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "orders", limit: 2 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(targetSvc.findRelatedRecordsByEdge).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
    expect(out.items).toHaveLength(2);
    expect(out.hasMore).toBe(true);
    expect(out.note).toBe(
      'Only the first 2 matches are shown. Call this tool again with a higher "limit" (max 50) to fetch the rest.',
    );
  });

  it("omits hasMore and note when the result fits within the limit", async () => {
    targetSvc.findRelatedRecordsByEdge.mockClear();
    targetSvc.findRelatedRecordsByEdge.mockResolvedValueOnce([{ id: "o1", total: 100, createdAt: "2026-04-01" }]);
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "orders", limit: 2 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items).toHaveLength(1);
    expect("hasMore" in out).toBe(false);
    expect("note" in out).toBe(false);
  });

  it("never calls readDetailFields", async () => {
    const detailFields = [{ name: "body", type: "string", description: "b", filterable: false, sortable: false }];
    const detailOrders = { ...orders, detailFields };
    const detailAccounts = { ...accounts, detailFields };
    const detailTargetSvc = {
      findRelatedRecordsByEdge: vi.fn(async () => [{ id: "o1", total: 100, createdAt: "2026-04-01" }]),
      readDetailFields: vi.fn(async () => ({ body: "x" })),
    };
    const detailSourceSvc = {
      findRecordById: vi.fn(async () => ({ id: "a1", name: "Acme" })),
      readDetailFields: vi.fn(async () => ({ body: "x" })),
    };
    const detailFactory: any = {
      ...factory,
      resolveEntity: (t: string) =>
        t === "accounts" ? detailAccounts : t === "orders" ? detailOrders : { error: "nope" },
      resolveService: (t: string) => (t === "orders" ? detailTargetSvc : detailSourceSvc),
    };
    const tool = new TraverseTool(detailFactory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "orders" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items).toHaveLength(1);
    expect(out.items[0].fields?.body).toBeUndefined();
    expect(detailTargetSvc.readDetailFields).not.toHaveBeenCalled();
    expect(detailSourceSvc.readDetailFields).not.toHaveBeenCalled();
  });

  it("rejects unknown relationship", async () => {
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "ghost" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.error).toMatch(/ghost/);
  });

  it("rejects an unknown sort direction instead of sorting ascending", async () => {
    targetSvc.findRelatedRecordsByEdge.mockClear();
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke(
      { fromType: "accounts", fromId: "a1", relationship: "orders", sort: "createdAt descending" },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toContain("asc | desc");
    expect(targetSvc.findRelatedRecordsByEdge).not.toHaveBeenCalled();
  });

  it("rejects an unknown input key", () => {
    const parsed = traverseInputSchema.safeParse({
      fromType: "accounts",
      fromId: "a1",
      relationship: "orders",
      filter: [{ field: "total", op: "gte", value: 50 }],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects filter on target field not described on target", async () => {
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke(
      {
        fromType: "accounts",
        fromId: "a1",
        relationship: "orders",
        filters: [{ field: "ghost", op: "eq", value: "x" }],
      },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toMatch(/ghost/);
  });

  it("an unknown filter field returns the filterable list", async () => {
    const tool = new TraverseTool(factory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke(
      {
        fromType: "accounts",
        fromId: "a1",
        relationship: "orders",
        filters: [{ field: "ghost", op: "eq", value: "x" }],
      },
      ctx,
      [{ tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 }],
    );
    expect(out.error).toBe(
      'Field "ghost" is not available on orders. Valid filter fields for orders: total (eq, ne, in, gt, gte, lt, lte, isNull, isNotNull), createdAt (eq, ne, gt, gte, lt, lte, isNull, isNotNull).\nSortable fields: total, createdAt.',
    );
  });

  it("walks a reverse catalog relationship via the edge spec (no inverseKey required)", async () => {
    const accountsWithReverse: any = {
      type: "accounts",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A",
      fields: [],
      relationships: [
        {
          name: "orders", // reverse name as it appears on the account catalog
          sourceType: "accounts",
          targetType: "orders",
          cardinality: "many",
          description: "Orders placed by this account",
          cypherDirection: "in", // account sees FOR edge as incoming
          cypherLabel: "FOR",
          isReverse: true,
          inverseKey: "account",
        },
      ],
      nodeName: "account",
      labelName: "Account",
      summary: (d: any) => d.name,
    };
    const reverseTargetSvc = {
      findRelatedRecordsByEdge: vi.fn(async () => [{ id: "o1", total: 100, createdAt: "2026-04-01" }]),
    };
    const reverseFactory: any = {
      resolveEntity: (t: string) => (t === "accounts" ? accountsWithReverse : orders),
      resolveService: (t: string) => (t === "orders" ? reverseTargetSvc : readableSource),
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const tool = new TraverseTool(reverseFactory, {} as any, {} as any, {} as any, formatter, {} as any);
    await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "orders", limit: 1 }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(reverseTargetSvc.findRelatedRecordsByEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        cypherLabel: "FOR",
        cypherDirection: "out", // inverted from source-perspective "in"
        relatedLabel: "Account",
        relatedId: "a1",
      }),
    );
  });

  it("materialises each item when the traversal target is a bridge", async () => {
    const moduleId = "33333333-3333-3333-3333-333333333333";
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
    const boms: any = {
      type: "boms",
      moduleId,
      description: "BoM.",
      fields: [],
      relationships: [
        {
          name: "bomEntries",
          sourceType: "boms",
          targetType: "bom-entries",
          cardinality: "many",
          description: "x",
          cypherDirection: "out",
          cypherLabel: "HAS_BOM_ENTRY",
          isReverse: false,
        },
      ],
      nodeName: "bom",
      labelName: "BoM",
    };

    const targetSvcEntries = {
      findRelatedRecordsByEdge: vi.fn(async () => [
        { id: "be-1", position: 1 },
        { id: "be-2", position: 2 },
      ]),
    };
    const itemEdgeSvc = {
      findRelatedRecordsByEdge: vi.fn(async (params: any) =>
        params.relatedId === "be-1" ? [{ id: "it-1", name: "A" }] : [{ id: "it-2", name: "B" }],
      ),
    };
    const f: any = {
      resolveEntity: (t: string) =>
        t === "boms" ? boms : t === "bom-entries" ? bomEntries : t === "items" ? items : { error: "nope" },
      resolveService: (t: string) => (t === "bom-entries" ? targetSvcEntries : readableSource),
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const bridgeCatalog: any = { getEntityDetail: (t: string) => (t === "items" ? items : null) };
    const bridgeRegistry: any = { get: (t: string) => (t === "items" ? itemEdgeSvc : undefined) };

    const tool = new TraverseTool(f, bridgeCatalog, bridgeRegistry, {} as any, formatter, {} as any);
    const out: any = await tool.invoke(
      { fromType: "boms", fromId: "bom-1", relationship: "bomEntries", limit: 10 },
      { ...ctx, userModuleIds: [moduleId] },
      [{ tool: "describe_entity", input: { type: "boms" }, durationMs: 0 }],
    );

    expect(out.items).toHaveLength(2);
    expect(out.items[0]).toMatchObject({
      id: "be-1",
      type: "bom-entries",
      summary: "row #1",
      __materialised: ["item"],
    });
    expect(out.items[0].item).toMatchObject({ id: "it-1", type: "items" });
    expect(out.items[1].item).toMatchObject({ id: "it-2", type: "items" });
    expect("hasMore" in out).toBe(false);
    expect("note" in out).toBe(false);

    // Bridge return site also reports truncation when more records exist.
    targetSvcEntries.findRelatedRecordsByEdge.mockResolvedValueOnce([
      { id: "be-1", position: 1 },
      { id: "be-2", position: 2 },
    ]);
    const truncated: any = await tool.invoke(
      { fromType: "boms", fromId: "bom-1", relationship: "bomEntries", limit: 1 },
      { ...ctx, userModuleIds: [moduleId] },
      [{ tool: "describe_entity", input: { type: "boms" }, durationMs: 0 }],
    );
    expect(targetSvcEntries.findRelatedRecordsByEdge).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 2 }));
    expect(truncated.items).toHaveLength(1);
    expect(truncated.items[0]).toMatchObject({ id: "be-1", __materialised: ["item"] });
    expect(truncated.hasMore).toBe(true);
    expect(truncated.note).toBe(
      'Only the first 1 matches are shown. Call this tool again with a higher "limit" (max 50) to fetch the rest.',
    );
  });

  it("walks a forward asymmetric relationship (target descriptor lacks the key)", async () => {
    // Person → Account via "account": forward, cypherDirection "out" on Person's catalog.
    // The Account descriptor does not declare "account" — edge-based lookup is required.
    const personsEntity: any = {
      type: "persons",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A person",
      fields: [],
      relationships: [
        {
          name: "account",
          sourceType: "persons",
          targetType: "accounts",
          cardinality: "one",
          description: "Account this person works for",
          cypherDirection: "out",
          cypherLabel: "WORKS_FOR",
          isReverse: false,
        },
      ],
      nodeName: "person",
      labelName: "Person",
      summary: (d: any) => d.name,
    };
    const accountSvc = {
      findRelatedRecordsByEdge: vi.fn(async () => [{ id: "a1", name: "Acme" }]),
    };
    const f: any = {
      resolveEntity: (t: string) =>
        t === "persons"
          ? personsEntity
          : t === "accounts"
            ? { ...accounts, relationships: [] } // no keys needed on Account side
            : { error: "nope" },
      resolveService: (t: string) => (t === "accounts" ? accountSvc : readableSource),
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const tool = new TraverseTool(f, {} as any, {} as any, {} as any, formatter, {} as any);
    await tool.invoke({ fromType: "persons", fromId: "p1", relationship: "account", limit: 1 }, ctx, [
      { tool: "describe_entity", input: { type: "persons" }, durationMs: 0 },
    ]);
    expect(accountSvc.findRelatedRecordsByEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        cypherLabel: "WORKS_FOR",
        cypherDirection: "in", // inverted from "out"
        relatedLabel: "Person",
        relatedId: "p1",
      }),
    );
  });

  it("stages list projection: short fields inline, long field name withheld to availableOnRead", async () => {
    const longBody = "x".repeat(250);
    const notes: any = {
      type: "notes",
      moduleId: "44444444-4444-4444-4444-444444444444",
      description: "A note.",
      fields: [
        { name: "title", type: "string", description: "t", filterable: true, sortable: true },
        { name: "body", type: "string", description: "b", filterable: true, sortable: true },
      ],
      relationships: [],
      nodeName: "note",
      labelName: "Note",
      summary: (d: any) => d.title,
    };
    const stagedSource: any = {
      ...accounts,
      relationships: [
        {
          name: "notes",
          targetType: "notes",
          cardinality: "many",
          description: "x",
          cypherDirection: "out",
          cypherLabel: "HAS_NOTE",
          isReverse: false,
          sourceType: "accounts",
        },
      ],
    };
    const notesSvc = {
      findRelatedRecordsByEdge: vi.fn(async () => [{ id: "n1", title: "Short", body: longBody }]),
    };
    const stagedFactory: any = {
      resolveEntity: (t: string) => (t === "accounts" ? stagedSource : t === "notes" ? notes : { error: "nope" }),
      resolveService: (t: string) => (t === "notes" ? notesSvc : readableSource),
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const tool = new TraverseTool(stagedFactory, {} as any, {} as any, {} as any, formatter, {} as any);
    const out: any = await tool.invoke({ fromType: "accounts", fromId: "a1", relationship: "notes" }, ctx, [
      { tool: "describe_entity", input: { type: "accounts" }, durationMs: 0 },
    ]);
    expect(out.items[0].fields.title).toBe("Short");
    expect(out.items[0].fields.body).toBeUndefined();
    expect(out.items[0].availableOnRead).toEqual(["body"]);
  });
});

describe("TraverseTool — polymorphic related traversal", () => {
  const formatter = new ToolFieldFormatterService(new BlockNoteService());
  const MODULE_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const MODULE_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const MODULE_GATED = "cccccccc-cccc-cccc-cccc-cccccccccccc";

  const RELATED_REL = {
    name: "related",
    sourceType: "things",
    targetType: "*",
    cardinality: "many",
    description: "Records linked to this one by mentions or user-drawn links. Results carry their own type.",
    cypherDirection: "out",
    cypherLabel: "RELATES_TO",
    isReverse: false,
    polymorphic: true,
  };

  const things: any = {
    type: "things",
    moduleId: MODULE_A,
    description: "A thing.",
    fields: [{ name: "name", type: "string", description: "n", filterable: true, sortable: true }],
    relationships: [
      RELATED_REL,
      {
        name: "alphas",
        sourceType: "things",
        targetType: "alphas",
        cardinality: "many",
        description: "typed",
        cypherDirection: "out",
        cypherLabel: "HAS_ALPHA",
        isReverse: false,
      },
    ],
    nodeName: "thing",
    labelName: "Thing",
    summary: (d: any) => d.name,
  };
  const alphas: any = {
    type: "alphas",
    moduleId: MODULE_A,
    description: "An alpha.",
    fields: [
      { name: "title", type: "string", description: "t", filterable: true, sortable: true },
      { name: "body", type: "string", description: "b", filterable: true, sortable: true },
    ],
    relationships: [],
    nodeName: "alpha",
    labelName: "Alpha",
    summary: (d: any) => `alpha:${d.title}`,
  };
  const betas: any = {
    type: "betas",
    moduleId: MODULE_B,
    description: "A beta.",
    fields: [{ name: "label", type: "string", description: "l", filterable: true, sortable: true }],
    relationships: [],
    nodeName: "beta",
    labelName: "Beta",
    summary: (d: any) => `beta:${d.label}`,
  };
  const gammas: any = {
    type: "gammas",
    moduleId: MODULE_GATED,
    description: "A gated gamma.",
    fields: [{ name: "label", type: "string", description: "l", filterable: true, sortable: true }],
    relationships: [],
    nodeName: "gamma",
    labelName: "Gamma",
    summary: (d: any) => `gamma:${d.label}`,
  };

  const ctx: any = { companyId: "c", userId: "u", userModuleIds: [MODULE_A, MODULE_B] };
  const describedRecorder = () => [{ tool: "describe_entity", input: { type: "things" }, durationMs: 0 }] as any[];

  const catalog: any = { getAllEntities: () => [things, alphas, betas, gammas] };

  function build(opts: {
    pairs: { id: string; label: string }[];
    records?: Record<string, any>;
    sourceRecord?: any;
    scopeGuard?: any;
    gatedTypes?: string[];
  }) {
    const entities: Record<string, any> = { things, alphas, betas, gammas };
    const gated = new Set(opts.gatedTypes ?? ["gammas"]);
    const records = opts.records ?? {
      a1: { id: "a1", title: "Alpha one", body: "short" },
      a2: { id: "a2", title: "Alpha two", body: "short" },
      b1: { id: "b1", label: "Beta one" },
    };
    const svcFor = (type: string) =>
      withBatch({
        findRecordById: vi.fn(async (p: { id: string }) => records[p.id] ?? null),
        findRelatedRecordsByEdge: vi.fn(async () => [{ id: "a1", title: "Alpha one", body: "short" }]),
        __type: type,
      });
    const services: Record<string, any> = {
      things: {
        findRecordById: vi.fn(async () =>
          opts.sourceRecord === undefined ? { id: "id1", name: "Thing" } : opts.sourceRecord,
        ),
        findRelatedRecordsByEdge: vi.fn(async () => [{ id: "a1", title: "Alpha one", body: "short" }]),
      },
      alphas: svcFor("alphas"),
      betas: svcFor("betas"),
      gammas: svcFor("gammas"),
    };
    const factory: any = {
      resolveEntity: (t: string) =>
        gated.has(t) ? { error: `Entity type "${t}" is not available.` } : (entities[t] ?? { error: "nope" }),
      resolveService: (t: string) => services[t],
      capture: async (_r: any, fn: any, rec: any[]) => {
        const v = await fn();
        rec.push({});
        return v;
      },
    };
    const relatedEdges: any = { findRelatedIds: vi.fn(async () => opts.pairs) };
    const tool = new TraverseTool(factory, catalog, {} as any, opts.scopeGuard ?? ({} as any), formatter, relatedEdges);
    return { tool, relatedEdges, services, factory };
  }

  it("returns mixed-type items each projected with its own type's stage-1 fields", async () => {
    const longBody = "x".repeat(250);
    const { tool, relatedEdges } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "b1", label: "Beta" },
      ],
      records: {
        a1: { id: "a1", title: "Alpha one", body: longBody },
        b1: { id: "b1", label: "Beta one" },
      },
    });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 10 },
      ctx,
      describedRecorder(),
    );
    expect(relatedEdges.findRelatedIds).toHaveBeenCalledWith({
      labelName: "Thing",
      id: "id1",
      cypherLabel: "RELATES_TO",
      limit: 11,
    });
    expect(out.items).toHaveLength(2);
    const alpha = out.items.find((i: any) => i.id === "a1");
    const beta = out.items.find((i: any) => i.id === "b1");
    expect(alpha).toMatchObject({ type: "alphas", summary: "alpha:Alpha one" });
    expect(alpha.fields.title).toBe("Alpha one");
    expect(alpha.fields.body).toBeUndefined();
    expect(alpha.availableOnRead).toEqual(["body"]);
    expect(beta).toMatchObject({ type: "betas", summary: "beta:Beta one" });
    expect(beta.fields.label).toBe("Beta one");
    expect("availableOnRead" in beta).toBe(false);
  });

  it("dedupes targets linked in both directions", async () => {
    const { tool } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "a1", label: "Alpha" },
      ],
    });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 10 },
      ctx,
      describedRecorder(),
    );
    expect(out.items).toHaveLength(1);
    expect(out.items[0].id).toBe("a1");
  });

  it("drops targets whose label is unknown to the catalog", async () => {
    const { tool } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "z1", label: "Ghost" },
      ],
    });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 10 },
      ctx,
      describedRecorder(),
    );
    expect(out.items).toHaveLength(1);
    expect(out.items[0].id).toBe("a1");
  });

  it("drops targets whose module the user cannot access", async () => {
    const { tool, services } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "g1", label: "Gamma" },
      ],
    });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 10 },
      ctx,
      describedRecorder(),
    );
    expect(out.items).toHaveLength(1);
    expect(out.items[0].id).toBe("a1");
    // The gated type is never read at all.
    expect(services.gammas.findRecordById).not.toHaveBeenCalled();
  });

  it("drops out-of-scope targets via ScopeGuard", async () => {
    const scopeGuard = {
      filter: vi.fn(async (p: { type: string; records: any[] }) => (p.type === "betas" ? [] : p.records)),
    };
    const { tool } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "b1", label: "Beta" },
      ],
      scopeGuard,
    });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 10 },
      { ...ctx, scopeId: "proj-1", scopeType: "projects" },
      describedRecorder(),
    );
    expect(out.items).toHaveLength(1);
    expect(out.items[0].id).toBe("a1");
    expect(scopeGuard.filter).toHaveBeenCalled();
  });

  it("reads each type with one findRecordsByIds call, then applies the scope filter", async () => {
    const scopeGuard = { filter: vi.fn(async (p: { type: string; records: any[] }) => p.records) };
    const { tool, services } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "b1", label: "Beta" },
        { id: "a2", label: "Alpha" },
      ],
      scopeGuard,
    });

    await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 10 },
      { ...ctx, scopeId: "proj-1", scopeType: "projects" },
      describedRecorder(),
    );

    expect(services.alphas.findRecordsByIds).toHaveBeenCalledTimes(1);
    expect(services.alphas.findRecordsByIds).toHaveBeenCalledWith({ ids: ["a1", "a2"] });
    expect(services.betas.findRecordsByIds).toHaveBeenCalledWith({ ids: ["b1"] });
    expect(services.alphas.findRecordsByIds.mock.invocationCallOrder[0]).toBeLessThan(
      scopeGuard.filter.mock.invocationCallOrder[0],
    );
    expect(scopeGuard.filter).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "alphas",
        records: [expect.objectContaining({ id: "a1" }), expect.objectContaining({ id: "a2" })],
      }),
    );
  });

  it("refuses filters and sort with an explanatory error", async () => {
    const { tool, relatedEdges } = build({ pairs: [{ id: "a1", label: "Alpha" }] });
    const res: any = await tool.invoke(
      {
        fromType: "things",
        fromId: "id1",
        relationship: "related",
        filters: [{ field: "name", op: "eq", value: "x" }],
      },
      ctx,
      describedRecorder(),
    );
    expect(res.error).toMatch(/typed per-target/);
    expect(relatedEdges.findRelatedIds).not.toHaveBeenCalled();

    const sorted: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", sort: [{ field: "name", direction: "asc" }] },
      ctx,
      describedRecorder(),
    );
    expect(sorted.error).toMatch(/typed per-target/);
  });

  it("returns the byte-identical not-found error for a missing source record", async () => {
    const { tool, relatedEdges } = build({ pairs: [{ id: "a1", label: "Alpha" }], sourceRecord: null });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related" },
      ctx,
      describedRecorder(),
    );
    // Byte-identical to ReadEntityTool's missing-record message.
    expect(out.error).toBe("No things with id id1.");
    expect(relatedEdges.findRelatedIds).not.toHaveBeenCalled();
  });

  it("emits the truncation note past limit", async () => {
    const { tool, relatedEdges } = build({
      pairs: [
        { id: "a1", label: "Alpha" },
        { id: "a2", label: "Alpha" },
      ],
    });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 1 },
      ctx,
      describedRecorder(),
    );
    expect(relatedEdges.findRelatedIds).toHaveBeenCalledWith(expect.objectContaining({ limit: 2 }));
    expect(out.items).toHaveLength(1);
    expect(out.hasMore).toBe(true);
    expect(out.note).toBe(
      'Only the first 1 matches are shown. Call this tool again with a higher "limit" (max 50) to fetch the rest.',
    );
  });

  it("polymorphic traverse from a type whose service implements findRelatedIds uses it instead of RelatedEdgesService", async () => {
    const { tool, relatedEdges, services } = build({ pairs: [{ id: "b1", label: "Beta" }] });
    services.things.findRelatedIds = vi.fn(async () => [
      { type: "alphas", id: "a1" },
      { type: "alphas", id: "a2" },
    ]);
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "related", limit: 1 },
      ctx,
      describedRecorder(),
    );
    expect(services.things.findRelatedIds).toHaveBeenCalledWith({
      id: "id1",
      cypherLabel: "RELATES_TO",
      limit: 2,
      relationship: { name: "related", direction: "both" },
    });
    expect(relatedEdges.findRelatedIds).not.toHaveBeenCalled();
    expect(out.items).toHaveLength(1);
    expect(out.items[0]).toMatchObject({ id: "a1", type: "alphas" });
    expect(out.hasMore).toBe(true);
    expect(services.alphas.findRecordById).toHaveBeenCalledWith({ id: "a1" });
  });

  it("leaves typed relationships on the existing path (regression)", async () => {
    const { tool, relatedEdges, services } = build({ pairs: [] });
    const out: any = await tool.invoke(
      { fromType: "things", fromId: "id1", relationship: "alphas", limit: 5 },
      ctx,
      describedRecorder(),
    );
    expect(relatedEdges.findRelatedIds).not.toHaveBeenCalled();
    expect(services.alphas.findRelatedRecordsByEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        cypherLabel: "HAS_ALPHA",
        cypherDirection: "in",
        relatedLabel: "Thing",
        relatedId: "id1",
      }),
    );
    expect(out.items[0]).toMatchObject({ id: "a1", type: "alphas" });
  });
});

describe("TraverseTool — filter capabilities and generated", () => {
  const formatter = new ToolFieldFormatterService(new BlockNoteService());
  const ctx = { companyId: "c", userId: "u", userModuleIds: ["m"] };
  const laws: any = {
    type: "laws",
    moduleId: "m",
    description: "A law.",
    fields: [{ name: "name", type: "string", filterable: true, sortable: true }],
    relationships: [
      {
        name: "judgements",
        targetType: "judgements",
        cardinality: "many",
        description: "Judgements citing it.",
        cypherDirection: "in",
        cypherLabel: "CITES",
        isReverse: false,
        sourceType: "laws",
      },
    ],
    nodeName: "law",
    labelName: "Law",
  };
  const judgements: any = {
    type: "judgements",
    moduleId: "m",
    description: "A judgement.",
    fields: [
      { name: "year", type: "string", filterable: true, sortable: true },
      { name: "abstract", type: "string", filterable: true, sortable: false },
    ],
    relationships: [],
    nodeName: "judgement",
    labelName: "Judgement",
    generatedFields: ["abstract", "tldr"],
  };
  const described = [{ tool: "describe_entity", input: { type: "laws" }, durationMs: 0 }];
  const build = (targetSvc: unknown) =>
    new TraverseTool(
      {
        resolveEntity: (t: string) => (t === "laws" ? laws : judgements),
        resolveService: (t: string) => (t === "judgements" ? targetSvc : readableSource),
        capture: async (_r: any, fn: any, rec: any[]) => {
          const v = await fn();
          rec.push({});
          return v;
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      formatter,
      {} as any,
    );

  it("traverse validates operators against the target service capabilities when present", async () => {
    const targetSvc = {
      filterCapabilities: () => [{ field: "year", operators: ["eq", "gt", "gte", "lt", "lte"] }],
      findRelatedRecordsByEdge: vi.fn(async () => []),
    };
    const tool = build(targetSvc);

    const accepted: any = await tool.invoke(
      {
        fromType: "laws",
        fromId: "l1",
        relationship: "judgements",
        filters: [{ field: "year", op: "lte", value: "2024" }],
      },
      ctx,
      described,
    );
    expect(accepted.error).toBeUndefined();
    expect(targetSvc.findRelatedRecordsByEdge).toHaveBeenCalledWith(
      expect.objectContaining({ filters: [{ field: "year", op: "lte", value: "2024" }] }),
    );

    targetSvc.findRelatedRecordsByEdge.mockClear();
    const rejected: any = await tool.invoke(
      {
        fromType: "laws",
        fromId: "l1",
        relationship: "judgements",
        filters: [{ field: "year", op: "in", value: ["2023"] }],
      },
      ctx,
      described,
    );
    expect(rejected.error).toContain('Operator "in" is not valid for field "year"');
    expect(rejected.error).toContain("[eq, gt, gte, lt, lte]");
    expect(targetSvc.findRelatedRecordsByEdge).not.toHaveBeenCalled();
  });

  it("traverse items carry generated for AI fields present in the output", async () => {
    const targetSvc = {
      findRelatedRecordsByEdge: vi.fn(async () => [
        { id: "j1", year: "2024", abstract: "Short abstract." },
        { id: "j2", year: "2023" },
      ]),
    };
    const out: any = await build(targetSvc).invoke(
      { fromType: "laws", fromId: "l1", relationship: "judgements" },
      ctx,
      described,
    );
    expect(out.items[0].generated).toEqual(["abstract"]);
    expect(out.items[1]).not.toHaveProperty("generated");
  });
});

describe("TraverseTool — non-polymorphic relationship on a source with findRelatedIds", () => {
  const OPT_IN = { relatedIdsForEveryRelationship: true as const };
  const formatter = new ToolFieldFormatterService(new BlockNoteService());
  const ctx = { companyId: "c", userId: "u", userModuleIds: ["m"] };
  const massime: any = {
    type: "massime",
    moduleId: "m",
    description: "A massima.",
    fields: [{ name: "text", type: "string", filterable: true, sortable: false }],
    relationships: [
      {
        name: "judgement",
        targetType: "judgements",
        cardinality: "one",
        description: "The judgement.",
        cypherDirection: "in",
        cypherLabel: "HAS_MASSIMA",
        isReverse: false,
        sourceType: "massime",
      },
      {
        name: "cites",
        targetType: "judgements",
        cardinality: "one",
        description: "The judgement.",
        cypherDirection: "out",
        cypherLabel: "HAS_MASSIMA",
        isReverse: false,
        sourceType: "massime",
      },
      {
        name: "related",
        targetType: "*",
        cardinality: "many",
        description: "Anything related.",
        cypherDirection: "out",
        cypherLabel: "RELATES_TO",
        isReverse: false,
        sourceType: "massime",
        polymorphic: true,
      },
    ],
    nodeName: "massima",
    labelName: "Massima",
  };
  const judgements: any = {
    type: "judgements",
    moduleId: "m",
    description: "A judgement.",
    fields: [{ name: "year", type: "number", filterable: true, sortable: true }],
    relationships: [],
    nodeName: "judgement",
    labelName: "Judgement",
    summary: (d: any) => `judgement:${d.id}`,
  };
  const described = [{ tool: "describe_entity", input: { type: "massime" }, durationMs: 0 }] as any[];
  const judgementRecords: Record<string, any> = {
    j1: { id: "j1", year: 2021 },
    j2: { id: "j2", year: 2023 },
    j3: { id: "j3", year: 2024 },
  };

  function build(sourceExtras: Record<string, unknown>) {
    const services: Record<string, any> = {
      massime: { findRecordById: vi.fn(async () => ({ id: "m1", text: "x" })), ...sourceExtras },
      judgements: withBatch({
        findRecordById: vi.fn(async (p: { id: string }) => judgementRecords[p.id] ?? null),
        findRelatedRecordsByEdge: vi.fn(async () => [{ id: "j9", year: 2020 }]),
      }),
    };
    const factory: any = {
      resolveEntity: (t: string) =>
        t === "massime" ? massime : t === "judgements" ? judgements : { error: `Entity type "${t}" is not available.` },
      resolveService: (t: string) => services[t],
      // The real capture: it turns an ExternalSourceUnavailableError into the tool value.
      capture: (r: any, fn: any, rec: any[]) =>
        ToolFactory.prototype.capture.call({ logger: { log: () => {}, warn: () => {} } }, r, fn, rec),
    };
    const relatedEdges: any = { findRelatedIds: vi.fn(async () => []) };
    const catalog: any = { getAllEntities: () => [massime, judgements] };
    const tool = new TraverseTool(factory, catalog, {} as any, {} as any, formatter, relatedEdges);
    return { tool, services, relatedEdges };
  }

  it("resolves the relationship through an opted-in source's findRelatedIds, not the target's edge lookup", async () => {
    const { tool, services, relatedEdges } = build({
      ...OPT_IN,
      findRelatedIds: vi.fn(async () => [{ type: "judgements", id: "j2" }]),
    });
    const out: any = await tool.invoke({ fromType: "massime", fromId: "m1", relationship: "judgement" }, ctx, [
      ...described,
    ]);
    expect(services.massime.findRelatedIds).toHaveBeenCalledWith({
      id: "m1",
      cypherLabel: "HAS_MASSIMA",
      limit: 11,
      relationship: { name: "judgement", direction: "in" },
    });
    expect(services.judgements.findRelatedRecordsByEdge).not.toHaveBeenCalled();
    expect(relatedEdges.findRelatedIds).not.toHaveBeenCalled();
    expect(services.judgements.findRecordById).toHaveBeenCalledWith({ id: "j2" });
    expect(out).toEqual({
      items: [{ id: "j2", type: "judgements", summary: "judgement:j2", fields: { year: 2023 } }],
    });
  });

  it("tells apart two relationships that share a Cypher label by name and direction", async () => {
    const { tool, services } = build({});
    services.massime = {
      ...services.massime,
      relatedIdsForEveryRelationship: true,
      findRelatedIds: vi.fn(async () => []),
    };

    await tool.invoke({ fromType: "massime", fromId: "m1", relationship: "judgement" }, ctx, [...described]);
    await tool.invoke({ fromType: "massime", fromId: "m1", relationship: "cites" }, ctx, [...described]);

    expect(services.massime.findRelatedIds.mock.calls.map(([params]: any) => params.relationship)).toEqual([
      { name: "judgement", direction: "in" },
      { name: "cites", direction: "out" },
    ]);
  });

  it("passes the filters, sort and limit+1 to an opted-in source and keeps its page and order", async () => {
    const { tool, services } = build({
      ...OPT_IN,
      // The source applies the criteria: it answers the ordered page, probe included.
      findRelatedIds: vi.fn(async () => [
        { type: "judgements", id: "j3" },
        { type: "judgements", id: "j2" },
      ]),
    });
    const out: any = await tool.invoke(
      {
        fromType: "massime",
        fromId: "m1",
        relationship: "judgement",
        filters: [{ field: "year", op: "gte", value: 2022 }],
        sort: [{ field: "year", direction: "desc" }],
        limit: 1,
      },
      ctx,
      [...described],
    );
    expect(services.massime.findRelatedIds).toHaveBeenCalledWith({
      id: "m1",
      cypherLabel: "HAS_MASSIMA",
      limit: 2,
      relationship: { name: "judgement", direction: "in" },
      filters: [{ field: "year", op: "gte", value: 2022 }],
      orderByFields: [{ field: "year", direction: "desc" }],
    });
    expect(services.judgements.findRelatedRecordsByEdge).not.toHaveBeenCalled();
    expect(services.judgements.findRecordById).not.toHaveBeenCalledWith({ id: "j2" });
    expect(out.items.map((i: any) => i.id)).toEqual(["j3"]);
    expect(out.hasMore).toBe(true);
    expect(out.note).toBe(
      'Only the first 1 matches are shown. Call this tool again with a higher "limit" (max 50) to fetch the rest.',
    );
  });

  it("returns the records in the order the source answered, without filtering them again", async () => {
    const { tool } = build({
      ...OPT_IN,
      findRelatedIds: vi.fn(async () => [
        { type: "judgements", id: "j1" },
        { type: "judgements", id: "j3" },
        { type: "judgements", id: "j2" },
      ]),
    });
    const out: any = await tool.invoke(
      {
        fromType: "massime",
        fromId: "m1",
        relationship: "judgement",
        filters: [{ field: "year", op: "gte", value: 2022 }],
        limit: 5,
      },
      ctx,
      [...described],
    );
    expect(out.items.map((i: any) => i.id)).toEqual(["j1", "j3", "j2"]);
    expect(out).not.toHaveProperty("hasMore");
  });

  it("still validates the filters against the target type before reading", async () => {
    const { tool, services } = build({
      ...OPT_IN,
      findRelatedIds: vi.fn(async () => [{ type: "judgements", id: "j1" }]),
    });
    const out: any = await tool.invoke(
      {
        fromType: "massime",
        fromId: "m1",
        relationship: "judgement",
        filters: [{ field: "court", op: "eq", value: "x" }],
      },
      ctx,
      [...described],
    );
    expect(out.error).toContain('Field "court" is not available on judgements.');
    expect(services.massime.findRelatedIds).not.toHaveBeenCalled();
  });

  it("returns the unavailable result when the source does not answer", async () => {
    const { tool, services } = build({
      ...OPT_IN,
      findRelatedIds: vi.fn(async () => {
        throw new ExternalSourceUnavailableError({ message: "The corpus did not answer." });
      }),
    });
    const out: any = await tool.invoke({ fromType: "massime", fromId: "m1", relationship: "judgement" }, ctx, [
      ...described,
    ]);
    expect(out).toEqual({ error: "The corpus did not answer.", code: "source_unavailable", retryable: true });
    expect(services.judgements.findRelatedRecordsByEdge).not.toHaveBeenCalled();
  });

  it("a source without the opt-in keeps the edge lookup for a typed relationship and is asked only for polymorphic ones", async () => {
    const { tool, services, relatedEdges } = build({
      findRelatedIds: vi.fn(async () => [{ type: "judgements", id: "j2" }]),
    });
    const typed: any = await tool.invoke(
      {
        fromType: "massime",
        fromId: "m1",
        relationship: "judgement",
        filters: [{ field: "year", op: "gte", value: 2019 }],
        sort: [{ field: "year", direction: "desc" }],
      },
      ctx,
      [...described],
    );
    expect(services.massime.findRelatedIds).not.toHaveBeenCalled();
    expect(services.judgements.findRelatedRecordsByEdge).toHaveBeenCalledWith({
      cypherLabel: "HAS_MASSIMA",
      cypherDirection: "out",
      relatedLabel: "Massima",
      relatedId: "m1",
      filters: [{ field: "year", op: "gte", value: 2019 }],
      orderByFields: [{ field: "year", direction: "desc" }],
      limit: 11,
    });
    expect(typed.items.map((i: any) => i.id)).toEqual(["j9"]);

    const polymorphic: any = await tool.invoke({ fromType: "massime", fromId: "m1", relationship: "related" }, ctx, [
      ...described,
    ]);
    expect(services.massime.findRelatedIds).toHaveBeenCalledTimes(1);
    expect(services.massime.findRelatedIds).toHaveBeenCalledWith({
      id: "m1",
      cypherLabel: "RELATES_TO",
      limit: 11,
      relationship: { name: "related", direction: "both" },
    });
    expect(relatedEdges.findRelatedIds).not.toHaveBeenCalled();
    expect(polymorphic.items.map((i: any) => i.id)).toEqual(["j2"]);
  });

  it("keeps the target's edge lookup when the source has no findRelatedIds", async () => {
    const { tool, services } = build({});
    const out: any = await tool.invoke({ fromType: "massime", fromId: "m1", relationship: "judgement" }, ctx, [
      ...described,
    ]);
    expect(services.judgements.findRelatedRecordsByEdge).toHaveBeenCalledWith(
      expect.objectContaining({
        cypherLabel: "HAS_MASSIMA",
        cypherDirection: "out",
        relatedLabel: "Massima",
        relatedId: "m1",
        limit: 11,
      }),
    );
    expect(out.items.map((i: any) => i.id)).toEqual(["j9"]);
  });
});

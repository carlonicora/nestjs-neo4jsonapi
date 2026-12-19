import { beforeEach, describe, expect, it, vi } from "vitest";
import { BlockNoteService } from "../../core/blocknote/services/blocknote.service";
import { McpEntityWriteService } from "../services/mcp.entity.write.service";

const ctx = { userId: "u1", companyId: "c1", userModuleIds: ["mod-orders"] };

/**
 * Catalog mock mirrors the REAL CatalogEntity shape
 * (src/agents/graph/interfaces/graph.catalog.interface.ts):
 * fields/relationships are ARRAYS of { name, ... } and labelName is top-level.
 */
const orderEntity = {
  type: "orders",
  moduleId: "mod-orders",
  description: "Sales orders",
  labelName: "Order",
  nodeName: "order",
  writable: true,
  fields: [
    { name: "name", type: "string", description: "Order name", filterable: true, sortable: true },
    { name: "total", type: "float", description: "Order total", filterable: true, sortable: true },
  ],
  relationships: [
    {
      name: "account",
      sourceType: "orders",
      targetType: "accounts",
      cardinality: "many",
      description: "",
      cypherDirection: "out",
      cypherLabel: "BELONGS_TO",
      isReverse: false,
    },
  ],
};

describe("McpEntityWriteService", () => {
  let svc: McpEntityWriteService;
  const entityService = {
    createFromDTO: vi.fn(),
    restrictWrites: vi.fn(async (data: any) => data),
    patchFromDTO: vi.fn(),
    findRecordById: vi.fn(),
    addToRelationshipFromDTO: vi.fn(),
    removeFromRelationshipFromDTO: vi.fn(),
  };
  const registry = { get: vi.fn() };
  const catalog = { getEntityDetail: vi.fn(), getAccessibleTypes: vi.fn(() => ["orders"]) };
  const rbac = { can: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    entityService.createFromDTO.mockResolvedValue({ data: { id: "new-id", type: "orders" } });
    entityService.patchFromDTO.mockResolvedValue({ data: { id: "o1", type: "orders" } });
    entityService.findRecordById.mockResolvedValue({ id: "o1", name: "Old" });
    entityService.addToRelationshipFromDTO.mockResolvedValue({ data: { id: "o1", type: "orders" } });
    entityService.removeFromRelationshipFromDTO.mockResolvedValue({ data: { id: "o1", type: "orders" } });
    registry.get.mockReturnValue(entityService);
    catalog.getEntityDetail.mockReturnValue(orderEntity);
    rbac.can.mockResolvedValue(true);
    svc = new McpEntityWriteService(registry as any, catalog as any, rbac as any);
  });

  it("creates: builds JsonApiDTOData with generated id", async () => {
    const res = await svc.createEntity({ type: "orders", attributes: { name: "New order" } }, ctx);
    const call = entityService.createFromDTO.mock.calls[0][0];
    expect(call.data.type).toBe("orders");
    expect(call.data.id).toMatch(/[0-9a-f-]{36}/);
    expect(call.data.attributes).toEqual({ name: "New order" });
    expect(rbac.can).toHaveBeenCalledWith({ userId: "u1", moduleId: "mod-orders", action: "create" });
    expect(res.isError).toBeUndefined();
  });

  it("creates: passes relationships through to the DTO when provided", async () => {
    await svc.createEntity(
      {
        type: "orders",
        attributes: { name: "N" },
        relationships: { account: { data: [{ type: "accounts", id: "a1" }] } },
      },
      ctx,
    );
    const call = entityService.createFromDTO.mock.calls[0][0];
    expect(call.data.relationships).toEqual({ account: { data: [{ type: "accounts", id: "a1" }] } });
  });

  it("rejects unknown attribute keys with validation_failed", async () => {
    const res = await svc.createEntity({ type: "orders", attributes: { bogus: 1 } }, ctx);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).code).toBe("validation_failed");
    expect(entityService.createFromDTO).not.toHaveBeenCalled();
  });

  it("denies when rbac.can is false", async () => {
    rbac.can.mockResolvedValue(false);
    const res = await svc.updateEntity({ type: "orders", id: "o1", attributes: { name: "X" } }, ctx);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).code).toBe("forbidden");
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
  });

  it("updates: patch-from-DTO with before-fetch existence check", async () => {
    await svc.updateEntity({ type: "orders", id: "o1", attributes: { name: "New" } }, ctx);
    expect(entityService.findRecordById).toHaveBeenCalledWith({ id: "o1" });
    expect(entityService.patchFromDTO).toHaveBeenCalledWith({
      data: { id: "o1", type: "orders", attributes: { name: "New" } },
    });
    expect(rbac.can).toHaveBeenCalledWith({ userId: "u1", moduleId: "mod-orders", action: "update" });
  });

  it("updates: missing record → not_found without dispatching", async () => {
    entityService.findRecordById.mockResolvedValue(null);
    const res = await svc.updateEntity({ type: "orders", id: "nope", attributes: { name: "X" } }, ctx);
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).code).toBe("not_found");
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
  });

  it("unknown type (not in user catalog) → unknown_type", async () => {
    catalog.getEntityDetail.mockReturnValueOnce(null);
    const res = await svc.createEntity({ type: "wat", attributes: {} }, ctx);
    expect(JSON.parse(res.content[0].text).code).toBe("unknown_type");
  });

  it("unregistered service → unknown_type", async () => {
    registry.get.mockReturnValue(undefined);
    const res = await svc.createEntity({ type: "orders", attributes: { name: "N" } }, ctx);
    expect(JSON.parse(res.content[0].text).code).toBe("unknown_type");
  });

  it("addRelationship: rbac update check, maps relatedIds to DTO items", async () => {
    const res = await svc.addRelationship(
      { type: "orders", id: "o1", relationship: "account", relatedType: "accounts", relatedIds: ["a1", "a2"] },
      ctx,
    );
    expect(rbac.can).toHaveBeenCalledWith({ userId: "u1", moduleId: "mod-orders", action: "update" });
    expect(entityService.addToRelationshipFromDTO).toHaveBeenCalledWith({
      id: "o1",
      relationship: "account",
      data: [
        { type: "accounts", id: "a1" },
        { type: "accounts", id: "a2" },
      ],
    });
    expect(res.isError).toBeUndefined();
  });

  it("removeRelationship: dispatches removeFromRelationshipFromDTO", async () => {
    await svc.removeRelationship(
      { type: "orders", id: "o1", relationship: "account", relatedType: "accounts", relatedIds: ["a1"] },
      ctx,
    );
    expect(entityService.removeFromRelationshipFromDTO).toHaveBeenCalledWith({
      id: "o1",
      relationship: "account",
      data: [{ type: "accounts", id: "a1" }],
    });
  });

  it("maps thrown HttpExceptions to flat error payloads (404 → not_found)", async () => {
    const { NotFoundException } = await import("@nestjs/common");
    entityService.addToRelationshipFromDTO.mockRejectedValue(new NotFoundException("Order not found"));
    const res = await svc.addRelationship(
      { type: "orders", id: "o1", relationship: "account", relatedType: "accounts", relatedIds: ["a1"] },
      ctx,
    );
    expect(res.isError).toBe(true);
    const payload = JSON.parse(res.content[0].text);
    expect(payload.code).toBe("not_found");
    expect(payload.stack).toBeUndefined();
  });

  describe("not_writable gate", () => {
    const readOnlyEntity = { ...orderEntity, writable: undefined };

    const expectNotWritable = (res: { isError?: boolean; content: Array<{ text: string }> }) => {
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text).code).toBe("not_writable");
      expect(entityService.createFromDTO).not.toHaveBeenCalled();
      expect(entityService.patchFromDTO).not.toHaveBeenCalled();
      expect(entityService.findRecordById).not.toHaveBeenCalled();
      expect(entityService.addToRelationshipFromDTO).not.toHaveBeenCalled();
      expect(entityService.removeFromRelationshipFromDTO).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      catalog.getEntityDetail.mockReturnValue(readOnlyEntity);
    });

    it("update_entity on a non-writable type returns not_writable and never calls the service", async () => {
      const res = await svc.updateEntity({ type: "orders", id: "o1", attributes: { name: "X" } }, ctx);
      expectNotWritable(res);
    });

    it("create_entity on a non-writable type returns not_writable and never calls the service", async () => {
      const res = await svc.createEntity({ type: "orders", attributes: { name: "X" } }, ctx);
      expectNotWritable(res);
    });

    it("add_relationship on a non-writable type returns not_writable and never calls the service", async () => {
      const res = await svc.addRelationship(
        { type: "orders", id: "o1", relationship: "account", relatedType: "accounts", relatedIds: ["a1"] },
        ctx,
      );
      expectNotWritable(res);
    });

    it("remove_relationship on a non-writable type returns not_writable and never calls the service", async () => {
      const res = await svc.removeRelationship(
        { type: "orders", id: "o1", relationship: "account", relatedType: "accounts", relatedIds: ["a1"] },
        ctx,
      );
      expectNotWritable(res);
    });

    it("a writable type still writes", async () => {
      catalog.getEntityDetail.mockReturnValue(orderEntity);
      const res = await svc.updateEntity({ type: "orders", id: "o1", attributes: { name: "New" } }, ctx);
      expect(res.isError).toBeUndefined();
      expect(entityService.patchFromDTO).toHaveBeenCalledTimes(1);
    });
  });

  describe("buildTools", () => {
    it("emits the four write tools, all readOnly: false", () => {
      const tools = svc.buildTools(ctx as any);
      expect(tools.map((t) => t.name)).toEqual([
        "create_entity",
        "update_entity",
        "add_relationship",
        "remove_relationship",
      ]);
      expect(tools.every((t) => t.readOnly === false)).toBe(true);
    });

    it("update_entity description states partial-update semantics", () => {
      const update = svc.buildTools(ctx as any).find((t) => t.name === "update_entity")!;
      expect(update.description).toContain("Partial update");
      expect(update.description).toContain("omitted attributes and all relationships are left untouched");
    });

    it("tool input schemas match the C4 params", () => {
      const tools = svc.buildTools(ctx as any);
      const byName = Object.fromEntries(tools.map((t) => [t.name, t.inputSchema as any]));
      expect(Object.keys(byName.create_entity.properties)).toEqual(["type", "attributes", "relationships"]);
      expect(byName.create_entity.required).toEqual(["type", "attributes"]);
      expect(Object.keys(byName.update_entity.properties)).toEqual(["type", "id", "attributes"]);
      expect(byName.update_entity.required).toEqual(["type", "id", "attributes"]);
      for (const name of ["add_relationship", "remove_relationship"]) {
        expect(Object.keys(byName[name].properties)).toEqual([
          "type",
          "id",
          "relationship",
          "relatedType",
          "relatedIds",
        ]);
        expect(byName[name].required).toEqual(["type", "id", "relationship", "relatedType", "relatedIds"]);
        expect(byName[name].properties.relatedIds).toEqual({
          type: "array",
          items: { type: "string" },
          minItems: 1,
        });
      }
    });

    it("tools delegate to the write methods", async () => {
      const create = svc.buildTools(ctx as any).find((t) => t.name === "create_entity")!;
      const res = await create.execute({ type: "orders", attributes: { name: "Via tool" } }, ctx as any);
      expect(entityService.createFromDTO).toHaveBeenCalled();
      expect(res.isError).toBeUndefined();
    });
  });
});

/**
 * A richtext attribute is READ as markdown (the tool layer renders the stored
 * BlockNote document), so an MCP client writes markdown back. Stored verbatim it
 * leaves a record the frontend cannot render, so the write converts it.
 */
describe("McpEntityWriteService — richtext attributes", () => {
  const noteEntity = {
    ...orderEntity,
    fields: [
      { name: "name", type: "string", description: "Order name", filterable: true, sortable: true },
      {
        name: "notes",
        type: "string",
        description: "Notes",
        filterable: false,
        sortable: false,
        kind: { type: "richtext" },
      },
    ],
  };

  const entityService = {
    createFromDTO: vi.fn(),
    restrictWrites: vi.fn(async (data: any) => data),
    patchFromDTO: vi.fn(),
    findRecordById: vi.fn(),
  };
  const registry = { get: vi.fn() };
  const catalog = { getEntityDetail: vi.fn(), getAccessibleTypes: vi.fn(() => ["notes"]) };
  const rbac = { can: vi.fn() };
  let svc: McpEntityWriteService;

  beforeEach(() => {
    vi.clearAllMocks();
    entityService.createFromDTO.mockResolvedValue({ data: { id: "n1", type: "orders" } });
    entityService.patchFromDTO.mockResolvedValue({ data: { id: "o1", type: "orders" } });
    entityService.findRecordById.mockResolvedValue({ id: "o1", name: "Old" });
    registry.get.mockReturnValue(entityService);
    catalog.getEntityDetail.mockReturnValue(noteEntity);
    rbac.can.mockResolvedValue(true);
    svc = new McpEntityWriteService(registry as any, catalog as any, rbac as any, new BlockNoteService());
  });

  it("creates: converts the richtext attribute and leaves the others alone", async () => {
    await svc.createEntity(
      { type: "orders", attributes: { name: "# Not richtext", notes: "# Title\n\nA paragraph." } },
      ctx as any,
    );

    const attributes = entityService.createFromDTO.mock.calls[0][0].data.attributes;
    expect(JSON.parse(attributes.notes).map((node: any) => node.type)).toEqual(["heading", "paragraph"]);
    expect(attributes.name).toBe("# Not richtext");
  });

  it("updates: converts the richtext attribute", async () => {
    await svc.updateEntity({ type: "orders", id: "o1", attributes: { notes: "A paragraph." } }, ctx as any);

    const attributes = entityService.patchFromDTO.mock.calls[0][0].data.attributes;
    expect(JSON.parse(attributes.notes)).toMatchObject([
      { type: "paragraph", content: [{ type: "text", text: "A paragraph." }] },
    ]);
  });

  it("leaves an already-stored BlockNote document and an empty value untouched", async () => {
    const document = JSON.stringify([
      {
        id: "b1",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "Stored.", styles: {} }],
        children: [],
      },
    ]);
    await svc.updateEntity({ type: "orders", id: "o1", attributes: { notes: document } }, ctx as any);
    expect(entityService.patchFromDTO.mock.calls[0][0].data.attributes.notes).toBe(document);

    await svc.updateEntity({ type: "orders", id: "o1", attributes: { notes: "" } }, ctx as any);
    expect(entityService.patchFromDTO.mock.calls[1][0].data.attributes.notes).toBe("");
  });

  it("passes attributes through unchanged when no converter is injected", async () => {
    const plain = new McpEntityWriteService(registry as any, catalog as any, rbac as any);
    await plain.updateEntity({ type: "orders", id: "o1", attributes: { notes: "# Title" } }, ctx as any);
    expect(entityService.patchFromDTO.mock.calls[0][0].data.attributes.notes).toBe("# Title");
  });

  it("tells the client that richtext fields take markdown", () => {
    const byName = new Map(svc.buildTools(ctx as any).map((tool) => [tool.name, tool]));
    for (const name of ["create_entity", "update_entity"]) {
      expect(byName.get(name)!.description).toContain(
        "Rich-text fields (kind richtext) take markdown; it is stored as a document.",
      );
    }
  });
});

describe("McpEntityWriteService.hasWritableTypes", () => {
  const readOnlyEntity = { ...orderEntity, type: "accounts", writable: undefined };
  const otherModuleWritable = { ...orderEntity, type: "invoices", moduleId: "mod-invoices", writable: true };

  function serviceWith(entities: Array<Record<string, unknown>>): McpEntityWriteService {
    const catalog = {
      getAccessibleTypes: vi.fn((moduleIds: string[]) =>
        entities.filter((e) => moduleIds.includes(e.moduleId as string)).map((e) => e.type as string),
      ),
      getEntityDetail: vi.fn(
        (type: string, moduleIds: string[]) =>
          entities.find((e) => e.type === type && moduleIds.includes(e.moduleId as string)) ?? null,
      ),
    };
    return new McpEntityWriteService({ get: vi.fn() } as any, catalog as any, { can: vi.fn() } as any);
  }

  it("is false when no visible type declares chat.writable", () => {
    expect(serviceWith([readOnlyEntity]).hasWritableTypes(ctx)).toBe(false);
  });

  it("is true when one visible type declares chat.writable", () => {
    expect(serviceWith([readOnlyEntity, orderEntity]).hasWritableTypes(ctx)).toBe(true);
  });

  it("ignores a writable type in a module the user cannot read", () => {
    expect(serviceWith([readOnlyEntity, otherModuleWritable]).hasWritableTypes(ctx)).toBe(false);
  });
});

/**
 * WYR-149: on a links-only type, and for a relationship listed as single on any
 * type, add/remove_relationship follow the assistant's link rules and write
 * through one patchFromDTO.
 */
describe("McpEntityWriteService — link rules", () => {
  const rel = (overrides: Record<string, unknown>) => ({
    sourceType: "orders",
    cardinality: "many",
    description: "",
    cypherDirection: "out",
    cypherLabel: "REL",
    isReverse: false,
    dtoKey: overrides.name,
    ...overrides,
  });
  const relationships = [
    rel({ name: "account", targetType: "accounts", cypherLabel: "BELONGS_TO" }),
    rel({ name: "linkedOrders", targetType: "orders" }),
    rel({ name: "lines", targetType: "products", edgeFields: [{ name: "note", type: "string", required: true }] }),
    rel({ name: "invoices", targetType: "invoices" }),
  ];
  /** Links-only: no create/update; only the listed relationships may be linked. */
  const linksOnlyOrder = {
    ...orderEntity,
    relationships,
    linksOnly: true,
    writableFields: [],
    writableRelationships: ["account", "linkedOrders", "lines"],
    singleRelationships: ["account"],
  };
  /** Not links-only, with one relationship listed as single (an event's location). */
  const singleOrder = { ...orderEntity, relationships, singleRelationships: ["account"] };

  const LINKS_ONLY =
    'Records of type "orders" cannot be created, changed or deleted by the assistant; only their links can be changed.';

  const entityService = {
    createFromDTO: vi.fn(),
    restrictWrites: vi.fn(async (data: any) => data),
    patchFromDTO: vi.fn(),
    findRecordById: vi.fn(),
    addToRelationshipFromDTO: vi.fn(),
    removeFromRelationshipFromDTO: vi.fn(),
  };
  const registry = { get: vi.fn() };
  const catalog = { getEntityDetail: vi.fn(), getAccessibleTypes: vi.fn(() => ["orders"]) };
  const rbac = { can: vi.fn() };
  let svc: McpEntityWriteService;

  const payload = (res: { content: Array<{ text: string }> }) => JSON.parse(res.content[0].text);
  const add = (overrides: Record<string, unknown>) =>
    svc.addRelationship(
      {
        type: "orders",
        id: "o1",
        relationship: "linkedOrders",
        relatedType: "orders",
        relatedIds: ["o2"],
        ...overrides,
      },
      ctx,
    );

  beforeEach(() => {
    vi.clearAllMocks();
    entityService.patchFromDTO.mockResolvedValue({ data: { id: "o1", type: "orders" } });
    entityService.createFromDTO.mockResolvedValue({ data: { id: "new", type: "orders" } });
    entityService.addToRelationshipFromDTO.mockResolvedValue({ data: { id: "o1", type: "orders" } });
    entityService.findRecordById.mockResolvedValue({
      id: "o1",
      name: "Order 1",
      account: [{ id: "a1", name: "Acme" }],
      linkedOrders: [{ id: "o3", name: "Order 3" }],
      lines: [{ id: "p1", name: "Widget" }],
      linesEdgeProps: { p1: { note: "Two please" } },
    });
    registry.get.mockReturnValue(entityService);
    catalog.getEntityDetail.mockReturnValue(linksOnlyOrder);
    rbac.can.mockResolvedValue(true);
    svc = new McpEntityWriteService(registry as any, catalog as any, rbac as any);
  });

  it("mcp create and update refuse a links-only type", async () => {
    const created = await svc.createEntity({ type: "orders", attributes: {} }, ctx);
    const updated = await svc.updateEntity({ type: "orders", id: "o1", attributes: {} }, ctx);
    for (const res of [created, updated]) {
      expect(res.isError).toBe(true);
      expect(payload(res)).toMatchObject({ code: "links_only", message: LINKS_ONLY });
    }
    expect(entityService.createFromDTO).not.toHaveBeenCalled();
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship on a links-only type goes through patchFromDTO", async () => {
    const res = await add({});
    expect(res.isError).toBeUndefined();
    expect(entityService.patchFromDTO).toHaveBeenCalledTimes(1);
    expect(entityService.patchFromDTO).toHaveBeenCalledWith({
      data: {
        type: "orders",
        id: "o1",
        relationships: {
          linkedOrders: {
            data: [
              { type: "orders", id: "o3" },
              { type: "orders", id: "o2" },
            ],
          },
        },
      },
    });
    expect(entityService.addToRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship refuses a target record that cannot be read, before writing", async () => {
    const record = await entityService.findRecordById({ id: "o1" });
    entityService.findRecordById.mockImplementation(async ({ id }: { id: string }) => (id === "o1" ? record : null));
    const res = await add({ relatedIds: ["gone"] });
    expect(payload(res)).toMatchObject({ code: "not_found", message: "No orders record with id gone." });
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship refuses a target under another scope root than the record", async () => {
    const scoped = { ...linksOnlyOrder, scope: { rootType: "campaigns", rootLabel: "Campaign", path: [] } };
    catalog.getEntityDetail.mockReturnValue(scoped);
    const scopeGuard = {
      findRootId: vi.fn(async () => "camp-1"),
      isInScope: vi.fn(async ({ id }: { id: string }) => id !== "o9"),
    };
    svc = new McpEntityWriteService(registry as any, catalog as any, rbac as any, undefined, scopeGuard as any);

    const res = await add({ relatedIds: ["o9"] });
    expect(payload(res)).toMatchObject({
      code: "not_found",
      message: "No orders record with id o9 in the same campaigns record as orders o1.",
    });
    expect(scopeGuard.findRootId).toHaveBeenCalledWith({ type: "orders", id: "o1", userModuleIds: ctx.userModuleIds });
    expect(scopeGuard.isInScope).toHaveBeenCalledWith({
      type: "orders",
      id: "o9",
      ctx: { ...ctx, scopeId: "camp-1", scopeType: "campaigns" },
    });
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();

    const ok = await add({ relatedIds: ["o2"] });
    expect(ok.isError).toBeUndefined();
    expect(entityService.patchFromDTO).toHaveBeenCalledTimes(1);
  });

  it("mcp add_relationship refuses a relationship not listed on a links-only type", async () => {
    const res = await add({ relationship: "invoices", relatedType: "invoices" });
    expect(payload(res)).toMatchObject({
      code: "not_writable",
      message:
        'Relationship "invoices" on orders is not writable. Writable relationships: [account, linkedOrders, lines].',
    });
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship refuses a related type that is not the relationship's", async () => {
    const res = await add({ relatedType: "accounts" });
    expect(payload(res)).toMatchObject({
      code: "not_writable",
      message: 'Relationship "linkedOrders" on orders links orders records.',
    });
  });

  it("mcp add_relationship replaces on a single link", async () => {
    const res = await add({ relationship: "account", relatedType: "accounts", relatedIds: ["a2"] });
    expect(res.isError).toBeUndefined();
    expect(entityService.patchFromDTO).toHaveBeenCalledTimes(1);
    expect(entityService.patchFromDTO.mock.calls[0][0].data.relationships).toEqual({
      account: { data: [{ type: "accounts", id: "a2" }] },
    });

    const two = await add({ relationship: "account", relatedType: "accounts", relatedIds: ["a2", "a3"] });
    expect(payload(two)).toMatchObject({
      code: "single_link",
      message: 'Relationship "account" on orders holds a single record; link exactly one.',
    });
    expect(entityService.patchFromDTO).toHaveBeenCalledTimes(1);
  });

  it("mcp remove_relationship refuses a single link", async () => {
    const res = await svc.removeRelationship(
      { type: "orders", id: "o1", relationship: "account", relatedType: "accounts", relatedIds: ["a1"] },
      ctx,
    );
    expect(payload(res)).toMatchObject({
      code: "single_link",
      message:
        'Relationship "account" on orders holds a single record and cannot be cleared. Link a different record instead.',
    });
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
    expect(entityService.removeFromRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("mcp remove_relationship on a links-only type goes through patchFromDTO", async () => {
    const res = await svc.removeRelationship(
      { type: "orders", id: "o1", relationship: "linkedOrders", relatedType: "orders", relatedIds: ["o3"] },
      ctx,
    );
    expect(res.isError).toBeUndefined();
    expect(entityService.patchFromDTO.mock.calls[0][0].data.relationships).toEqual({ linkedOrders: { data: [] } });
    expect(entityService.removeFromRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship on a single relationship of a non-links-only type goes through patchFromDTO", async () => {
    catalog.getEntityDetail.mockReturnValue(singleOrder);
    const res = await add({ relationship: "account", relatedType: "accounts", relatedIds: ["a2"] });
    expect(res.isError).toBeUndefined();
    expect(entityService.patchFromDTO.mock.calls[0][0].data.relationships).toEqual({
      account: { data: [{ type: "accounts", id: "a2" }] },
    });
    expect(entityService.addToRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship refuses an already-linked record, a duplicate id and a self link on a links-only type", async () => {
    expect(payload(await add({ relatedIds: ["o3"] }))).toMatchObject({
      code: "not_writable",
      message: "Already linked: Order 3",
    });
    expect(payload(await add({ relatedIds: ["o2", "o2"] }))).toMatchObject({
      code: "not_writable",
      message: "targetIds lists the same record more than once.",
    });
    expect(payload(await add({ relatedIds: ["o1"] }))).toMatchObject({
      code: "not_writable",
      message: "A record cannot be linked to itself.",
    });
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();
  });

  it("mcp create refuses two ids on a single link", async () => {
    catalog.getEntityDetail.mockReturnValue(singleOrder);
    const res = await svc.createEntity(
      {
        type: "orders",
        attributes: { name: "N" },
        relationships: {
          account: {
            data: [
              { type: "accounts", id: "a1" },
              { type: "accounts", id: "a2" },
            ],
          },
        },
      },
      ctx,
    );
    expect(payload(res)).toMatchObject({
      code: "single_link",
      message: 'Relationship "account" on orders holds a single record; link exactly one.',
    });
    expect(entityService.createFromDTO).not.toHaveBeenCalled();
  });

  it("mcp add_relationship requires required edge fields on a links-only type", async () => {
    const schema = svc.buildTools(ctx as any).find((t) => t.name === "add_relationship")!.inputSchema as any;
    expect(Object.keys(schema.properties)).toContain("edgeFields");
    expect(schema.required).not.toContain("edgeFields");

    const missing = await add({ relationship: "lines", relatedType: "products", relatedIds: ["p2"] });
    expect(payload(missing)).toMatchObject({
      code: "not_writable",
      message: 'Relationship "lines" needs "note" for every record linked.',
    });

    const res = await add({
      relationship: "lines",
      relatedType: "products",
      relatedIds: ["p2"],
      edgeFields: [{ note: "One" }],
    });
    expect(res.isError).toBeUndefined();
    expect(entityService.patchFromDTO.mock.calls[0][0].data.relationships.lines.data).toEqual([
      { type: "products", id: "p1", meta: { note: "Two please" } },
      { type: "products", id: "p2", meta: { note: "One" } },
    ]);
  });

  it("a type that is not links-only keeps today's add_relationship path", async () => {
    catalog.getEntityDetail.mockReturnValue(singleOrder);
    const res = await add({});
    expect(res.isError).toBeUndefined();
    expect(entityService.addToRelationshipFromDTO).toHaveBeenCalledWith({
      id: "o1",
      relationship: "linkedOrders",
      data: [{ type: "orders", id: "o2" }],
    });
    expect(entityService.patchFromDTO).not.toHaveBeenCalled();

    // and no edgeFields in the schema when no links-only or single relationship carries edge fields
    catalog.getEntityDetail.mockReturnValue(orderEntity);
    const schema = svc.buildTools(ctx as any).find((t) => t.name === "add_relationship")!.inputSchema as any;
    expect(Object.keys(schema.properties)).not.toContain("edgeFields");
  });
});

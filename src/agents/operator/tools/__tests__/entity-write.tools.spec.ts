import { createHash } from "node:crypto";
import type { Mocked } from "vitest";
import { describe, expect, it, vi } from "vitest";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";
import type { JsonApiDTOData } from "../../../../core/neo4j/abstracts/abstract.service";
import { OPERATOR_RICHTEXT_LINKS_HINT } from "../../../graph/services/richtext.write";
import type { ToolCallRecord } from "../../../graph/tools/tool.factory";
import type { MentionLinkResolver } from "../../services/mention-link.resolver";
import { EntityWriteTools } from "../entity-write.tools";

/** The part of MentionLinkResolver the write tools call. */
type ResolverDouble = Pick<MentionLinkResolver, "refsOf" | "resolveFields" | "fixUpPending">;

const npc = {
  type: "npcs",
  labelName: "Npc",
  nodeName: "npc",
  moduleId: "m-npc",
  description: "An npc.",
  writable: true,
  fields: [
    { name: "name", type: "string", description: "Name.", filterable: true, sortable: true },
    { name: "description", type: "string", description: "Notes.", filterable: false, sortable: false },
  ],
  relationships: [],
  scope: {
    rootType: "campaigns",
    rootLabel: "Campaign",
    path: [
      {
        key: "campaign",
        dtoKey: "campaign",
        cypherLabel: "PART_OF",
        cypherDirection: "out",
        targetLabel: "Campaign",
        targetType: "campaigns",
      },
    ],
  },
  // The undescribed owner relationship the host app's own clients fill with the
  // current user on create; the catalog compiles it from the full descriptor.
  owner: { key: "owner", dtoKey: "owner", type: "users" },
} as any;

const readOnly = { ...npc, type: "sessions", writable: false };
const ctx = { companyId: "c", userId: "u", userModuleIds: ["m-npc"], scopeId: "camp-1", scopeType: "campaigns" };

/** The permission service every test that writes passes: the user may do anything. */
const ALLOW_ALL = { can: async () => true } as any;

/** Same entity, plus the two relationships the proposal hooks have to resolve. */
const npcRelated = {
  ...npc,
  relationships: [
    {
      name: "campaign",
      dtoKey: "campaign",
      sourceType: "npcs",
      targetType: "campaigns",
      cardinality: "one",
      description: "Scope.",
      cypherDirection: "out",
      cypherLabel: "PART_OF",
      isReverse: false,
    },
    {
      name: "related",
      dtoKey: "related",
      sourceType: "npcs",
      targetType: "npcs",
      cardinality: "many",
      description: "Related npcs.",
      cypherDirection: "out",
      cypherLabel: "RELATED_TO",
      isReverse: false,
    },
  ],
} as any;

// Real-shaped uuids: the summaries and proposals must never echo one back.
const MARCUS = "c81d6ac7-1111-4b0e-9f11-0000000000a1";
const ZOE = "042ec319-2222-4b0e-9f11-0000000000a2";
const BOB = "7f3a91de-3333-4b0e-9f11-0000000000a3";
const GHOST = "deadbeef-4444-4b0e-9f11-0000000000a4";

const NAMES: Record<string, string> = { [MARCUS]: "Marcus", [ZOE]: "Zoe", [BOB]: "Bob" };

/** Catalog + registry + scope guard wired so every known id resolves to its name. */
function buildResolvingTools(options: { inScope?: (id: string) => boolean } = {}) {
  const inScope = options.inScope ?? (() => true);
  const catalog = {
    getAllChatEnabledEntities: () => [npcRelated],
    getEntityDetail: (type: string) => (type === "npcs" ? npcRelated : null),
  };
  const findRecordById = vi.fn(async ({ id }: { id: string }) => (NAMES[id] ? { id, name: NAMES[id] } : null));
  const registry = { get: (type: string) => (type === "npcs" ? { findRecordById } : undefined) };
  const scopeGuard = { isInScope: vi.fn(async ({ id }: { id: string }) => inScope(id)) };

  const definitions = new EntityWriteTools(catalog as any, registry as any, scopeGuard as any).buildDefinitions(
    ctx as any,
    [],
  );
  const byName = new Map(definitions.map((definition) => [definition.tool.name, definition]));
  return { definitions, byName, findRecordById, scopeGuard };
}

const UUID_LIKE = /[0-9a-f]{8}-[0-9a-f]{4}/i;

const relationship = (overrides: Record<string, unknown>) => ({
  sourceType: "npcs",
  cardinality: "many",
  description: "A relationship.",
  cypherDirection: "out",
  cypherLabel: "REL",
  isReverse: false,
  // The catalog compiles `dtoKey` for every relationship: the descriptor's own
  // override, or the name when it declares none.
  dtoKey: overrides.name,
  ...overrides,
});

/**
 * The object form of `chat.writable`: `tldr` is described (the assistant may READ
 * it) but system-generated, and `related` is the read-only polymorphic traversal.
 * Neither may be written.
 */
const npcLimited = {
  ...npc,
  fields: [
    ...npc.fields,
    { name: "tldr", type: "string", description: "Generated one-liner.", filterable: false, sortable: false },
  ],
  relationships: [
    relationship({ name: "campaign", targetType: "campaigns", cardinality: "one", cypherLabel: "PART_OF" }),
    relationship({ name: "scenes", targetType: "scenes", cypherLabel: "APPEARS_IN" }),
    relationship({ name: "related", targetType: "npcs", cypherLabel: "RELATES_TO" }),
  ],
  writableFields: ["name", "description"],
  writableRelationships: ["scenes"],
} as any;

/** The legacy `chat.writable: true`: the same entity with no allow-lists at all. */
const npcLegacy = {
  ...npcLimited,
  writableFields: undefined,
  writableRelationships: undefined,
} as any;

/** Catalog + service doubles for one entity, with every write recorded. */
function buildTools(entity: any, permissions: any = ALLOW_ALL) {
  const service = {
    create: vi.fn(async () => undefined),
    patch: vi.fn(async () => undefined),
    createFromDTO: vi.fn(async (_params: { data: JsonApiDTOData }) => undefined),
    restrictWrites: vi.fn(async (data: any) => data),
    patchFromDTO: vi.fn(async (_params: { data: JsonApiDTOData }) => undefined),
    delete: vi.fn(async () => undefined),
    addToRelationshipFromDTO: vi.fn(async () => undefined),
    removeFromRelationshipFromDTO: vi.fn(async () => undefined),
    findRecordById: vi.fn(async ({ id }: { id: string }) => ({ id, name: NAMES[id] ?? "Someone" })),
  };
  const catalog = {
    getAllChatEnabledEntities: () => [entity],
    getEntityDetail: (type: string) => (type === entity.type ? entity : null),
  };
  const tools = new EntityWriteTools(
    catalog as any,
    { get: () => service } as any,
    { isInScope: async () => true } as any,
    undefined,
    undefined,
    undefined,
    undefined,
    permissions,
  );
  const byName = new Map(tools.buildDefinitions(ctx as any, []).map((d) => [d.tool.name, d]));
  return { tools, service, byName };
}

/** Every write the doubles could have received, so "nothing was written" is checkable. */
const writeCalls = (service: any) =>
  [
    service.create,
    service.patch,
    service.createFromDTO,
    service.patchFromDTO,
    service.delete,
    service.addToRelationshipFromDTO,
    service.removeFromRelationshipFromDTO,
  ].reduce((total, mock) => total + mock.mock.calls.length, 0);

/** The relationships every npcs create carries from the run itself, never from the model. */
const RUN_RELATIONSHIPS = {
  campaign: { data: { type: "campaigns", id: "camp-1" } },
  owner: { data: { type: "users", id: "u" } },
};

describe("EntityWriteTools — chat.writable allow-lists", () => {
  const FIELD_ERROR = 'Field "tldr" on npcs is not writable. Writable fields: [name, description].';
  const RELATIONSHIP_ERROR = 'Relationship "related" on npcs is not writable. Writable relationships: [scenes].';

  it("refuses to create with a field outside the writable list", async () => {
    const { tools, service } = buildTools(npcLimited);
    const result: any = await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus", tldr: "A guard." } },
      ctx as any,
      [],
    );

    expect(result.error).toBe(FIELD_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to update a field outside the writable list", async () => {
    const { tools, service } = buildTools(npcLimited);
    const result: any = await tools.updateEntity(
      { type: "npcs", id: MARCUS, fields: { tldr: "A guard." } },
      ctx as any,
      [],
    );

    expect(result.error).toBe(FIELD_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to create with a relationship outside the writable list", async () => {
    const { tools, service } = buildTools(npcLimited);
    const result: any = await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus" }, relationships: { related: ZOE } },
      ctx as any,
      [],
    );

    expect(result.error).toBe(RELATIONSHIP_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to link a relationship outside the writable list", async () => {
    const { tools, service } = buildTools(npcLimited);
    const result: any = await tools.linkEntities(
      { type: "npcs", id: MARCUS, relationship: "related", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(result.error).toBe(RELATIONSHIP_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to unlink a relationship outside the writable list", async () => {
    const { tools, service } = buildTools(npcLimited);
    const result: any = await tools.unlinkEntities(
      { type: "npcs", id: MARCUS, relationship: "related", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(result.error).toBe(RELATIONSHIP_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("writes a listed field and a listed relationship", async () => {
    const { tools, service } = buildTools(npcLimited);

    const created: any = await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus", description: "A guard." }, relationships: { scenes: ZOE } },
      ctx as any,
      [],
    );
    const linked: any = await tools.linkEntities(
      { type: "npcs", id: MARCUS, relationship: "scenes", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(created.created).toBe(true);
    expect(service.createFromDTO).toHaveBeenCalledWith({
      data: {
        type: "npcs",
        id: expect.any(String),
        attributes: { name: "Marcus", description: "A guard." },
        relationships: { scenes: { data: [{ type: "scenes", id: ZOE }] }, ...RUN_RELATIONSHIPS },
      },
    });
    expect(service.create).not.toHaveBeenCalled();
    expect(linked.linked).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledWith({
      data: { type: "npcs", id: MARCUS, relationships: { scenes: { data: [{ type: "scenes", id: ZOE }] } } },
    });
    expect(service.addToRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("leaves the legacy chat.writable: true unchanged — every field and forward relationship", async () => {
    const { tools, service } = buildTools(npcLegacy);

    const created: any = await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus", tldr: "A guard." }, relationships: { related: ZOE } },
      ctx as any,
      [],
    );

    expect(created.created).toBe(true);
    expect(service.createFromDTO).toHaveBeenCalledWith({
      data: {
        type: "npcs",
        id: expect.any(String),
        attributes: { name: "Marcus", tldr: "A guard." },
        relationships: { related: { data: [{ type: "npcs", id: ZOE }] }, ...RUN_RELATIONSHIPS },
      },
    });
  });

  it("still refuses the scope relationship under the legacy form", async () => {
    const { tools, service } = buildTools(npcLegacy);
    const result: any = await tools.linkEntities(
      { type: "npcs", id: MARCUS, relationship: "campaign", targetIds: ["camp-2"] },
      ctx as any,
      [],
    );

    expect(result.error).toBe('Relationship "campaign" on npcs cannot be changed.');
    expect(writeCalls(service)).toBe(0);
  });
});

/**
 * Every write goes through the SAME `*FromDTO` entry point a controller uses, so
 * the host application's overrides (ownership check, summariser scheduling) and
 * its `contextKey` relationships fire. Calling the plain `create`/`patch` wrote a
 * record the app's own read query could not see, and the tool answered the model
 * `not found` for a record that existed.
 */
describe("EntityWriteTools — the DTO write path", () => {
  /** Same entity, with the descriptor's `dtoKey` differing from the catalog name. */
  const npcAliased = {
    ...npcLimited,
    relationships: [
      relationship({ name: "campaign", targetType: "campaigns", cardinality: "one", cypherLabel: "PART_OF" }),
      relationship({ name: "scenes", dtoKey: "scene-list", targetType: "scenes", cypherLabel: "APPEARS_IN" }),
      relationship({ name: "related", targetType: "npcs", cypherLabel: "RELATES_TO" }),
    ],
    scope: {
      rootType: "campaigns",
      rootLabel: "Campaign",
      path: [
        {
          key: "campaign",
          dtoKey: "campaigns",
          cypherLabel: "PART_OF",
          cypherDirection: "out",
          targetLabel: "Campaign",
          targetType: "campaigns",
        },
      ],
    },
  } as any;

  it("creates through createFromDTO, never through create", async () => {
    const { tools, service } = buildTools(npcLimited);

    await tools.createEntity({ type: "npcs", fields: { name: "Marcus" } }, ctx as any, []);

    expect(service.createFromDTO).toHaveBeenCalledTimes(1);
    expect(service.create).not.toHaveBeenCalled();
  });

  it("sets the owner relationship from the run's user", async () => {
    const { tools, service } = buildTools(npcLimited);

    await tools.createEntity({ type: "npcs", fields: { name: "Marcus" } }, ctx as any, []);

    expect(service.createFromDTO.mock.calls[0][0].data.relationships.owner).toEqual({
      data: { type: "users", id: "u" },
    });
  });

  it("omits the owner relationship when the catalogued entity declares none", async () => {
    const { tools, service } = buildTools({ ...npcLimited, owner: undefined });

    await tools.createEntity({ type: "npcs", fields: { name: "Marcus" } }, ctx as any, []);

    expect(service.createFromDTO.mock.calls[0][0].data.relationships).not.toHaveProperty("owner");
  });

  it("pins the record to the run's scope under the hop's dtoKey and targetType", async () => {
    const { tools, service } = buildTools(npcAliased);

    await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus" }, relationships: { campaign: "camp-999" } },
      ctx as any,
      [],
    );

    const { relationships } = service.createFromDTO.mock.calls[0][0].data;
    expect(relationships.campaigns).toEqual({ data: { type: "campaigns", id: "camp-1" } });
    expect(relationships).not.toHaveProperty("campaign");
  });

  it("sends a relationship under its dtoKey, not its catalog name", async () => {
    const { tools, service } = buildTools(npcAliased);

    await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus" }, relationships: { scenes: ZOE } },
      ctx as any,
      [],
    );

    const { relationships } = service.createFromDTO.mock.calls[0][0].data;
    expect(relationships["scene-list"]).toEqual({ data: [{ type: "scenes", id: ZOE }] });
    expect(relationships).not.toHaveProperty("scenes");
  });

  it("updates through patchFromDTO with attributes only — never a PUT", async () => {
    const { tools, service } = buildTools(npcLimited);

    const updated: any = await tools.updateEntity(
      { type: "npcs", id: MARCUS, fields: { description: "A guard." } },
      ctx as any,
      [],
    );

    expect(updated.updated).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledWith({
      data: { type: "npcs", id: MARCUS, attributes: { description: "A guard." } },
    });
    expect(service.patch).not.toHaveBeenCalled();
  });

  it("repoints a to-one relationship through patchFromDTO, under its dtoKey", async () => {
    const npcToOne = {
      ...npcLimited,
      relationships: [
        relationship({ name: "campaign", targetType: "campaigns", cardinality: "one", cypherLabel: "PART_OF" }),
        relationship({
          name: "faction",
          dtoKey: "factions",
          targetType: "factions",
          cardinality: "one",
          cypherLabel: "BELONGS_TO",
        }),
      ],
      writableRelationships: ["faction"],
    } as any;
    const { tools, service } = buildTools(npcToOne);

    const linked: any = await tools.linkEntities(
      { type: "npcs", id: MARCUS, relationship: "faction", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(linked.linked).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledWith({
      data: {
        type: "npcs",
        id: MARCUS,
        relationships: { factions: { data: { type: "factions", id: ZOE } } },
      },
    });
    expect(service.patch).not.toHaveBeenCalled();
  });
});

describe("EntityWriteTools — the validate hook", () => {
  it("gives every write tool a validate hook", () => {
    const { byName } = buildTools(npcLimited);
    for (const definition of byName.values()) expect(typeof definition.validate).toBe("function");
  });

  it("returns the same error the execution path returns, without writing", async () => {
    const { tools, service, byName } = buildTools(npcLimited);

    const executed: any = await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus", tldr: "A guard." } },
      ctx as any,
      [],
    );
    const validated = await byName.get("create_entity")!.validate!({
      type: "npcs",
      fields: { name: "Marcus", tldr: "A guard." },
    });

    expect(validated).toBe(executed.error);
    expect(writeCalls(service)).toBe(0);
  });

  it("rejects an unwritable relationship on link and unlink before any approval", async () => {
    const { byName, service } = buildTools(npcLimited);
    const args = { type: "npcs", id: MARCUS, relationship: "related", targetIds: [ZOE] };

    await expect(byName.get("link_entities")!.validate!(args)).resolves.toBe(
      'Relationship "related" on npcs is not writable. Writable relationships: [scenes].',
    );
    await expect(byName.get("unlink_entities")!.validate!(args)).resolves.toBe(
      'Relationship "related" on npcs is not writable. Writable relationships: [scenes].',
    );
    expect(writeCalls(service)).toBe(0);
  });

  it("enforces the to-one link rules, which only the execution path used to catch", async () => {
    const { byName } = buildTools(npcLimited);

    await expect(
      byName.get("unlink_entities")!.validate!({
        type: "npcs",
        id: MARCUS,
        relationship: "campaign",
        targetIds: ["camp-1"],
      }),
    ).resolves.toBe('Relationship "campaign" on npcs cannot be changed.');
    await expect(
      byName.get("link_entities")!.validate!({ type: "npcs", id: MARCUS, relationship: "scenes", targetIds: [] }),
    ).resolves.toBe("targetIds must contain at least one id.");
  });

  it("rejects an out-of-scope id before the user is asked to approve anything", async () => {
    const catalog = {
      getAllChatEnabledEntities: () => [npcLimited],
      getEntityDetail: () => npcLimited,
    };
    const definitions = new EntityWriteTools(
      catalog as any,
      { get: () => ({ patch: vi.fn() }) } as any,
      { isInScope: async () => false } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      ALLOW_ALL,
    ).buildDefinitions(ctx as any, []);
    const byName = new Map(definitions.map((definition) => [definition.tool.name, definition]));

    await expect(
      byName.get("update_entity")!.validate!({ type: "npcs", id: MARCUS, fields: { name: "x" } }),
    ).resolves.toMatch(/not found/i);
  });

  it("returns null and writes nothing for a valid call", async () => {
    const { byName, service } = buildTools(npcLimited);

    await expect(
      byName.get("create_entity")!.validate!({ type: "npcs", fields: { name: "Marcus" } }),
    ).resolves.toBeNull();
    await expect(
      byName.get("update_entity")!.validate!({ type: "npcs", id: MARCUS, fields: { description: "x" } }),
    ).resolves.toBeNull();
    await expect(byName.get("delete_entity")!.validate!({ type: "npcs", id: MARCUS })).resolves.toBeNull();
    await expect(
      byName.get("link_entities")!.validate!({ type: "npcs", id: MARCUS, relationship: "scenes", targetIds: [ZOE] }),
    ).resolves.toBeNull();
    expect(writeCalls(service)).toBe(0);
  });

  it("accepts an HH:mm value for a time field and refuses any other shape", async () => {
    const npcWithTime = {
      ...npcLimited,
      fields: [
        ...npcLimited.fields,
        { name: "wakeAt", type: "time", description: "Wake-up time.", filterable: true, sortable: true },
      ],
      writableFields: ["name", "description", "wakeAt"],
    } as any;
    const { byName, service } = buildTools(npcWithTime);
    const validate = (wakeAt: unknown) =>
      byName.get("create_entity")!.validate!({ type: "npcs", fields: { name: "Marcus", wakeAt } });

    await expect(validate("09:30")).resolves.toBeNull();
    await expect(validate("23:59")).resolves.toBeNull();
    await expect(validate(null)).resolves.toBeNull();
    for (const wrong of ["24:00", "9:30", "09:30:00", "09:60", "2026-05-11T09:30:00Z", 930]) {
      await expect(validate(wrong)).resolves.toBe('Field "wakeAt" on npcs expects time.');
    }
    expect(writeCalls(service)).toBe(0);
  });

  it("does not throw on args the model malformed — they are not zod-validated yet", async () => {
    const { byName } = buildTools(npcLimited);

    await expect(byName.get("create_entity")!.validate!({ type: "npcs" })).resolves.toBeNull();
    await expect(byName.get("link_entities")!.validate!({ type: "npcs" })).resolves.toMatch(/not available on npcs/);
  });
});

describe("EntityWriteTools", () => {
  it("builds no tools when no catalogued type is writable", () => {
    const catalog = { getAllChatEnabledEntities: () => [readOnly] };
    const tools = new EntityWriteTools(catalog as any, {} as any, {} as any).buildDefinitions(ctx as any, []);
    expect(tools).toEqual([]);
  });

  it("marks every write tool destructive and gives it a summary", () => {
    const catalog = { getAllChatEnabledEntities: () => [npc] };
    const definitions = new EntityWriteTools(catalog as any, {} as any, {} as any).buildDefinitions(ctx as any, []);

    expect(definitions.map((d) => d.tool.name).sort()).toEqual([
      "create_entity",
      "delete_entity",
      "link_entities",
      "unlink_entities",
      "update_entity",
    ]);
    for (const definition of definitions) {
      expect(definition.destructive).toBe(true);
      expect(typeof definition.summarise).toBe("function");
    }
  });

  it("injects the scope relationship on create so another campaign is unreachable", async () => {
    const createFromDTO = vi.fn().mockResolvedValue(undefined);
    const catalog = { getAllChatEnabledEntities: () => [npc], getEntityDetail: () => npc };
    const registry = { get: () => ({ createFromDTO, restrictWrites: async (data: any) => data }) };
    const tools = new EntityWriteTools(
      catalog as any,
      registry as any,
      { isInScope: async () => true } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      ALLOW_ALL,
    );

    await tools.createEntity(
      { type: "npcs", fields: { name: "New" }, relationships: { campaign: "camp-999" } },
      ctx as any,
      [],
    );

    expect(createFromDTO.mock.calls[0][0].data.relationships.campaign).toEqual({
      data: { type: "campaigns", id: "camp-1" },
    });
  });

  it("rejects a field that is not on the catalogued entity", async () => {
    const createFromDTO = vi.fn();
    const catalog = { getAllChatEnabledEntities: () => [npc], getEntityDetail: () => npc };
    const tools = new EntityWriteTools(
      catalog as any,
      { get: () => ({ createFromDTO }) } as any,
      {
        isInScope: async () => true,
      } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      ALLOW_ALL,
    );

    const result: any = await tools.createEntity({ type: "npcs", fields: { nickname: "x" } }, ctx as any, []);

    expect(result.error).toMatch(/nickname/);
    expect(createFromDTO).not.toHaveBeenCalled();
  });

  it("refuses to update a record outside the scope", async () => {
    const patchFromDTO = vi.fn();
    const catalog = { getAllChatEnabledEntities: () => [npc], getEntityDetail: () => npc };
    const tools = new EntityWriteTools(
      catalog as any,
      { get: () => ({ patchFromDTO }) } as any,
      {
        isInScope: async () => false,
      } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      ALLOW_ALL,
    );

    const result: any = await tools.updateEntity({ type: "npcs", id: "other", fields: { name: "x" } }, ctx as any, []);

    expect(result.error).toMatch(/not found/i);
    expect(patchFromDTO).not.toHaveBeenCalled();
  });

  describe("approval summaries name every referenced record", () => {
    it("gives every write tool a present hook alongside its summary", () => {
      const { definitions } = buildResolvingTools();
      for (const definition of definitions) {
        expect(typeof definition.summarise).toBe("function");
        expect(typeof definition.present).toBe("function");
      }
    });

    it("create names the new record from its own fields", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("create_entity")!.summarise!({
        type: "npcs",
        fields: { name: "Marcus" },
      });
      expect(summary).toBe('Create a new npcs record named "Marcus".');
    });

    it("create without a name field falls back to the bare sentence", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("create_entity")!.summarise!({ type: "npcs", fields: { description: "x" } });
      expect(summary).toBe("Create a new npcs record.");
    });

    it("update names the target record and lists the changed fields", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("update_entity")!.summarise!({
        type: "npcs",
        id: MARCUS,
        fields: { description: "New notes.", tldr: "Guard." },
      });
      expect(summary).toBe('Update the npcs record "Marcus" (description, tldr).');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("delete names the target record", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("delete_entity")!.summarise!({ type: "npcs", id: MARCUS });
      expect(summary).toBe('Delete the npcs record "Marcus".');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("link names both the target and every related record", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("link_entities")!.summarise!({
        type: "npcs",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE, BOB],
      });
      expect(summary).toBe('Link "Zoe", "Bob" to the "related" relationship of the npcs record "Marcus".');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("unlink reads from, not to", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("unlink_entities")!.summarise!({
        type: "npcs",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE],
      });
      expect(summary).toBe('Unlink "Zoe" from the "related" relationship of the npcs record "Marcus".');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("labels an id that does not exist (not found) rather than echoing it", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("delete_entity")!.summarise!({ type: "npcs", id: GHOST });
      expect(summary).toBe("Delete the npcs record (not found).");
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("labels an out-of-scope id (not found) so no cross-scope name leaks", async () => {
      const { byName, findRecordById } = buildResolvingTools({ inScope: () => false });
      const summary = await byName.get("update_entity")!.summarise!({
        type: "npcs",
        id: MARCUS,
        fields: { name: "x" },
      });
      expect(summary).toBe("Update the npcs record (not found) (name).");
      expect(summary).not.toMatch(UUID_LIKE);
      // the record is never read: the scope guard rejects first
      expect(findRecordById).not.toHaveBeenCalled();
    });
  });

  describe("approval proposals resolve names and hide the scope", () => {
    it("create marks only writable string fields editable", async () => {
      const catalog = {
        getAllChatEnabledEntities: () => [npcLimited],
        getEntityDetail: (type: string) => (type === "npcs" ? npcLimited : null),
      };
      const definitions = new EntityWriteTools(
        catalog as any,
        { get: () => undefined } as any,
        { isInScope: async () => true } as any,
      ).buildDefinitions(ctx as any, []);
      const create = definitions.find((d) => d.tool.name === "create_entity")!;

      const proposal: any = await create.present!({
        type: "npcs",
        fields: { name: "Marcus", description: 7, tldr: "Generated.", unknown: "x" },
      });

      expect(proposal.editable).toEqual({ name: "text" });
    });

    it("create resolves relationships and strips the scope relationship", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("create_entity")!.present!({
        type: "npcs",
        fields: { name: "Marcus", description: "A guard." },
        relationships: { campaign: "camp-1", related: ZOE },
      });

      expect(proposal).toEqual({
        type: "npcs",
        attributes: { name: "Marcus", description: "A guard." },
        relationships: { related: [{ id: ZOE, type: "npcs", label: "Zoe" }] },
        editable: { name: "text", description: "text" },
      });
    });

    it("create accepts an array of ids for one relationship", async () => {
      const { byName } = buildResolvingTools();
      const proposal: any = await byName.get("create_entity")!.present!({
        type: "npcs",
        fields: { name: "Marcus" },
        relationships: { related: [ZOE, BOB] },
      });

      expect(proposal.relationships.related).toEqual([
        { id: ZOE, type: "npcs", label: "Zoe" },
        { id: BOB, type: "npcs", label: "Bob" },
      ]);
    });

    it("create omits relationships entirely when only the scope was supplied", async () => {
      const { byName } = buildResolvingTools();
      const proposal: any = await byName.get("create_entity")!.present!({
        type: "npcs",
        fields: { name: "Marcus" },
        relationships: { campaign: "camp-1" },
      });

      expect(proposal).toEqual({ type: "npcs", attributes: { name: "Marcus" }, editable: { name: "text" } });
    });

    it("update carries the resolved target and the raw attributes", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("update_entity")!.present!({
        type: "npcs",
        id: MARCUS,
        fields: { description: "New notes." },
      });

      expect(proposal).toEqual({
        type: "npcs",
        target: { id: MARCUS, type: "npcs", label: "Marcus" },
        attributes: { description: "New notes." },
      });
    });

    it("delete carries the resolved target only", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("delete_entity")!.present!({ type: "npcs", id: MARCUS });

      expect(proposal).toEqual({ type: "npcs", target: { id: MARCUS, type: "npcs", label: "Marcus" } });
    });

    it("link carries the relationship name and the resolved targets", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("link_entities")!.present!({
        type: "npcs",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE, BOB],
      });

      expect(proposal).toEqual({
        type: "npcs",
        target: { id: MARCUS, type: "npcs", label: "Marcus" },
        relationship: "related",
        targets: [
          { id: ZOE, type: "npcs", label: "Zoe" },
          { id: BOB, type: "npcs", label: "Bob" },
        ],
      });
    });

    it("labels an unresolvable reference (not found) and keeps the id for keys only", async () => {
      const { byName } = buildResolvingTools();
      const proposal: any = await byName.get("link_entities")!.present!({
        type: "npcs",
        id: GHOST,
        relationship: "related",
        targetIds: [GHOST],
      });

      expect(proposal.target).toEqual({ id: GHOST, type: "npcs", label: "(not found)" });
      expect(proposal.targets).toEqual([{ id: GHOST, type: "npcs", label: "(not found)" }]);
    });

    it("prefers the catalog summary over the record name", async () => {
      const catalog = {
        getAllChatEnabledEntities: () => [npcRelated],
        getEntityDetail: () => ({ ...npcRelated, summary: (data: any) => `${data.name} the Guard` }),
      };
      const registry = { get: () => ({ findRecordById: async () => ({ id: MARCUS, name: "Marcus" }) }) };
      const definitions = new EntityWriteTools(
        catalog as any,
        registry as any,
        {
          isInScope: async () => true,
        } as any,
      ).buildDefinitions(ctx as any, []);
      const byName = new Map(definitions.map((definition) => [definition.tool.name, definition]));

      const summary = await byName.get("delete_entity")!.summarise!({ type: "npcs", id: MARCUS });
      expect(summary).toBe('Delete the npcs record "Marcus the Guard".');
    });

    it("never throws when the record read fails — the label degrades instead", async () => {
      const catalog = {
        getAllChatEnabledEntities: () => [npcRelated],
        getEntityDetail: () => npcRelated,
      };
      const registry = {
        get: () => ({
          findRecordById: async () => {
            throw new Error("neo4j down");
          },
        }),
      };
      const definitions = new EntityWriteTools(
        catalog as any,
        registry as any,
        {
          isInScope: async () => true,
        } as any,
      ).buildDefinitions(ctx as any, []);
      const byName = new Map(definitions.map((definition) => [definition.tool.name, definition]));

      await expect(byName.get("delete_entity")!.summarise!({ type: "npcs", id: MARCUS })).resolves.toBe(
        "Delete the npcs record (not found).",
      );
    });
  });
});

/**
 * A richtext field is READ as markdown (ToolFieldFormatterService renders the
 * stored BlockNote document), so the model writes markdown back. Storing that
 * prose verbatim leaves a record the frontend cannot render at all, so the write
 * path converts it to a BlockNote document. The approval card keeps the markdown.
 */
describe("EntityWriteTools — richtext fields", () => {
  const npcRichtext = {
    ...npc,
    fields: [
      { name: "name", type: "string", description: "Name.", filterable: true, sortable: true },
      {
        name: "description",
        type: "string",
        description: "Notes.",
        filterable: false,
        sortable: false,
        kind: { type: "richtext" },
      },
    ],
  } as any;

  function buildRichtextTools(
    options: {
      withConverter?: boolean;
      resolver?: Mocked<ResolverDouble>;
      recorder?: ToolCallRecord[];
      ctx?: Record<string, unknown>;
    } = {},
  ) {
    const withConverter = options.withConverter ?? true;
    const service = {
      createFromDTO: vi.fn(async (_params: { data: JsonApiDTOData }) => undefined),
      restrictWrites: vi.fn(async (data: any) => data),
      patchFromDTO: vi.fn(async (_params: { data: JsonApiDTOData }) => undefined),
      findRecordById: vi.fn(async ({ id }: { id: string }) => ({ id, name: NAMES[id] ?? "Someone" })),
    };
    const catalog = {
      getAllChatEnabledEntities: () => [npcRichtext],
      getEntityDetail: (type: string) => (type === "npcs" ? npcRichtext : null),
    };
    const tools = new EntityWriteTools(
      catalog as any,
      { get: () => service } as any,
      { isInScope: async () => true } as any,
      undefined,
      withConverter ? new BlockNoteService() : undefined,
      options.resolver as unknown as MentionLinkResolver | undefined,
      undefined,
      ALLOW_ALL,
    );
    const runCtx = options.ctx ?? ctx;
    const recorder = options.recorder ?? [];
    const byName = new Map(tools.buildDefinitions(runCtx as any, recorder).map((d) => [d.tool.name, d]));
    return { tools, service, byName, recorder, runCtx };
  }

  it("create converts the markdown of a richtext field into a stored BlockNote document", async () => {
    const { tools, service } = buildRichtextTools();
    await tools.createEntity(
      { type: "npcs", fields: { name: "Marcus", description: "# Title\n\nA paragraph." } },
      ctx as any,
      [],
    );

    const attributes = service.createFromDTO.mock.calls[0][0].data.attributes;
    const nodes = JSON.parse(attributes.description);
    expect(nodes.map((node: any) => node.type)).toEqual(["heading", "paragraph"]);
    // Not a richtext field: the markdown-looking name is stored verbatim.
    expect(attributes.name).toBe("Marcus");
  });

  it("update converts the markdown of a richtext field into a stored BlockNote document", async () => {
    const { tools, service } = buildRichtextTools();
    await tools.updateEntity(
      { type: "npcs", id: MARCUS, fields: { name: "# Marcus", description: "A paragraph." } },
      ctx as any,
      [],
    );

    const attributes = service.patchFromDTO.mock.calls[0][0].data.attributes;
    expect(JSON.parse(attributes.description)).toMatchObject([
      { type: "paragraph", content: [{ type: "text", text: "A paragraph." }] },
    ]);
    expect(attributes.name).toBe("# Marcus");
  });

  it("leaves a value that already is a stored BlockNote document untouched", async () => {
    const { tools, service } = buildRichtextTools();
    const document = JSON.stringify([
      {
        id: "b1",
        type: "paragraph",
        props: {},
        content: [{ type: "text", text: "Stored.", styles: {} }],
        children: [],
      },
    ]);
    await tools.updateEntity({ type: "npcs", id: MARCUS, fields: { description: document } }, ctx as any, []);

    expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe(document);
  });

  it("passes an empty richtext value through, so a field can still be cleared", async () => {
    const { tools, service } = buildRichtextTools();
    await tools.updateEntity({ type: "npcs", id: MARCUS, fields: { description: "" } }, ctx as any, []);

    expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe("");
  });

  it("passes fields through unchanged when no converter is injected", async () => {
    const { tools, service } = buildRichtextTools({ withConverter: false });
    await tools.updateEntity({ type: "npcs", id: MARCUS, fields: { description: "# Title" } }, ctx as any, []);

    expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe("# Title");
  });

  it("the create proposal presents a richtext field as a BlockNote document, editable as richtext", async () => {
    const { byName } = buildRichtextTools();
    const args = { type: "npcs", fields: { name: "Marcus", description: "# Title\n\nA paragraph." } };
    const proposal: any = await byName.get("create_entity")!.present!(args);

    const nodes = JSON.parse(proposal.attributes.description);
    expect(nodes.map((node: any) => node.type)).toEqual(["heading", "paragraph"]);
    expect(proposal.attributes.name).toBe("Marcus");
    expect(proposal.editable).toEqual({ name: "text", description: "richtext" });
    // The tool args are never touched.
    expect(args.fields.description).toBe("# Title\n\nA paragraph.");
  });

  it("the create proposal keeps the raw string, still richtext, without a converter", async () => {
    const { byName } = buildRichtextTools({ withConverter: false });
    const proposal: any = await byName.get("create_entity")!.present!({
      type: "npcs",
      fields: { description: "# Title" },
    });

    expect(proposal.attributes.description).toBe("# Title");
    expect(proposal.editable).toEqual({ description: "richtext" });
  });

  it("the create proposal keeps the raw string, still richtext, when the conversion fails", async () => {
    const { byName, tools } = buildRichtextTools();
    vi.spyOn((tools as any).blockNote, "createFromMarkdown").mockRejectedValueOnce(new Error("parse failed"));
    const proposal: any = await byName.get("create_entity")!.present!({
      type: "npcs",
      fields: { description: "# Title" },
    });

    expect(proposal.attributes.description).toBe("# Title");
    expect(proposal.editable).toEqual({ description: "richtext" });
  });

  it("an update proposal has no editable map", async () => {
    const { byName } = buildRichtextTools();
    const proposal: any = await byName.get("update_entity")!.present!({
      type: "npcs",
      id: MARCUS,
      fields: { name: "Zed" },
    });

    expect(proposal).not.toHaveProperty("editable");
  });

  it("create_entity merges approval edits into fields and leaves the rest of the args alone", () => {
    const { byName } = buildRichtextTools();
    const create = byName.get("create_entity")!;
    const args = { type: "npcs", fields: { name: "Marcus", description: "# Old" }, relationships: { related: ZOE } };

    expect(create.applyEdits!(args, { name: "Zed" })).toEqual({
      type: "npcs",
      fields: { name: "Zed", description: "# Old" },
      relationships: { related: ZOE },
    });
    expect(args.fields.name).toBe("Marcus");
    for (const name of ["update_entity", "delete_entity", "unlink_entities"]) {
      expect(byName.get(name)!.applyEdits).toBeUndefined();
    }
    expect(typeof byName.get("link_entities")!.applyEdits).toBe("function");
  });

  it("the update proposal presents a richtext field as a BlockNote document", async () => {
    const { byName } = buildRichtextTools();
    const args = { type: "npcs", id: MARCUS, fields: { name: "# Zed", description: "# Title\n\nA paragraph." } };
    const proposal: any = await byName.get("update_entity")!.present!(args);

    const nodes = JSON.parse(proposal.attributes.description);
    expect(nodes.map((node: any) => node.type)).toEqual(["heading", "paragraph"]);
    expect(proposal.attributes.name).toBe("# Zed");
    expect(args.fields.description).toBe("# Title\n\nA paragraph.");
  });

  it("tells the model that richtext fields take markdown", () => {
    const { byName } = buildRichtextTools();
    for (const name of ["create_entity", "update_entity"]) {
      expect(byName.get(name)!.tool.description).toContain(
        "Rich-text fields (kind richtext) take markdown; it is stored as a document.",
      );
    }
  });
  describe("mention links", () => {
    const THREAD_CTX = { ...ctx, threadId: "thread-1" };
    const RUN_HASH = createHash("sha1").update("thread-1").digest("hex").slice(0, 8);
    const RESOLVED = JSON.stringify([{ type: "paragraph", content: [{ type: "text", text: "resolved" }] }]);

    function resolverDouble(): Mocked<ResolverDouble> {
      return {
        refsOf: vi.fn((records: ToolCallRecord[]) => {
          const refs = new Map<string, { type: string; id: string }>();
          for (const record of records) {
            if (!record.error && record.written?.ref) {
              refs.set(record.written.ref, { type: record.written.type, id: record.written.id });
            }
          }
          return refs;
        }),
        resolveFields: vi.fn(async ({ fields }: { fields: Record<string, unknown> }) => ({
          ...fields,
          description: RESOLVED,
        })),
        fixUpPending: vi.fn(async () => undefined),
      } as unknown as Mocked<ResolverDouble>;
    }

    const createdRecord = (ref: string, error?: string): ToolCallRecord =>
      ({
        tool: "create_entity",
        input: { type: "npcs", ref, fields: { name: "Lantern" } },
        durationMs: 1,
        ...(error ? { error } : { written: { type: "npcs", id: ZOE, ref } }),
      }) as ToolCallRecord;

    it("create_entity and update_entity tell the model how to link records", () => {
      const { byName } = buildRichtextTools();
      for (const name of ["create_entity", "update_entity"]) {
        expect(byName.get(name)!.tool.description).toContain(OPERATOR_RICHTEXT_LINKS_HINT);
      }
    });

    it("the create schema accepts a slug ref and rejects anything else", () => {
      const { byName } = buildRichtextTools();
      const schema = byName.get("create_entity")!.tool.schema as any;
      expect(schema.safeParse({ type: "npcs", fields: {}, ref: "lantern" }).success).toBe(true);
      expect(schema.safeParse({ type: "npcs", fields: {}, ref: "Bad Ref" }).success).toBe(false);
    });

    it("validate rejects a malformed ref, naming the allowed form", async () => {
      const { byName } = buildRichtextTools();
      const error = await byName.get("create_entity")!.validate!({ type: "npcs", fields: {}, ref: "Bad Ref" });
      expect(error).toContain("Bad Ref");
      expect(error).toMatch(/a-z0-9-/);
      expect(error).toMatch(/1 to 40/);
    });

    it("validate rejects a ref already used by a create in this run, and accepts one whose create failed", async () => {
      const used = buildRichtextTools({ recorder: [createdRecord("lantern")] });
      const usedError = await used.byName.get("create_entity")!.validate!({
        type: "npcs",
        fields: { name: "Another" },
        ref: "lantern",
      });
      expect(usedError).toContain('"lantern"');

      const failed = buildRichtextTools({ recorder: [createdRecord("lantern", "Write rejected.")] });
      await expect(
        failed.byName.get("create_entity")!.validate!({ type: "npcs", fields: { name: "Another" }, ref: "lantern" }),
      ).resolves.toBeNull();
    });

    it("createEntity resolves the converted fields and saves the resolved map", async () => {
      const resolver = resolverDouble();
      const recorder = [createdRecord("lantern")];
      const { tools, service } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });

      const result: any = await tools.createEntity(
        {
          type: "npcs",
          ref: "marcus",
          fields: { name: "Marcus", description: "A [Lantern](mention://npcs/new:lantern)." },
        },
        THREAD_CTX as any,
        recorder,
      );

      const data = service.createFromDTO.mock.calls[0][0].data;
      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "npcs", id: data.id, ref: "marcus" });
      expect(call.runHash).toBe(RUN_HASH);
      expect(call.refs.get("lantern")).toEqual({ type: "npcs", id: ZOE });
      // Converted before resolving: the resolver receives a BlockNote document, not markdown.
      expect(JSON.parse(call.fields.description as string)[0].type).toBe("paragraph");
      expect(data.attributes.description).toBe(RESOLVED);
      expect(data.attributes.name).toBe("Marcus");
      expect(result).toEqual({ id: data.id, type: "npcs", created: true });
    });

    it("a chip the Game Master deleted on the card is not saved: the edited document replaces the field", async () => {
      const resolver = resolverDouble();
      resolver.resolveFields.mockImplementation(async ({ fields }: { fields: Record<string, unknown> }) => fields);
      const recorder: ToolCallRecord[] = [];
      const { byName, tools, service } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });
      const withoutChip = JSON.stringify([
        { type: "paragraph", content: [{ type: "text", text: "Carries nothing.", styles: {} }] },
      ]);

      const edited = byName.get("create_entity")!.applyEdits!(
        {
          type: "npcs",
          ref: "mara",
          fields: { name: "Mara", description: "Carries the [Lantern](mention://items/new:lantern)." },
        },
        { description: withoutChip },
      );
      await tools.createEntity(edited as any, THREAD_CTX as any, recorder);

      const saved = service.createFromDTO.mock.calls[0][0].data.attributes.description as string;
      expect(saved).not.toContain("mention");
      expect(JSON.parse(saved)[0].content).toEqual([{ type: "text", text: "Carries nothing.", styles: {} }]);
    });

    it("createEntity resolves with no runHash when the run has no thread id", async () => {
      const resolver = resolverDouble();
      const { tools } = buildRichtextTools({ resolver });

      await tools.createEntity({ type: "npcs", fields: { name: "Marcus", description: "Text." } }, ctx as any, []);

      expect(resolver.resolveFields.mock.calls[0][0].runHash).toBeUndefined();
    });

    it("after a create with a ref, settles the pending links that point at it", async () => {
      const resolver = resolverDouble();
      const recorder: ToolCallRecord[] = [];
      const { tools } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });

      const result: any = await tools.createEntity(
        { type: "npcs", ref: "lantern", fields: { name: "Lantern" } },
        THREAD_CTX as any,
        recorder,
      );

      expect(resolver.fixUpPending).toHaveBeenCalledTimes(1);
      expect(resolver.fixUpPending.mock.calls[0][0]).toMatchObject({
        ref: "lantern",
        target: { type: "npcs", id: result.id },
        runHash: RUN_HASH,
      });
    });

    it("a failing fix-up still reports the record as created", async () => {
      const resolver = resolverDouble();
      resolver.fixUpPending.mockRejectedValueOnce(new Error("patch failed"));
      const { tools } = buildRichtextTools({ resolver, ctx: THREAD_CTX });

      const result: any = await tools.createEntity(
        { type: "npcs", ref: "lantern", fields: { name: "Lantern" } },
        THREAD_CTX as any,
        [],
      );

      expect(result).toEqual({ id: expect.any(String), type: "npcs", created: true });
    });

    it("a create without a ref or without a thread id runs no fix-up", async () => {
      const resolver = resolverDouble();
      const withThread = buildRichtextTools({ resolver, ctx: THREAD_CTX });
      await withThread.tools.createEntity({ type: "npcs", fields: { name: "A" } }, THREAD_CTX as any, []);
      const noThread = buildRichtextTools({ resolver });
      await noThread.tools.createEntity({ type: "npcs", ref: "a", fields: { name: "A" } }, ctx as any, []);

      expect(resolver.fixUpPending).not.toHaveBeenCalled();
    });

    it("updateEntity resolves with the record itself as self", async () => {
      const resolver = resolverDouble();
      const { tools, service } = buildRichtextTools({ resolver, ctx: THREAD_CTX });

      await tools.updateEntity({ type: "npcs", id: MARCUS, fields: { description: "Text." } }, THREAD_CTX as any, []);

      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "npcs", id: MARCUS });
      expect(call.runHash).toBe(RUN_HASH);
      expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe(RESOLVED);
    });

    it("the create proposal shows the resolved document, with no id yet", async () => {
      const resolver = resolverDouble();
      const recorder = [createdRecord("lantern")];
      const { byName } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });

      const proposal: any = await byName.get("create_entity")!.present!({
        type: "npcs",
        ref: "marcus",
        fields: { name: "Marcus", description: "A [Lantern](mention://npcs/new:lantern)." },
      });

      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "npcs", ref: "marcus" });
      // The ref created earlier in the run is handed over, so the card shows its real id.
      expect(call.refs.get("lantern")).toEqual({ type: "npcs", id: ZOE });
      expect(JSON.parse(call.fields.description as string)[0].type).toBe("paragraph");
      expect(proposal.attributes.description).toBe(RESOLVED);
      expect(proposal.editable).toEqual({ name: "text", description: "richtext" });
    });

    it("the update proposal converts, resolves with the record as self, and stays read-only", async () => {
      const resolver = resolverDouble();
      const { byName } = buildRichtextTools({ resolver, ctx: THREAD_CTX });

      const proposal: any = await byName.get("update_entity")!.present!({
        type: "npcs",
        id: MARCUS,
        fields: { description: "A [Lantern](mention://npcs/new:lantern)." },
      });

      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "npcs", id: MARCUS });
      expect(JSON.parse(call.fields.description as string)[0].type).toBe("paragraph");
      expect(proposal.attributes.description).toBe(RESOLVED);
      expect(proposal).not.toHaveProperty("editable");
    });
  });
});

/**
 * WYR-149: links-only types, single links, edge fields, and page links (the
 * polymorphic `related`) written through a host-bound writer.
 */
describe("EntityWriteTools — links", () => {
  const SCENE = "a1a1a1a1-5555-4b0e-9f11-0000000000b1";
  const SCENE_B = "a1a1a1a1-5555-4b0e-9f11-0000000000b2";
  const SCENE_C = "a1a1a1a1-5555-4b0e-9f11-0000000000b3";
  const OLD_LOC = "b2b2b2b2-6666-4b0e-9f11-0000000000c1";
  const NEW_LOC = "b2b2b2b2-6666-4b0e-9f11-0000000000c2";
  const VEY = "c3c3c3c3-7777-4b0e-9f11-0000000000d1";
  const SESSION = "d4d4d4d4-8888-4b0e-9f11-0000000000e1";
  const ITEM = "e5e5e5e5-9999-4b0e-9f11-0000000000f1";
  const ITEM_B = "e5e5e5e5-9999-4b0e-9f11-0000000000f2";

  const LINK_NAMES: Record<string, string> = {
    ...NAMES,
    [SCENE]: "Ambush at the Old Mill",
    [SCENE_B]: "The Bridge",
    [SCENE_C]: "The Cellar",
    [OLD_LOC]: "Crossroads Inn",
    [NEW_LOC]: "Old Mill",
    [VEY]: "Captain Vey",
    [SESSION]: "Session One",
    [ITEM]: "Silver Key",
    [ITEM_B]: "Brass Lamp",
  };

  const campaignRel = (sourceType: string) =>
    relationship({ name: "campaign", sourceType, targetType: "campaigns", cardinality: "one", cypherLabel: "PART_OF" });
  const relatedRel = (sourceType: string, createOnly = true) =>
    relationship({
      name: "related",
      sourceType,
      targetType: "*",
      cypherLabel: "RELATES_TO",
      polymorphic: true,
      ...(createOnly ? { createOnly: true } : {}),
    });

  const scene = {
    ...npc,
    type: "scenes",
    owner: undefined,
    linksOnly: true,
    writableFields: [],
    writableRelationships: ["happensAtLocation", "tensionNpcs", "enabledByScenes"],
    singleRelationships: ["happensAtLocation"],
    relationships: [
      campaignRel("scenes"),
      relationship({ name: "happensAtLocation", sourceType: "scenes", targetType: "locations" }),
      relationship({
        name: "tensionNpcs",
        sourceType: "scenes",
        targetType: "npcs",
        edgeFields: [{ name: "tensionDescription", type: "string", required: true }],
      }),
      relationship({ name: "enabledByScenes", sourceType: "scenes", targetType: "scenes" }),
      relationship({ name: "knives", sourceType: "scenes", targetType: "knives", readOnly: true }),
    ],
  } as any;

  /** Writable, with a page-linkable `related`. */
  const npcPage = { ...npc, relationships: [campaignRel("npcs"), relatedRel("npcs")] } as any;
  /** Not writable, but page-linkable: `related` is create-only. */
  const sessions = { ...npc, type: "sessions", writable: false, relationships: [relatedRel("sessions")] } as any;
  const items = { ...npc, type: "items", writable: false, relationships: [relatedRel("items")] } as any;
  /** Page-linkable through the writer, but its descriptor declares no `chat.related`. */
  const characters = { ...npc, type: "characters", writable: false, relationships: [relatedRel("characters")] } as any;

  const sceneRecord = () => ({
    id: SCENE,
    name: LINK_NAMES[SCENE],
    happensAtLocation: [{ id: OLD_LOC, name: "Crossroads Inn" }],
    tensionNpcs: [{ id: VEY, name: "Captain Vey" }],
    tensionNpcsEdgeProps: { [VEY]: { tensionDescription: "Old text" } },
    enabledByScenes: [{ id: SCENE_B, name: "The Bridge" }],
  });

  const makeWriter = () => ({
    types: ["npcs", "items", "sessions"],
    check: vi.fn(async (_params: { source: unknown; targets: unknown[] }) => null as string | null),
    link: vi.fn(async (_params: { source: unknown; target: unknown }) => undefined),
  });

  function buildLinkTools(
    options: {
      entities?: any[];
      writer?: ReturnType<typeof makeWriter> | null;
      record?: () => Record<string, unknown>;
      permissions?: any;
    } = {},
  ) {
    const entities = options.entities ?? [scene, npcPage, sessions, items];
    const writer = options.writer === undefined ? makeWriter() : options.writer;
    const record = options.record ?? sceneRecord;
    const service = {
      create: vi.fn(async () => undefined),
      patch: vi.fn(async () => undefined),
      createFromDTO: vi.fn(async (_params: { data: JsonApiDTOData }) => undefined),
      restrictWrites: vi.fn(async (data: any) => data),
      patchFromDTO: vi.fn(async (_params: { data: JsonApiDTOData }) => undefined),
      delete: vi.fn(async () => undefined),
      addToRelationshipFromDTO: vi.fn(async () => undefined),
      removeFromRelationshipFromDTO: vi.fn(async () => undefined),
      findRecordById: vi.fn(async ({ id }: { id: string }) =>
        id === SCENE ? record() : { id, name: LINK_NAMES[id] ?? "Someone" },
      ),
    };
    const catalog = {
      getAllChatEnabledEntities: () => entities,
      getEntityDetail: (type: string) => entities.find((entity) => entity.type === type) ?? null,
    };
    const scopeGuard = { isInScope: vi.fn(async (_params: { type: string; id: string }) => true) };
    const tools = new EntityWriteTools(
      catalog as any,
      { get: () => service } as any,
      scopeGuard as any,
      undefined,
      undefined,
      undefined,
      (writer ?? undefined) as any,
      options.permissions ?? ALLOW_ALL,
    );
    const byName = new Map(tools.buildDefinitions(ctx as any, []).map((d) => [d.tool.name, d]));
    return { tools, service, byName, writer, scopeGuard };
  }

  const typeDescription = (definition: any): string => definition.tool.schema.shape.type.description;
  const patchOf = (service: any) => service.patchFromDTO.mock.calls[0][0].data;

  it("refuses create, update and delete on a links-only type", async () => {
    const { tools, service, byName } = buildLinkTools();
    const refusal =
      'Records of type "scenes" cannot be created, changed or deleted by the assistant; only their links can be changed.';

    expect(((await tools.createEntity({ type: "scenes", fields: {} }, ctx as any, [])) as any).error).toBe(refusal);
    expect(((await tools.updateEntity({ type: "scenes", id: SCENE, fields: {} }, ctx as any, [])) as any).error).toBe(
      refusal,
    );
    expect(((await tools.deleteEntity({ type: "scenes", id: SCENE }, ctx as any, [])) as any).error).toBe(refusal);
    await expect(byName.get("delete_entity")!.validate!({ type: "scenes", id: SCENE })).resolves.toBe(refusal);
    expect(writeCalls(service)).toBe(0);
  });

  it("type lists per tool", () => {
    const { byName } = buildLinkTools();
    for (const name of ["create_entity", "update_entity", "delete_entity"]) {
      const description = typeDescription(byName.get(name));
      expect(description).toContain("npcs");
      expect(description).not.toContain("scenes");
      expect(description).not.toContain("sessions");
      expect(byName.get(name)!.tool.description).not.toContain("scenes");
    }
    const link = typeDescription(byName.get("link_entities"));
    expect(link).toContain("scenes");
    expect(link).toContain("sessions");
    expect(byName.get("link_entities")!.tool.description).toContain("sessions");
    const unlink = typeDescription(byName.get("unlink_entities"));
    expect(unlink).toContain("scenes");
    expect(unlink).not.toContain("sessions");
  });

  it("unlink schema has no edgeFields or targetTypes", () => {
    const { byName } = buildLinkTools();
    expect(Object.keys((byName.get("link_entities")!.tool.schema as any).shape)).toEqual([
      "type",
      "id",
      "relationship",
      "targetIds",
      "targetTypes",
      "edgeFields",
    ]);
    expect(Object.keys((byName.get("unlink_entities")!.tool.schema as any).shape)).toEqual([
      "type",
      "id",
      "relationship",
      "targetIds",
    ]);
  });

  it("links a many relationship through one patchFromDTO with the full list", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.linkEntities(
      { type: "scenes", id: SCENE, relationship: "enabledByScenes", targetIds: [SCENE_C] },
      ctx as any,
      [],
    );

    expect(result.linked).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledTimes(1);
    expect(patchOf(service)).toEqual({
      type: "scenes",
      id: SCENE,
      relationships: {
        enabledByScenes: {
          data: [
            { type: "scenes", id: SCENE_B },
            { type: "scenes", id: SCENE_C },
          ],
        },
      },
    });
    expect(service.addToRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("keeps existing tension texts when a new tension is linked", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.linkEntities(
      {
        type: "scenes",
        id: SCENE,
        relationship: "tensionNpcs",
        targetIds: [ZOE],
        edgeFields: [{ tensionDescription: "Wants the ledger" }],
      },
      ctx as any,
      [],
    );

    expect(result.linked).toBe(true);
    expect(patchOf(service).relationships.tensionNpcs.data).toEqual([
      { id: VEY, type: "npcs", meta: { tensionDescription: "Old text" } },
      { id: ZOE, type: "npcs", meta: { tensionDescription: "Wants the ledger" } },
    ]);
  });

  describe("edge-field refusals", () => {
    const link = (overrides: Record<string, unknown>) => ({
      type: "scenes",
      id: SCENE,
      relationship: "tensionNpcs",
      targetIds: [ZOE],
      ...overrides,
    });

    it("refuses a required edge field that is blank", async () => {
      const { byName, service } = buildLinkTools();
      const expected = 'Relationship "tensionNpcs" needs "tensionDescription" for every record linked.';
      await expect(
        byName.get("link_entities")!.validate!(link({ edgeFields: [{ tensionDescription: "   " }] })),
      ).resolves.toBe(expected);
      await expect(byName.get("link_entities")!.validate!(link({}))).resolves.toBe(expected);
      expect(writeCalls(service)).toBe(0);
    });

    it("refuses an unknown edge-field key", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(link({ edgeFields: [{ tensionDescription: "x", mood: "grim" }] })),
      ).resolves.toBe('Relationship "tensionNpcs" has no edge field "mood". Edge fields: [tensionDescription].');
    });

    it("refuses a wrong value type", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(link({ edgeFields: [{ tensionDescription: 42 }] })),
      ).resolves.toBe('Edge field "tensionDescription" on relationship "tensionNpcs" must be a string.');
    });

    it("refuses an edgeFields length mismatch", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(
          link({ targetIds: [ZOE, BOB], edgeFields: [{ tensionDescription: "x" }] }),
        ),
      ).resolves.toBe("edgeFields must have one entry per id in targetIds.");
    });

    it("refuses edgeFields on a relationship without edge fields", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(
          link({ relationship: "enabledByScenes", targetIds: [SCENE_C], edgeFields: [{ x: "y" }] }),
        ),
      ).resolves.toBe('Relationship "enabledByScenes" has no edge fields.');
    });
  });

  it("single link replaces and presents the record it replaces", async () => {
    const { tools, service, byName } = buildLinkTools();
    const args = { type: "scenes", id: SCENE, relationship: "happensAtLocation", targetIds: [NEW_LOC] };

    await expect(byName.get("link_entities")!.validate!(args)).resolves.toBeNull();
    const proposal: any = await byName.get("link_entities")!.present!(args);
    expect(proposal.replaces).toEqual([{ id: OLD_LOC, type: "locations", label: "Crossroads Inn" }]);
    expect(proposal.targets).toEqual([{ id: NEW_LOC, type: "locations", label: "Old Mill" }]);

    const result: any = await tools.linkEntities(args, ctx as any, []);
    expect(result.linked).toBe(true);
    // The model is told which record is gone, so it does not report both as linked.
    expect(result.replacedIds).toEqual([OLD_LOC]);
    expect(patchOf(service).relationships.happensAtLocation.data).toEqual([{ type: "locations", id: NEW_LOC }]);
  });

  it("link and unlink tell the model that text mentions are not links", () => {
    const { byName } = buildLinkTools();
    for (const name of ["link_entities", "unlink_entities"]) {
      const description = byName.get(name)!.tool.description;
      expect(description).toContain("a record named in its description or other text is not a link");
      expect(description).toContain("include set to that relationship");
    }
  });

  it("a many link presents no replaces", async () => {
    const { byName } = buildLinkTools();
    const proposal: any = await byName.get("link_entities")!.present!({
      type: "scenes",
      id: SCENE,
      relationship: "enabledByScenes",
      targetIds: [SCENE_C],
    });
    expect(proposal).not.toHaveProperty("replaces");
    expect(proposal).not.toHaveProperty("editable");
  });

  it("single link to the current record is refused", async () => {
    const { byName } = buildLinkTools();
    await expect(
      byName.get("link_entities")!.validate!({
        type: "scenes",
        id: SCENE,
        relationship: "happensAtLocation",
        targetIds: [OLD_LOC],
      }),
    ).resolves.toBe("Already linked: Crossroads Inn");
  });

  it("single link with two ids is refused", async () => {
    const { byName } = buildLinkTools();
    await expect(
      byName.get("link_entities")!.validate!({
        type: "scenes",
        id: SCENE,
        relationship: "happensAtLocation",
        targetIds: [NEW_LOC, OLD_LOC],
      }),
    ).resolves.toBe('Relationship "happensAtLocation" on scenes holds a single record; link exactly one.');
  });

  it("unlink of a single link is refused", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.unlinkEntities(
      { type: "scenes", id: SCENE, relationship: "happensAtLocation", targetIds: [OLD_LOC] },
      ctx as any,
      [],
    );
    expect(result.error).toBe(
      'Relationship "happensAtLocation" on scenes holds a single record and cannot be cleared. Link a different record instead.',
    );
    expect(writeCalls(service)).toBe(0);
  });

  it("create_entity refuses two ids on a single link", async () => {
    const npcSingle = {
      ...npc,
      relationships: [
        campaignRel("npcs"),
        relationship({ name: "home", targetType: "locations", cypherLabel: "LIVES_AT" }),
      ],
      singleRelationships: ["home"],
    } as any;
    const { byName } = buildLinkTools({ entities: [npcSingle], writer: null });
    await expect(
      byName.get("create_entity")!.validate!({
        type: "npcs",
        fields: { name: "Marcus" },
        relationships: { home: [OLD_LOC, NEW_LOC] },
      }),
    ).resolves.toBe('Relationship "home" on npcs holds a single record; link exactly one.');
    await expect(
      byName.get("create_entity")!.validate!({
        type: "npcs",
        fields: { name: "Marcus" },
        relationships: { home: OLD_LOC },
      }),
    ).resolves.toBeNull();
  });

  describe("typed refusals", () => {
    it("typed link to an already-linked record", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "scenes",
          id: SCENE,
          relationship: "tensionNpcs",
          targetIds: [VEY],
          edgeFields: [{ tensionDescription: "Again" }],
        }),
      ).resolves.toBe("Already linked: Captain Vey");
    });

    it("unlink of a record not linked", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("unlink_entities")!.validate!({
          type: "scenes",
          id: SCENE,
          relationship: "tensionNpcs",
          targetIds: [ZOE],
        }),
      ).resolves.toBe("Not linked: Zoe");
    });

    it("duplicate id in targetIds is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "scenes",
          id: SCENE,
          relationship: "enabledByScenes",
          targetIds: [SCENE_C, SCENE_C],
        }),
      ).resolves.toBe("targetIds lists the same record more than once.");
    });

    it("self link on a same-type relationship is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "scenes",
          id: SCENE,
          relationship: "enabledByScenes",
          targetIds: [SCENE],
        }),
      ).resolves.toBe("A record cannot be linked to itself.");
    });

    it("readOnly relationship is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "scenes",
          id: SCENE,
          relationship: "knives",
          targetIds: [ZOE],
        }),
      ).resolves.toContain("read-only");
    });
  });

  it("unlink goes through patchFromDTO with the record removed", async () => {
    const { tools, service } = buildLinkTools({
      record: () => ({
        ...sceneRecord(),
        enabledByScenes: [
          { id: SCENE_B, name: "The Bridge" },
          { id: SCENE_C, name: "The Cellar" },
        ],
      }),
    });
    const result: any = await tools.unlinkEntities(
      { type: "scenes", id: SCENE, relationship: "enabledByScenes", targetIds: [SCENE_B] },
      ctx as any,
      [],
    );
    expect(result.unlinked).toBe(true);
    expect(patchOf(service).relationships.enabledByScenes.data).toEqual([{ type: "scenes", id: SCENE_C }]);
    expect(service.removeFromRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("unlinking the only linked record sends an empty list", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.unlinkEntities(
      { type: "scenes", id: SCENE, relationship: "tensionNpcs", targetIds: [VEY] },
      ctx as any,
      [],
    );
    expect(result.unlinked).toBe(true);
    expect(patchOf(service).relationships.tensionNpcs.data).toEqual([]);
  });

  it("link_entities is offered when only create-only related types exist", () => {
    const { byName } = buildLinkTools({ entities: [sessions, items] });
    expect([...byName.keys()]).toEqual(["link_entities"]);
  });

  describe("page links (related)", () => {
    const pageArgs = (overrides: Record<string, unknown> = {}) => ({
      type: "sessions",
      id: SESSION,
      relationship: "related",
      targetIds: [ITEM],
      targetTypes: ["items"],
      ...overrides,
    });

    it("related link on a non-writable type when the writer is bound", async () => {
      const { tools, byName, writer, service } = buildLinkTools();

      await expect(byName.get("link_entities")!.validate!(pageArgs())).resolves.toBeNull();
      expect(writer!.check).toHaveBeenCalledWith({
        source: { type: "sessions", id: SESSION },
        targets: [{ type: "items", id: ITEM }],
      });

      const result: any = await tools.linkEntities(
        pageArgs({ targetIds: [ITEM, VEY], targetTypes: ["items", "npcs"] }) as any,
        ctx as any,
        [],
      );
      expect(result.linked).toBe(true);
      expect(writer!.link.mock.calls.map((call) => call[0])).toEqual([
        { source: { type: "sessions", id: SESSION }, target: { type: "items", id: ITEM } },
        { source: { type: "sessions", id: SESSION }, target: { type: "npcs", id: VEY } },
      ]);
      expect(writeCalls(service)).toBe(0);
    });

    it("related refuses a target type outside writer.types", async () => {
      const { byName, writer } = buildLinkTools({ entities: [scene, npcPage, sessions, items, characters] });
      await expect(byName.get("link_entities")!.validate!(pageArgs({ targetTypes: ["characters"] }))).resolves.toBe(
        'Records of type "characters" cannot be linked through "related".',
      );
      expect(writer!.check).not.toHaveBeenCalled();
    });

    it("related refuses a target type without chat.related", async () => {
      const itemsPlain = { ...items, relationships: [] };
      const { byName } = buildLinkTools({ entities: [scene, npcPage, sessions, itemsPlain] });
      await expect(byName.get("link_entities")!.validate!(pageArgs())).resolves.toBe(
        'Records of type "items" cannot be linked through "related".',
      );
    });

    it("related scope-checks each target with its own targetTypes[i]", async () => {
      const { byName, scopeGuard } = buildLinkTools();
      await byName.get("link_entities")!.validate!(
        pageArgs({ targetIds: [ITEM, VEY], targetTypes: ["items", "npcs"] }),
      );
      const checked = scopeGuard.isInScope.mock.calls.map((call) => [call[0].type, call[0].id]);
      expect(checked).toEqual(
        expect.arrayContaining([
          ["sessions", SESSION],
          ["items", ITEM],
          ["npcs", VEY],
        ]),
      );
      expect(checked.some(([type]) => type === "*")).toBe(false);
    });

    it("related requires targetTypes of the same length", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(pageArgs({ targetIds: [ITEM, ITEM_B], targetTypes: ["items"] })),
      ).resolves.toBe("targetTypes must have one entry per id in targetIds.");
      await expect(byName.get("link_entities")!.validate!(pageArgs({ targetTypes: undefined }))).resolves.toBe(
        'targetTypes is required for relationship "related".',
      );
    });

    it("related refuses the source as target", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(pageArgs({ targetIds: [SESSION], targetTypes: ["sessions"] })),
      ).resolves.toBe("A record cannot be linked to itself.");
    });

    it("writer.check message is returned as the refusal", async () => {
      const writer = makeWriter();
      writer.check.mockResolvedValueOnce("Already linked: Silver Key");
      const { byName } = buildLinkTools({ writer });
      await expect(byName.get("link_entities")!.validate!(pageArgs())).resolves.toBe("Already linked: Silver Key");
    });

    it("related stops at the first failing link", async () => {
      const writer = makeWriter();
      writer.link.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Campaign mismatch."));
      const { tools } = buildLinkTools({ writer });
      const result: any = await tools.linkEntities(
        pageArgs({ targetIds: [ITEM, ITEM_B, VEY], targetTypes: ["items", "items", "npcs"] }) as any,
        ctx as any,
        [],
      );
      expect(writer.link).toHaveBeenCalledTimes(2);
      expect(result.error).toBe("Linked: Silver Key. Not linked: Brass Lamp, Captain Vey. Campaign mismatch.");
    });

    it("related unlink is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("unlink_entities")!.validate!({
          type: "npcs",
          id: MARCUS,
          relationship: "related",
          targetIds: [ITEM],
        }),
      ).resolves.toBe("Page links can only be created by the assistant.");
    });

    it("related presents each target with its own type", async () => {
      const { byName } = buildLinkTools();
      const proposal: any = await byName.get("link_entities")!.present!(
        pageArgs({ targetIds: [ITEM, VEY], targetTypes: ["items", "npcs"] }),
      );
      expect(proposal.target).toEqual({ id: SESSION, type: "sessions", label: "Session One" });
      expect(proposal.targets).toEqual([
        { id: ITEM, type: "items", label: "Silver Key" },
        { id: VEY, type: "npcs", label: "Captain Vey" },
      ]);
    });
  });

  it("link_entities applyEdits writes edge edits back", async () => {
    const { byName } = buildLinkTools();
    const link = byName.get("link_entities")!;
    const args = {
      type: "scenes",
      id: SCENE,
      relationship: "tensionNpcs",
      targetIds: [BOB, ZOE],
      edgeFields: [{ tensionDescription: "Bob's" }, { tensionDescription: "Zoe's" }],
    };

    const edited = link.applyEdits!(args, { [`edge:${ZOE}:tensionDescription`]: "Edited", "not-an-edge": "x" });
    expect(edited.edgeFields).toEqual([{ tensionDescription: "Bob's" }, { tensionDescription: "Edited" }]);
    expect(args.edgeFields[1].tensionDescription).toBe("Zoe's");

    const proposal: any = await link.present!(args);
    expect(proposal.attributes[`edge:${ZOE}:tensionDescription`]).toBe("Zoe's");
    expect(proposal.editable[`edge:${ZOE}:tensionDescription`]).toBe("text");
    expect(proposal.editable[`edge:${BOB}:tensionDescription`]).toBe("text");
  });

  it("link_entities shows a non-string edge field read-only and keeps string ones editable", async () => {
    const weighted = {
      ...scene,
      relationships: scene.relationships.map((candidate: any) =>
        candidate.name === "tensionNpcs"
          ? {
              ...candidate,
              edgeFields: [...candidate.edgeFields, { name: "weight", type: "number", required: false }],
            }
          : candidate,
      ),
    };
    const { byName } = buildLinkTools({ entities: [weighted, npcPage, sessions, items] });
    const proposal: any = await byName.get("link_entities")!.present!({
      type: "scenes",
      id: SCENE,
      relationship: "tensionNpcs",
      targetIds: [ZOE],
      edgeFields: [{ tensionDescription: "Zoe's", weight: 3 }],
    });
    expect(proposal.attributes[`edge:${ZOE}:weight`]).toBe(3);
    expect(proposal.editable[`edge:${ZOE}:weight`]).toBeUndefined();
    expect(proposal.editable[`edge:${ZOE}:tensionDescription`]).toBe("text");
  });

  it("with no writer bound and no edge fields, related stays read-only and the link schema is unchanged", async () => {
    const npcPolymorphic = { ...npc, relationships: [campaignRel("npcs"), relatedRel("npcs", false)] } as any;
    const { byName } = buildLinkTools({ entities: [npcPolymorphic], writer: null });
    await expect(
      byName.get("link_entities")!.validate!({ type: "npcs", id: MARCUS, relationship: "related", targetIds: [ZOE] }),
    ).resolves.toBe('Relationship "related" on npcs is read-only and cannot be written.');

    const legacy = buildTools(npcLimited);
    expect(Object.keys((legacy.byName.get("link_entities")!.tool.schema as any).shape)).toEqual([
      "type",
      "id",
      "relationship",
      "targetIds",
    ]);
  });

  it("link_entities needs update permission, for page links and typed links alike", async () => {
    const denyUpdate = { can: vi.fn(async ({ action }: { action: string }) => action !== "update") };
    const refusal = { error: "You lack update permission on npcs." };

    const page = buildLinkTools({ permissions: denyUpdate });
    expect(
      await page.tools.linkEntities(
        { type: "npcs", id: MARCUS, relationship: "related", targetIds: [ITEM], targetTypes: ["items"] },
        ctx as any,
        [],
      ),
    ).toEqual(refusal);
    expect(page.writer!.link).not.toHaveBeenCalled();

    const typed = buildTools(npcLimited, denyUpdate);
    expect(
      await typed.tools.linkEntities(
        { type: "npcs", id: MARCUS, relationship: "scenes", targetIds: [ZOE] },
        ctx as any,
        [],
      ),
    ).toEqual(refusal);
    expect(writeCalls(typed.service)).toBe(0);
  });
});

describe("EntityWriteTools — write permission", () => {
  const permissions = { can: vi.fn(async ({ action }: { action: string }) => action !== "delete") };
  const { tools, service, byName } = buildTools(npc, permissions);
  const deleteTool = byName.get("delete_entity")!;
  const toolsWithout = buildTools(npc, null).tools;

  it("refuses a delete the user's grant does not allow, at validate and at execute", async () => {
    expect(await deleteTool.validate!({ type: "npcs", id: "n1" })).toBe("You lack delete permission on npcs.");
    expect(await tools.deleteEntity({ type: "npcs", id: "n1" }, ctx as any, [])).toEqual({
      error: "You lack delete permission on npcs.",
    });
    expect(service.delete).not.toHaveBeenCalled();
  });

  it("checks create, update and update-for-links with the run's company", async () => {
    await tools.createEntity({ type: "npcs", fields: { name: "x" } }, ctx as any, []);
    await tools.updateEntity({ type: "npcs", id: "n1", fields: { name: "y" } }, ctx as any, []);
    expect(permissions.can.mock.calls.map(([p]) => p.action)).toEqual(expect.arrayContaining(["create", "update"]));
    for (const [p] of permissions.can.mock.calls) {
      expect(p).toMatchObject({ userId: "u", companyId: "c", moduleId: "m-npc" });
    }
  });

  it("refuses create, update and link at validate, before the approval card", async () => {
    const denyAll = { can: vi.fn(async () => false) };
    const denied = buildTools(npc, denyAll).byName;
    expect(await denied.get("create_entity")!.validate!({ type: "npcs", fields: { name: "x" } })).toBe(
      "You lack create permission on npcs.",
    );
    expect(await denied.get("update_entity")!.validate!({ type: "npcs", id: "n1", fields: { name: "y" } })).toBe(
      "You lack update permission on npcs.",
    );
    const deniedLinks = buildTools(npcLimited, denyAll).byName;
    expect(
      await deniedLinks.get("link_entities")!.validate!({
        type: "npcs",
        id: MARCUS,
        relationship: "scenes",
        targetIds: [ZOE],
      }),
    ).toBe("You lack update permission on npcs.");
  });

  it("refuses every write when no permission service was injected", async () => {
    expect(await toolsWithout.createEntity({ type: "npcs", fields: { name: "x" } }, ctx as any, [])).toEqual({
      error: "You lack create permission on npcs.",
    });
  });
});

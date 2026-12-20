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

const article = {
  type: "articles",
  labelName: "Article",
  nodeName: "article",
  moduleId: "m-article",
  description: "An article.",
  writable: true,
  fields: [
    { name: "name", type: "string", description: "Name.", filterable: true, sortable: true },
    { name: "description", type: "string", description: "Notes.", filterable: false, sortable: false },
  ],
  relationships: [],
  scope: {
    rootType: "projects",
    rootLabel: "Project",
    path: [
      {
        key: "project",
        dtoKey: "project",
        cypherLabel: "PART_OF",
        cypherDirection: "out",
        targetLabel: "Project",
        targetType: "projects",
      },
    ],
  },
  // The undescribed owner relationship the host app's own clients fill with the
  // current user on create; the catalog compiles it from the full descriptor.
  owner: { key: "owner", dtoKey: "owner", type: "users" },
} as any;

const readOnly = { ...article, type: "events", writable: false };
const ctx = { companyId: "c", userId: "u", userModuleIds: ["m-article"], scopeId: "proj-1", scopeType: "projects" };

/** The permission service every test that writes passes: the user may do anything. */
const ALLOW_ALL = { can: async () => true } as any;

/** Same entity, plus the two relationships the proposal hooks have to resolve. */
const articleRelated = {
  ...article,
  relationships: [
    {
      name: "project",
      dtoKey: "project",
      sourceType: "articles",
      targetType: "projects",
      cardinality: "one",
      description: "Scope.",
      cypherDirection: "out",
      cypherLabel: "PART_OF",
      isReverse: false,
    },
    {
      name: "related",
      dtoKey: "related",
      sourceType: "articles",
      targetType: "articles",
      cardinality: "many",
      description: "Related articles.",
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
    getAllChatEnabledEntities: () => [articleRelated],
    getEntityDetail: (type: string) => (type === "articles" ? articleRelated : null),
  };
  const findRecordById = vi.fn(async ({ id }: { id: string }) => (NAMES[id] ? { id, name: NAMES[id] } : null));
  const registry = { get: (type: string) => (type === "articles" ? { findRecordById } : undefined) };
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
  sourceType: "articles",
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
const articleLimited = {
  ...article,
  fields: [
    ...article.fields,
    { name: "tldr", type: "string", description: "Generated one-liner.", filterable: false, sortable: false },
  ],
  relationships: [
    relationship({ name: "project", targetType: "projects", cardinality: "one", cypherLabel: "PART_OF" }),
    relationship({ name: "issues", targetType: "issues", cypherLabel: "APPEARS_IN" }),
    relationship({ name: "related", targetType: "articles", cypherLabel: "RELATES_TO" }),
  ],
  writableFields: ["name", "description"],
  writableRelationships: ["issues"],
} as any;

/** The legacy `chat.writable: true`: the same entity with no allow-lists at all. */
const articleLegacy = {
  ...articleLimited,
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

/** The relationships every articles create carries from the run itself, never from the model. */
const RUN_RELATIONSHIPS = {
  project: { data: { type: "projects", id: "proj-1" } },
  owner: { data: { type: "users", id: "u" } },
};

describe("EntityWriteTools — chat.writable allow-lists", () => {
  const FIELD_ERROR = 'Field "tldr" on articles is not writable. Writable fields: [name, description].';
  const RELATIONSHIP_ERROR = 'Relationship "related" on articles is not writable. Writable relationships: [issues].';

  it("refuses to create with a field outside the writable list", async () => {
    const { tools, service } = buildTools(articleLimited);
    const result: any = await tools.createEntity(
      { type: "articles", fields: { name: "Marcus", tldr: "A guard." } },
      ctx as any,
      [],
    );

    expect(result.error).toBe(FIELD_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to update a field outside the writable list", async () => {
    const { tools, service } = buildTools(articleLimited);
    const result: any = await tools.updateEntity(
      { type: "articles", id: MARCUS, fields: { tldr: "A guard." } },
      ctx as any,
      [],
    );

    expect(result.error).toBe(FIELD_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to create with a relationship outside the writable list", async () => {
    const { tools, service } = buildTools(articleLimited);
    const result: any = await tools.createEntity(
      { type: "articles", fields: { name: "Marcus" }, relationships: { related: ZOE } },
      ctx as any,
      [],
    );

    expect(result.error).toBe(RELATIONSHIP_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to link a relationship outside the writable list", async () => {
    const { tools, service } = buildTools(articleLimited);
    const result: any = await tools.linkEntities(
      { type: "articles", id: MARCUS, relationship: "related", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(result.error).toBe(RELATIONSHIP_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("refuses to unlink a relationship outside the writable list", async () => {
    const { tools, service } = buildTools(articleLimited);
    const result: any = await tools.unlinkEntities(
      { type: "articles", id: MARCUS, relationship: "related", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(result.error).toBe(RELATIONSHIP_ERROR);
    expect(writeCalls(service)).toBe(0);
  });

  it("writes a listed field and a listed relationship", async () => {
    const { tools, service } = buildTools(articleLimited);

    const created: any = await tools.createEntity(
      { type: "articles", fields: { name: "Marcus", description: "A guard." }, relationships: { issues: ZOE } },
      ctx as any,
      [],
    );
    const linked: any = await tools.linkEntities(
      { type: "articles", id: MARCUS, relationship: "issues", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(created.created).toBe(true);
    expect(service.createFromDTO).toHaveBeenCalledWith({
      data: {
        type: "articles",
        id: expect.any(String),
        attributes: { name: "Marcus", description: "A guard." },
        relationships: { issues: { data: [{ type: "issues", id: ZOE }] }, ...RUN_RELATIONSHIPS },
      },
    });
    expect(service.create).not.toHaveBeenCalled();
    expect(linked.linked).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledWith({
      data: { type: "articles", id: MARCUS, relationships: { issues: { data: [{ type: "issues", id: ZOE }] } } },
    });
    expect(service.addToRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("leaves the legacy chat.writable: true unchanged — every field and forward relationship", async () => {
    const { tools, service } = buildTools(articleLegacy);

    const created: any = await tools.createEntity(
      { type: "articles", fields: { name: "Marcus", tldr: "A guard." }, relationships: { related: ZOE } },
      ctx as any,
      [],
    );

    expect(created.created).toBe(true);
    expect(service.createFromDTO).toHaveBeenCalledWith({
      data: {
        type: "articles",
        id: expect.any(String),
        attributes: { name: "Marcus", tldr: "A guard." },
        relationships: { related: { data: [{ type: "articles", id: ZOE }] }, ...RUN_RELATIONSHIPS },
      },
    });
  });

  it("still refuses the scope relationship under the legacy form", async () => {
    const { tools, service } = buildTools(articleLegacy);
    const result: any = await tools.linkEntities(
      { type: "articles", id: MARCUS, relationship: "project", targetIds: ["proj-2"] },
      ctx as any,
      [],
    );

    expect(result.error).toBe('Relationship "project" on articles cannot be changed.');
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
  const articleAliased = {
    ...articleLimited,
    relationships: [
      relationship({ name: "project", targetType: "projects", cardinality: "one", cypherLabel: "PART_OF" }),
      relationship({ name: "issues", dtoKey: "issue-list", targetType: "issues", cypherLabel: "APPEARS_IN" }),
      relationship({ name: "related", targetType: "articles", cypherLabel: "RELATES_TO" }),
    ],
    scope: {
      rootType: "projects",
      rootLabel: "Project",
      path: [
        {
          key: "project",
          dtoKey: "projects",
          cypherLabel: "PART_OF",
          cypherDirection: "out",
          targetLabel: "Project",
          targetType: "projects",
        },
      ],
    },
  } as any;

  it("creates through createFromDTO, never through create", async () => {
    const { tools, service } = buildTools(articleLimited);

    await tools.createEntity({ type: "articles", fields: { name: "Marcus" } }, ctx as any, []);

    expect(service.createFromDTO).toHaveBeenCalledTimes(1);
    expect(service.create).not.toHaveBeenCalled();
  });

  it("sets the owner relationship from the run's user", async () => {
    const { tools, service } = buildTools(articleLimited);

    await tools.createEntity({ type: "articles", fields: { name: "Marcus" } }, ctx as any, []);

    expect(service.createFromDTO.mock.calls[0][0].data.relationships.owner).toEqual({
      data: { type: "users", id: "u" },
    });
  });

  it("omits the owner relationship when the catalogued entity declares none", async () => {
    const { tools, service } = buildTools({ ...articleLimited, owner: undefined });

    await tools.createEntity({ type: "articles", fields: { name: "Marcus" } }, ctx as any, []);

    expect(service.createFromDTO.mock.calls[0][0].data.relationships).not.toHaveProperty("owner");
  });

  it("pins the record to the run's scope under the hop's dtoKey and targetType", async () => {
    const { tools, service } = buildTools(articleAliased);

    await tools.createEntity(
      { type: "articles", fields: { name: "Marcus" }, relationships: { project: "proj-999" } },
      ctx as any,
      [],
    );

    const { relationships } = service.createFromDTO.mock.calls[0][0].data;
    expect(relationships.projects).toEqual({ data: { type: "projects", id: "proj-1" } });
    expect(relationships).not.toHaveProperty("project");
  });

  it("sends a relationship under its dtoKey, not its catalog name", async () => {
    const { tools, service } = buildTools(articleAliased);

    await tools.createEntity(
      { type: "articles", fields: { name: "Marcus" }, relationships: { issues: ZOE } },
      ctx as any,
      [],
    );

    const { relationships } = service.createFromDTO.mock.calls[0][0].data;
    expect(relationships["issue-list"]).toEqual({ data: [{ type: "issues", id: ZOE }] });
    expect(relationships).not.toHaveProperty("issues");
  });

  it("updates through patchFromDTO with attributes only — never a PUT", async () => {
    const { tools, service } = buildTools(articleLimited);

    const updated: any = await tools.updateEntity(
      { type: "articles", id: MARCUS, fields: { description: "A guard." } },
      ctx as any,
      [],
    );

    expect(updated.updated).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledWith({
      data: { type: "articles", id: MARCUS, attributes: { description: "A guard." } },
    });
    expect(service.patch).not.toHaveBeenCalled();
  });

  it("repoints a to-one relationship through patchFromDTO, under its dtoKey", async () => {
    const articleToOne = {
      ...articleLimited,
      relationships: [
        relationship({ name: "project", targetType: "projects", cardinality: "one", cypherLabel: "PART_OF" }),
        relationship({
          name: "topic",
          dtoKey: "topics",
          targetType: "topics",
          cardinality: "one",
          cypherLabel: "BELONGS_TO",
        }),
      ],
      writableRelationships: ["topic"],
    } as any;
    const { tools, service } = buildTools(articleToOne);

    const linked: any = await tools.linkEntities(
      { type: "articles", id: MARCUS, relationship: "topic", targetIds: [ZOE] },
      ctx as any,
      [],
    );

    expect(linked.linked).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledWith({
      data: {
        type: "articles",
        id: MARCUS,
        relationships: { topics: { data: { type: "topics", id: ZOE } } },
      },
    });
    expect(service.patch).not.toHaveBeenCalled();
  });
});

describe("EntityWriteTools — the validate hook", () => {
  it("gives every write tool a validate hook", () => {
    const { byName } = buildTools(articleLimited);
    for (const definition of byName.values()) expect(typeof definition.validate).toBe("function");
  });

  it("returns the same error the execution path returns, without writing", async () => {
    const { tools, service, byName } = buildTools(articleLimited);

    const executed: any = await tools.createEntity(
      { type: "articles", fields: { name: "Marcus", tldr: "A guard." } },
      ctx as any,
      [],
    );
    const validated = await byName.get("create_entity")!.validate!({
      type: "articles",
      fields: { name: "Marcus", tldr: "A guard." },
    });

    expect(validated).toBe(executed.error);
    expect(writeCalls(service)).toBe(0);
  });

  it("rejects an unwritable relationship on link and unlink before any approval", async () => {
    const { byName, service } = buildTools(articleLimited);
    const args = { type: "articles", id: MARCUS, relationship: "related", targetIds: [ZOE] };

    await expect(byName.get("link_entities")!.validate!(args)).resolves.toBe(
      'Relationship "related" on articles is not writable. Writable relationships: [issues].',
    );
    await expect(byName.get("unlink_entities")!.validate!(args)).resolves.toBe(
      'Relationship "related" on articles is not writable. Writable relationships: [issues].',
    );
    expect(writeCalls(service)).toBe(0);
  });

  it("enforces the to-one link rules, which only the execution path used to catch", async () => {
    const { byName } = buildTools(articleLimited);

    await expect(
      byName.get("unlink_entities")!.validate!({
        type: "articles",
        id: MARCUS,
        relationship: "project",
        targetIds: ["proj-1"],
      }),
    ).resolves.toBe('Relationship "project" on articles cannot be changed.');
    await expect(
      byName.get("link_entities")!.validate!({ type: "articles", id: MARCUS, relationship: "issues", targetIds: [] }),
    ).resolves.toBe("targetIds must contain at least one id.");
  });

  it("rejects an out-of-scope id before the user is asked to approve anything", async () => {
    const catalog = {
      getAllChatEnabledEntities: () => [articleLimited],
      getEntityDetail: () => articleLimited,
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
      byName.get("update_entity")!.validate!({ type: "articles", id: MARCUS, fields: { name: "x" } }),
    ).resolves.toMatch(/not found/i);
  });

  it("returns null and writes nothing for a valid call", async () => {
    const { byName, service } = buildTools(articleLimited);

    await expect(
      byName.get("create_entity")!.validate!({ type: "articles", fields: { name: "Marcus" } }),
    ).resolves.toBeNull();
    await expect(
      byName.get("update_entity")!.validate!({ type: "articles", id: MARCUS, fields: { description: "x" } }),
    ).resolves.toBeNull();
    await expect(byName.get("delete_entity")!.validate!({ type: "articles", id: MARCUS })).resolves.toBeNull();
    await expect(
      byName.get("link_entities")!.validate!({
        type: "articles",
        id: MARCUS,
        relationship: "issues",
        targetIds: [ZOE],
      }),
    ).resolves.toBeNull();
    expect(writeCalls(service)).toBe(0);
  });

  it("accepts an HH:mm value for a time field and refuses any other shape", async () => {
    const articleWithTime = {
      ...articleLimited,
      fields: [
        ...articleLimited.fields,
        { name: "wakeAt", type: "time", description: "Wake-up time.", filterable: true, sortable: true },
      ],
      writableFields: ["name", "description", "wakeAt"],
    } as any;
    const { byName, service } = buildTools(articleWithTime);
    const validate = (wakeAt: unknown) =>
      byName.get("create_entity")!.validate!({ type: "articles", fields: { name: "Marcus", wakeAt } });

    await expect(validate("09:30")).resolves.toBeNull();
    await expect(validate("23:59")).resolves.toBeNull();
    await expect(validate(null)).resolves.toBeNull();
    for (const wrong of ["24:00", "9:30", "09:30:00", "09:60", "2026-05-11T09:30:00Z", 930]) {
      await expect(validate(wrong)).resolves.toBe('Field "wakeAt" on articles expects time.');
    }
    expect(writeCalls(service)).toBe(0);
  });

  it("does not throw on args the model malformed — they are not zod-validated yet", async () => {
    const { byName } = buildTools(articleLimited);

    await expect(byName.get("create_entity")!.validate!({ type: "articles" })).resolves.toBeNull();
    await expect(byName.get("link_entities")!.validate!({ type: "articles" })).resolves.toMatch(
      /not available on articles/,
    );
  });
});

describe("EntityWriteTools", () => {
  it("builds no tools when no catalogued type is writable", () => {
    const catalog = { getAllChatEnabledEntities: () => [readOnly] };
    const tools = new EntityWriteTools(catalog as any, {} as any, {} as any).buildDefinitions(ctx as any, []);
    expect(tools).toEqual([]);
  });

  it("marks every write tool destructive and gives it a summary", () => {
    const catalog = { getAllChatEnabledEntities: () => [article] };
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

  it("injects the scope relationship on create so another project is unreachable", async () => {
    const createFromDTO = vi.fn().mockResolvedValue(undefined);
    const catalog = { getAllChatEnabledEntities: () => [article], getEntityDetail: () => article };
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
      { type: "articles", fields: { name: "New" }, relationships: { project: "proj-999" } },
      ctx as any,
      [],
    );

    expect(createFromDTO.mock.calls[0][0].data.relationships.project).toEqual({
      data: { type: "projects", id: "proj-1" },
    });
  });

  it("rejects a field that is not on the catalogued entity", async () => {
    const createFromDTO = vi.fn();
    const catalog = { getAllChatEnabledEntities: () => [article], getEntityDetail: () => article };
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

    const result: any = await tools.createEntity({ type: "articles", fields: { nickname: "x" } }, ctx as any, []);

    expect(result.error).toMatch(/nickname/);
    expect(createFromDTO).not.toHaveBeenCalled();
  });

  it("refuses to update a record outside the scope", async () => {
    const patchFromDTO = vi.fn();
    const catalog = { getAllChatEnabledEntities: () => [article], getEntityDetail: () => article };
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

    const result: any = await tools.updateEntity(
      { type: "articles", id: "other", fields: { name: "x" } },
      ctx as any,
      [],
    );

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
        type: "articles",
        fields: { name: "Marcus" },
      });
      expect(summary).toBe('Create a new articles record named "Marcus".');
    });

    it("create without a name field falls back to the bare sentence", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("create_entity")!.summarise!({ type: "articles", fields: { description: "x" } });
      expect(summary).toBe("Create a new articles record.");
    });

    it("update names the target record and lists the changed fields", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("update_entity")!.summarise!({
        type: "articles",
        id: MARCUS,
        fields: { description: "New notes.", tldr: "Guard." },
      });
      expect(summary).toBe('Update the articles record "Marcus" (description, tldr).');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("delete names the target record", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("delete_entity")!.summarise!({ type: "articles", id: MARCUS });
      expect(summary).toBe('Delete the articles record "Marcus".');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("link names both the target and every related record", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("link_entities")!.summarise!({
        type: "articles",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE, BOB],
      });
      expect(summary).toBe('Link "Zoe", "Bob" to the "related" relationship of the articles record "Marcus".');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("unlink reads from, not to", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("unlink_entities")!.summarise!({
        type: "articles",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE],
      });
      expect(summary).toBe('Unlink "Zoe" from the "related" relationship of the articles record "Marcus".');
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("labels an id that does not exist (not found) rather than echoing it", async () => {
      const { byName } = buildResolvingTools();
      const summary = await byName.get("delete_entity")!.summarise!({ type: "articles", id: GHOST });
      expect(summary).toBe("Delete the articles record (not found).");
      expect(summary).not.toMatch(UUID_LIKE);
    });

    it("labels an out-of-scope id (not found) so no cross-scope name leaks", async () => {
      const { byName, findRecordById } = buildResolvingTools({ inScope: () => false });
      const summary = await byName.get("update_entity")!.summarise!({
        type: "articles",
        id: MARCUS,
        fields: { name: "x" },
      });
      expect(summary).toBe("Update the articles record (not found) (name).");
      expect(summary).not.toMatch(UUID_LIKE);
      // the record is never read: the scope guard rejects first
      expect(findRecordById).not.toHaveBeenCalled();
    });
  });

  describe("approval proposals resolve names and hide the scope", () => {
    it("create marks only writable string fields editable", async () => {
      const catalog = {
        getAllChatEnabledEntities: () => [articleLimited],
        getEntityDetail: (type: string) => (type === "articles" ? articleLimited : null),
      };
      const definitions = new EntityWriteTools(
        catalog as any,
        { get: () => undefined } as any,
        { isInScope: async () => true } as any,
      ).buildDefinitions(ctx as any, []);
      const create = definitions.find((d) => d.tool.name === "create_entity")!;

      const proposal: any = await create.present!({
        type: "articles",
        fields: { name: "Marcus", description: 7, tldr: "Generated.", unknown: "x" },
      });

      expect(proposal.editable).toEqual({ name: "text" });
    });

    it("create resolves relationships and strips the scope relationship", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("create_entity")!.present!({
        type: "articles",
        fields: { name: "Marcus", description: "A guard." },
        relationships: { project: "proj-1", related: ZOE },
      });

      expect(proposal).toEqual({
        type: "articles",
        attributes: { name: "Marcus", description: "A guard." },
        relationships: { related: [{ id: ZOE, type: "articles", label: "Zoe" }] },
        editable: { name: "text", description: "text" },
      });
    });

    it("create accepts an array of ids for one relationship", async () => {
      const { byName } = buildResolvingTools();
      const proposal: any = await byName.get("create_entity")!.present!({
        type: "articles",
        fields: { name: "Marcus" },
        relationships: { related: [ZOE, BOB] },
      });

      expect(proposal.relationships.related).toEqual([
        { id: ZOE, type: "articles", label: "Zoe" },
        { id: BOB, type: "articles", label: "Bob" },
      ]);
    });

    it("create omits relationships entirely when only the scope was supplied", async () => {
      const { byName } = buildResolvingTools();
      const proposal: any = await byName.get("create_entity")!.present!({
        type: "articles",
        fields: { name: "Marcus" },
        relationships: { project: "proj-1" },
      });

      expect(proposal).toEqual({ type: "articles", attributes: { name: "Marcus" }, editable: { name: "text" } });
    });

    it("update carries the resolved target and the raw attributes", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("update_entity")!.present!({
        type: "articles",
        id: MARCUS,
        fields: { description: "New notes." },
      });

      expect(proposal).toEqual({
        type: "articles",
        target: { id: MARCUS, type: "articles", label: "Marcus" },
        attributes: { description: "New notes." },
      });
    });

    it("delete carries the resolved target only", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("delete_entity")!.present!({ type: "articles", id: MARCUS });

      expect(proposal).toEqual({ type: "articles", target: { id: MARCUS, type: "articles", label: "Marcus" } });
    });

    it("link carries the relationship name and the resolved targets", async () => {
      const { byName } = buildResolvingTools();
      const proposal = await byName.get("link_entities")!.present!({
        type: "articles",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE, BOB],
      });

      expect(proposal).toEqual({
        type: "articles",
        target: { id: MARCUS, type: "articles", label: "Marcus" },
        relationship: "related",
        targets: [
          { id: ZOE, type: "articles", label: "Zoe" },
          { id: BOB, type: "articles", label: "Bob" },
        ],
      });
    });

    it("labels an unresolvable reference (not found) and keeps the id for keys only", async () => {
      const { byName } = buildResolvingTools();
      const proposal: any = await byName.get("link_entities")!.present!({
        type: "articles",
        id: GHOST,
        relationship: "related",
        targetIds: [GHOST],
      });

      expect(proposal.target).toEqual({ id: GHOST, type: "articles", label: "(not found)" });
      expect(proposal.targets).toEqual([{ id: GHOST, type: "articles", label: "(not found)" }]);
    });

    it("prefers the catalog summary over the record name", async () => {
      const catalog = {
        getAllChatEnabledEntities: () => [articleRelated],
        getEntityDetail: () => ({ ...articleRelated, summary: (data: any) => `${data.name} the Guard` }),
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

      const summary = await byName.get("delete_entity")!.summarise!({ type: "articles", id: MARCUS });
      expect(summary).toBe('Delete the articles record "Marcus the Guard".');
    });

    it("never throws when the record read fails — the label degrades instead", async () => {
      const catalog = {
        getAllChatEnabledEntities: () => [articleRelated],
        getEntityDetail: () => articleRelated,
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

      await expect(byName.get("delete_entity")!.summarise!({ type: "articles", id: MARCUS })).resolves.toBe(
        "Delete the articles record (not found).",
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
  const articleRichtext = {
    ...article,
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
      getAllChatEnabledEntities: () => [articleRichtext],
      getEntityDetail: (type: string) => (type === "articles" ? articleRichtext : null),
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
      { type: "articles", fields: { name: "Marcus", description: "# Title\n\nA paragraph." } },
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
      { type: "articles", id: MARCUS, fields: { name: "# Marcus", description: "A paragraph." } },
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
    await tools.updateEntity({ type: "articles", id: MARCUS, fields: { description: document } }, ctx as any, []);

    expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe(document);
  });

  it("passes an empty richtext value through, so a field can still be cleared", async () => {
    const { tools, service } = buildRichtextTools();
    await tools.updateEntity({ type: "articles", id: MARCUS, fields: { description: "" } }, ctx as any, []);

    expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe("");
  });

  it("passes fields through unchanged when no converter is injected", async () => {
    const { tools, service } = buildRichtextTools({ withConverter: false });
    await tools.updateEntity({ type: "articles", id: MARCUS, fields: { description: "# Title" } }, ctx as any, []);

    expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe("# Title");
  });

  it("the create proposal presents a richtext field as a BlockNote document, editable as richtext", async () => {
    const { byName } = buildRichtextTools();
    const args = { type: "articles", fields: { name: "Marcus", description: "# Title\n\nA paragraph." } };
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
      type: "articles",
      fields: { description: "# Title" },
    });

    expect(proposal.attributes.description).toBe("# Title");
    expect(proposal.editable).toEqual({ description: "richtext" });
  });

  it("the create proposal keeps the raw string, still richtext, when the conversion fails", async () => {
    const { byName, tools } = buildRichtextTools();
    vi.spyOn((tools as any).blockNote, "createFromMarkdown").mockRejectedValueOnce(new Error("parse failed"));
    const proposal: any = await byName.get("create_entity")!.present!({
      type: "articles",
      fields: { description: "# Title" },
    });

    expect(proposal.attributes.description).toBe("# Title");
    expect(proposal.editable).toEqual({ description: "richtext" });
  });

  it("an update proposal has no editable map", async () => {
    const { byName } = buildRichtextTools();
    const proposal: any = await byName.get("update_entity")!.present!({
      type: "articles",
      id: MARCUS,
      fields: { name: "Zed" },
    });

    expect(proposal).not.toHaveProperty("editable");
  });

  it("create_entity merges approval edits into fields and leaves the rest of the args alone", () => {
    const { byName } = buildRichtextTools();
    const create = byName.get("create_entity")!;
    const args = {
      type: "articles",
      fields: { name: "Marcus", description: "# Old" },
      relationships: { related: ZOE },
    };

    expect(create.applyEdits!(args, { name: "Zed" })).toEqual({
      type: "articles",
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
    const args = { type: "articles", id: MARCUS, fields: { name: "# Zed", description: "# Title\n\nA paragraph." } };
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
        input: { type: "articles", ref, fields: { name: "Lantern" } },
        durationMs: 1,
        ...(error ? { error } : { written: { type: "articles", id: ZOE, ref } }),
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
      expect(schema.safeParse({ type: "articles", fields: {}, ref: "lantern" }).success).toBe(true);
      expect(schema.safeParse({ type: "articles", fields: {}, ref: "Bad Ref" }).success).toBe(false);
    });

    it("validate rejects a malformed ref, naming the allowed form", async () => {
      const { byName } = buildRichtextTools();
      const error = await byName.get("create_entity")!.validate!({ type: "articles", fields: {}, ref: "Bad Ref" });
      expect(error).toContain("Bad Ref");
      expect(error).toMatch(/a-z0-9-/);
      expect(error).toMatch(/1 to 40/);
    });

    it("validate rejects a ref already used by a create in this run, and accepts one whose create failed", async () => {
      const used = buildRichtextTools({ recorder: [createdRecord("lantern")] });
      const usedError = await used.byName.get("create_entity")!.validate!({
        type: "articles",
        fields: { name: "Another" },
        ref: "lantern",
      });
      expect(usedError).toContain('"lantern"');

      const failed = buildRichtextTools({ recorder: [createdRecord("lantern", "Write rejected.")] });
      await expect(
        failed.byName.get("create_entity")!.validate!({
          type: "articles",
          fields: { name: "Another" },
          ref: "lantern",
        }),
      ).resolves.toBeNull();
    });

    it("createEntity resolves the converted fields and saves the resolved map", async () => {
      const resolver = resolverDouble();
      const recorder = [createdRecord("lantern")];
      const { tools, service } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });

      const result: any = await tools.createEntity(
        {
          type: "articles",
          ref: "marcus",
          fields: { name: "Marcus", description: "A [Lantern](mention://articles/new:lantern)." },
        },
        THREAD_CTX as any,
        recorder,
      );

      const data = service.createFromDTO.mock.calls[0][0].data;
      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "articles", id: data.id, ref: "marcus" });
      expect(call.runHash).toBe(RUN_HASH);
      expect(call.refs.get("lantern")).toEqual({ type: "articles", id: ZOE });
      // Converted before resolving: the resolver receives a BlockNote document, not markdown.
      expect(JSON.parse(call.fields.description as string)[0].type).toBe("paragraph");
      expect(data.attributes.description).toBe(RESOLVED);
      expect(data.attributes.name).toBe("Marcus");
      expect(result).toEqual({ id: data.id, type: "articles", created: true });
    });

    it("a chip the user deleted on the card is not saved: the edited document replaces the field", async () => {
      const resolver = resolverDouble();
      resolver.resolveFields.mockImplementation(async ({ fields }: { fields: Record<string, unknown> }) => fields);
      const recorder: ToolCallRecord[] = [];
      const { byName, tools, service } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });
      const withoutChip = JSON.stringify([
        { type: "paragraph", content: [{ type: "text", text: "Carries nothing.", styles: {} }] },
      ]);

      const edited = byName.get("create_entity")!.applyEdits!(
        {
          type: "articles",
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

      await tools.createEntity({ type: "articles", fields: { name: "Marcus", description: "Text." } }, ctx as any, []);

      expect(resolver.resolveFields.mock.calls[0][0].runHash).toBeUndefined();
    });

    it("after a create with a ref, settles the pending links that point at it", async () => {
      const resolver = resolverDouble();
      const recorder: ToolCallRecord[] = [];
      const { tools } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });

      const result: any = await tools.createEntity(
        { type: "articles", ref: "lantern", fields: { name: "Lantern" } },
        THREAD_CTX as any,
        recorder,
      );

      expect(resolver.fixUpPending).toHaveBeenCalledTimes(1);
      expect(resolver.fixUpPending.mock.calls[0][0]).toMatchObject({
        ref: "lantern",
        target: { type: "articles", id: result.id },
        runHash: RUN_HASH,
      });
    });

    it("a failing fix-up still reports the record as created", async () => {
      const resolver = resolverDouble();
      resolver.fixUpPending.mockRejectedValueOnce(new Error("patch failed"));
      const { tools } = buildRichtextTools({ resolver, ctx: THREAD_CTX });

      const result: any = await tools.createEntity(
        { type: "articles", ref: "lantern", fields: { name: "Lantern" } },
        THREAD_CTX as any,
        [],
      );

      expect(result).toEqual({ id: expect.any(String), type: "articles", created: true });
    });

    it("a create without a ref or without a thread id runs no fix-up", async () => {
      const resolver = resolverDouble();
      const withThread = buildRichtextTools({ resolver, ctx: THREAD_CTX });
      await withThread.tools.createEntity({ type: "articles", fields: { name: "A" } }, THREAD_CTX as any, []);
      const noThread = buildRichtextTools({ resolver });
      await noThread.tools.createEntity({ type: "articles", ref: "a", fields: { name: "A" } }, ctx as any, []);

      expect(resolver.fixUpPending).not.toHaveBeenCalled();
    });

    it("updateEntity resolves with the record itself as self", async () => {
      const resolver = resolverDouble();
      const { tools, service } = buildRichtextTools({ resolver, ctx: THREAD_CTX });

      await tools.updateEntity(
        { type: "articles", id: MARCUS, fields: { description: "Text." } },
        THREAD_CTX as any,
        [],
      );

      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "articles", id: MARCUS });
      expect(call.runHash).toBe(RUN_HASH);
      expect(service.patchFromDTO.mock.calls[0][0].data.attributes.description).toBe(RESOLVED);
    });

    it("the create proposal shows the resolved document, with no id yet", async () => {
      const resolver = resolverDouble();
      const recorder = [createdRecord("lantern")];
      const { byName } = buildRichtextTools({ resolver, recorder, ctx: THREAD_CTX });

      const proposal: any = await byName.get("create_entity")!.present!({
        type: "articles",
        ref: "marcus",
        fields: { name: "Marcus", description: "A [Lantern](mention://articles/new:lantern)." },
      });

      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "articles", ref: "marcus" });
      // The ref created earlier in the run is handed over, so the card shows its real id.
      expect(call.refs.get("lantern")).toEqual({ type: "articles", id: ZOE });
      expect(JSON.parse(call.fields.description as string)[0].type).toBe("paragraph");
      expect(proposal.attributes.description).toBe(RESOLVED);
      expect(proposal.editable).toEqual({ name: "text", description: "richtext" });
    });

    it("the update proposal converts, resolves with the record as self, and stays read-only", async () => {
      const resolver = resolverDouble();
      const { byName } = buildRichtextTools({ resolver, ctx: THREAD_CTX });

      const proposal: any = await byName.get("update_entity")!.present!({
        type: "articles",
        id: MARCUS,
        fields: { description: "A [Lantern](mention://articles/new:lantern)." },
      });

      const call = resolver.resolveFields.mock.calls[0][0];
      expect(call.self).toEqual({ type: "articles", id: MARCUS });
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
  const ISSUE = "a1a1a1a1-5555-4b0e-9f11-0000000000b1";
  const ISSUE_B = "a1a1a1a1-5555-4b0e-9f11-0000000000b2";
  const ISSUE_C = "a1a1a1a1-5555-4b0e-9f11-0000000000b3";
  const OLD_LOC = "b2b2b2b2-6666-4b0e-9f11-0000000000c1";
  const NEW_LOC = "b2b2b2b2-6666-4b0e-9f11-0000000000c2";
  const VEY = "c3c3c3c3-7777-4b0e-9f11-0000000000d1";
  const EVENT = "d4d4d4d4-8888-4b0e-9f11-0000000000e1";
  const ITEM = "e5e5e5e5-9999-4b0e-9f11-0000000000f1";
  const ITEM_B = "e5e5e5e5-9999-4b0e-9f11-0000000000f2";

  const LINK_NAMES: Record<string, string> = {
    ...NAMES,
    [ISSUE]: "Spring Edition",
    [ISSUE_B]: "Summer Edition",
    [ISSUE_C]: "Autumn Edition",
    [OLD_LOC]: "Head Office",
    [NEW_LOC]: "Branch Office",
    [VEY]: "Vera Vey",
    [EVENT]: "Event One",
    [ITEM]: "Silver Key",
    [ITEM_B]: "Brass Lamp",
  };

  const projectRel = (sourceType: string) =>
    relationship({ name: "project", sourceType, targetType: "projects", cardinality: "one", cypherLabel: "PART_OF" });
  const relatedRel = (sourceType: string, createOnly = true) =>
    relationship({
      name: "related",
      sourceType,
      targetType: "*",
      cypherLabel: "RELATES_TO",
      polymorphic: true,
      ...(createOnly ? { createOnly: true } : {}),
    });

  const issue = {
    ...article,
    type: "issues",
    owner: undefined,
    linksOnly: true,
    writableFields: [],
    writableRelationships: ["happensAtLocation", "highlightArticles", "enabledByIssues"],
    singleRelationships: ["happensAtLocation"],
    relationships: [
      projectRel("issues"),
      relationship({ name: "happensAtLocation", sourceType: "issues", targetType: "locations" }),
      relationship({
        name: "highlightArticles",
        sourceType: "issues",
        targetType: "articles",
        edgeFields: [{ name: "highlightDescription", type: "string", required: true }],
      }),
      relationship({ name: "enabledByIssues", sourceType: "issues", targetType: "issues" }),
      relationship({ name: "knives", sourceType: "issues", targetType: "knives", readOnly: true }),
    ],
  } as any;

  /** Writable, with a page-linkable `related`. */
  const articlePage = { ...article, relationships: [projectRel("articles"), relatedRel("articles")] } as any;
  /** Not writable, but page-linkable: `related` is create-only. */
  const events = { ...article, type: "events", writable: false, relationships: [relatedRel("events")] } as any;
  const items = { ...article, type: "items", writable: false, relationships: [relatedRel("items")] } as any;
  /** Page-linkable through the writer, but its descriptor declares no `chat.related`. */
  const authors = { ...article, type: "authors", writable: false, relationships: [relatedRel("authors")] } as any;

  const issueRecord = () => ({
    id: ISSUE,
    name: LINK_NAMES[ISSUE],
    happensAtLocation: [{ id: OLD_LOC, name: "Head Office" }],
    highlightArticles: [{ id: VEY, name: "Vera Vey" }],
    highlightArticlesEdgeProps: { [VEY]: { highlightDescription: "Old text" } },
    enabledByIssues: [{ id: ISSUE_B, name: "Summer Edition" }],
  });

  const makeWriter = () => ({
    types: ["articles", "items", "events"],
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
    const entities = options.entities ?? [issue, articlePage, events, items];
    const writer = options.writer === undefined ? makeWriter() : options.writer;
    const record = options.record ?? issueRecord;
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
        id === ISSUE ? record() : { id, name: LINK_NAMES[id] ?? "Someone" },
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
      'Records of type "issues" cannot be created, changed or deleted by the assistant; only their links can be changed.';

    expect(((await tools.createEntity({ type: "issues", fields: {} }, ctx as any, [])) as any).error).toBe(refusal);
    expect(((await tools.updateEntity({ type: "issues", id: ISSUE, fields: {} }, ctx as any, [])) as any).error).toBe(
      refusal,
    );
    expect(((await tools.deleteEntity({ type: "issues", id: ISSUE }, ctx as any, [])) as any).error).toBe(refusal);
    await expect(byName.get("delete_entity")!.validate!({ type: "issues", id: ISSUE })).resolves.toBe(refusal);
    expect(writeCalls(service)).toBe(0);
  });

  it("type lists per tool", () => {
    const { byName } = buildLinkTools();
    for (const name of ["create_entity", "update_entity", "delete_entity"]) {
      const description = typeDescription(byName.get(name));
      expect(description).toContain("articles");
      expect(description).not.toContain("issues");
      expect(description).not.toContain("events");
      expect(byName.get(name)!.tool.description).not.toContain("issues");
    }
    const link = typeDescription(byName.get("link_entities"));
    expect(link).toContain("issues");
    expect(link).toContain("events");
    expect(byName.get("link_entities")!.tool.description).toContain("events");
    const unlink = typeDescription(byName.get("unlink_entities"));
    expect(unlink).toContain("issues");
    expect(unlink).not.toContain("events");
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
      { type: "issues", id: ISSUE, relationship: "enabledByIssues", targetIds: [ISSUE_C] },
      ctx as any,
      [],
    );

    expect(result.linked).toBe(true);
    expect(service.patchFromDTO).toHaveBeenCalledTimes(1);
    expect(patchOf(service)).toEqual({
      type: "issues",
      id: ISSUE,
      relationships: {
        enabledByIssues: {
          data: [
            { type: "issues", id: ISSUE_B },
            { type: "issues", id: ISSUE_C },
          ],
        },
      },
    });
    expect(service.addToRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("keeps existing highlight texts when a new highlight is linked", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.linkEntities(
      {
        type: "issues",
        id: ISSUE,
        relationship: "highlightArticles",
        targetIds: [ZOE],
        edgeFields: [{ highlightDescription: "Wants the ledger" }],
      },
      ctx as any,
      [],
    );

    expect(result.linked).toBe(true);
    expect(patchOf(service).relationships.highlightArticles.data).toEqual([
      { id: VEY, type: "articles", meta: { highlightDescription: "Old text" } },
      { id: ZOE, type: "articles", meta: { highlightDescription: "Wants the ledger" } },
    ]);
  });

  describe("edge-field refusals", () => {
    const link = (overrides: Record<string, unknown>) => ({
      type: "issues",
      id: ISSUE,
      relationship: "highlightArticles",
      targetIds: [ZOE],
      ...overrides,
    });

    it("refuses a required edge field that is blank", async () => {
      const { byName, service } = buildLinkTools();
      const expected = 'Relationship "highlightArticles" needs "highlightDescription" for every record linked.';
      await expect(
        byName.get("link_entities")!.validate!(link({ edgeFields: [{ highlightDescription: "   " }] })),
      ).resolves.toBe(expected);
      await expect(byName.get("link_entities")!.validate!(link({}))).resolves.toBe(expected);
      expect(writeCalls(service)).toBe(0);
    });

    it("refuses an unknown edge-field key", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(link({ edgeFields: [{ highlightDescription: "x", mood: "grim" }] })),
      ).resolves.toBe(
        'Relationship "highlightArticles" has no edge field "mood". Edge fields: [highlightDescription].',
      );
    });

    it("refuses a wrong value type", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(link({ edgeFields: [{ highlightDescription: 42 }] })),
      ).resolves.toBe('Edge field "highlightDescription" on relationship "highlightArticles" must be a string.');
    });

    it("refuses an edgeFields length mismatch", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(
          link({ targetIds: [ZOE, BOB], edgeFields: [{ highlightDescription: "x" }] }),
        ),
      ).resolves.toBe("edgeFields must have one entry per id in targetIds.");
    });

    it("refuses edgeFields on a relationship without edge fields", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!(
          link({ relationship: "enabledByIssues", targetIds: [ISSUE_C], edgeFields: [{ x: "y" }] }),
        ),
      ).resolves.toBe('Relationship "enabledByIssues" has no edge fields.');
    });
  });

  it("single link replaces and presents the record it replaces", async () => {
    const { tools, service, byName } = buildLinkTools();
    const args = { type: "issues", id: ISSUE, relationship: "happensAtLocation", targetIds: [NEW_LOC] };

    await expect(byName.get("link_entities")!.validate!(args)).resolves.toBeNull();
    const proposal: any = await byName.get("link_entities")!.present!(args);
    expect(proposal.replaces).toEqual([{ id: OLD_LOC, type: "locations", label: "Head Office" }]);
    expect(proposal.targets).toEqual([{ id: NEW_LOC, type: "locations", label: "Branch Office" }]);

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
      type: "issues",
      id: ISSUE,
      relationship: "enabledByIssues",
      targetIds: [ISSUE_C],
    });
    expect(proposal).not.toHaveProperty("replaces");
    expect(proposal).not.toHaveProperty("editable");
  });

  it("single link to the current record is refused", async () => {
    const { byName } = buildLinkTools();
    await expect(
      byName.get("link_entities")!.validate!({
        type: "issues",
        id: ISSUE,
        relationship: "happensAtLocation",
        targetIds: [OLD_LOC],
      }),
    ).resolves.toBe("Already linked: Head Office");
  });

  it("single link with two ids is refused", async () => {
    const { byName } = buildLinkTools();
    await expect(
      byName.get("link_entities")!.validate!({
        type: "issues",
        id: ISSUE,
        relationship: "happensAtLocation",
        targetIds: [NEW_LOC, OLD_LOC],
      }),
    ).resolves.toBe('Relationship "happensAtLocation" on issues holds a single record; link exactly one.');
  });

  it("unlink of a single link is refused", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.unlinkEntities(
      { type: "issues", id: ISSUE, relationship: "happensAtLocation", targetIds: [OLD_LOC] },
      ctx as any,
      [],
    );
    expect(result.error).toBe(
      'Relationship "happensAtLocation" on issues holds a single record and cannot be cleared. Link a different record instead.',
    );
    expect(writeCalls(service)).toBe(0);
  });

  it("create_entity refuses two ids on a single link", async () => {
    const articleSingle = {
      ...article,
      relationships: [
        projectRel("articles"),
        relationship({ name: "home", targetType: "locations", cypherLabel: "LIVES_AT" }),
      ],
      singleRelationships: ["home"],
    } as any;
    const { byName } = buildLinkTools({ entities: [articleSingle], writer: null });
    await expect(
      byName.get("create_entity")!.validate!({
        type: "articles",
        fields: { name: "Marcus" },
        relationships: { home: [OLD_LOC, NEW_LOC] },
      }),
    ).resolves.toBe('Relationship "home" on articles holds a single record; link exactly one.');
    await expect(
      byName.get("create_entity")!.validate!({
        type: "articles",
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
          type: "issues",
          id: ISSUE,
          relationship: "highlightArticles",
          targetIds: [VEY],
          edgeFields: [{ highlightDescription: "Again" }],
        }),
      ).resolves.toBe("Already linked: Vera Vey");
    });

    it("unlink of a record not linked", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("unlink_entities")!.validate!({
          type: "issues",
          id: ISSUE,
          relationship: "highlightArticles",
          targetIds: [ZOE],
        }),
      ).resolves.toBe("Not linked: Zoe");
    });

    it("duplicate id in targetIds is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "issues",
          id: ISSUE,
          relationship: "enabledByIssues",
          targetIds: [ISSUE_C, ISSUE_C],
        }),
      ).resolves.toBe("targetIds lists the same record more than once.");
    });

    it("self link on a same-type relationship is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "issues",
          id: ISSUE,
          relationship: "enabledByIssues",
          targetIds: [ISSUE],
        }),
      ).resolves.toBe("A record cannot be linked to itself.");
    });

    it("readOnly relationship is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("link_entities")!.validate!({
          type: "issues",
          id: ISSUE,
          relationship: "knives",
          targetIds: [ZOE],
        }),
      ).resolves.toContain("read-only");
    });
  });

  it("unlink goes through patchFromDTO with the record removed", async () => {
    const { tools, service } = buildLinkTools({
      record: () => ({
        ...issueRecord(),
        enabledByIssues: [
          { id: ISSUE_B, name: "Summer Edition" },
          { id: ISSUE_C, name: "Autumn Edition" },
        ],
      }),
    });
    const result: any = await tools.unlinkEntities(
      { type: "issues", id: ISSUE, relationship: "enabledByIssues", targetIds: [ISSUE_B] },
      ctx as any,
      [],
    );
    expect(result.unlinked).toBe(true);
    expect(patchOf(service).relationships.enabledByIssues.data).toEqual([{ type: "issues", id: ISSUE_C }]);
    expect(service.removeFromRelationshipFromDTO).not.toHaveBeenCalled();
  });

  it("unlinking the only linked record sends an empty list", async () => {
    const { tools, service } = buildLinkTools();
    const result: any = await tools.unlinkEntities(
      { type: "issues", id: ISSUE, relationship: "highlightArticles", targetIds: [VEY] },
      ctx as any,
      [],
    );
    expect(result.unlinked).toBe(true);
    expect(patchOf(service).relationships.highlightArticles.data).toEqual([]);
  });

  it("link_entities is offered when only create-only related types exist", () => {
    const { byName } = buildLinkTools({ entities: [events, items] });
    expect([...byName.keys()]).toEqual(["link_entities"]);
  });

  describe("page links (related)", () => {
    const pageArgs = (overrides: Record<string, unknown> = {}) => ({
      type: "events",
      id: EVENT,
      relationship: "related",
      targetIds: [ITEM],
      targetTypes: ["items"],
      ...overrides,
    });

    it("related link on a non-writable type when the writer is bound", async () => {
      const { tools, byName, writer, service } = buildLinkTools();

      await expect(byName.get("link_entities")!.validate!(pageArgs())).resolves.toBeNull();
      expect(writer!.check).toHaveBeenCalledWith({
        source: { type: "events", id: EVENT },
        targets: [{ type: "items", id: ITEM }],
      });

      const result: any = await tools.linkEntities(
        pageArgs({ targetIds: [ITEM, VEY], targetTypes: ["items", "articles"] }) as any,
        ctx as any,
        [],
      );
      expect(result.linked).toBe(true);
      expect(writer!.link.mock.calls.map((call) => call[0])).toEqual([
        { source: { type: "events", id: EVENT }, target: { type: "items", id: ITEM } },
        { source: { type: "events", id: EVENT }, target: { type: "articles", id: VEY } },
      ]);
      expect(writeCalls(service)).toBe(0);
    });

    it("related refuses a target type outside writer.types", async () => {
      const { byName, writer } = buildLinkTools({ entities: [issue, articlePage, events, items, authors] });
      await expect(byName.get("link_entities")!.validate!(pageArgs({ targetTypes: ["authors"] }))).resolves.toBe(
        'Records of type "authors" cannot be linked through "related".',
      );
      expect(writer!.check).not.toHaveBeenCalled();
    });

    it("related refuses a target type without chat.related", async () => {
      const itemsPlain = { ...items, relationships: [] };
      const { byName } = buildLinkTools({ entities: [issue, articlePage, events, itemsPlain] });
      await expect(byName.get("link_entities")!.validate!(pageArgs())).resolves.toBe(
        'Records of type "items" cannot be linked through "related".',
      );
    });

    it("related scope-checks each target with its own targetTypes[i]", async () => {
      const { byName, scopeGuard } = buildLinkTools();
      await byName.get("link_entities")!.validate!(
        pageArgs({ targetIds: [ITEM, VEY], targetTypes: ["items", "articles"] }),
      );
      const checked = scopeGuard.isInScope.mock.calls.map((call) => [call[0].type, call[0].id]);
      expect(checked).toEqual(
        expect.arrayContaining([
          ["events", EVENT],
          ["items", ITEM],
          ["articles", VEY],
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
        byName.get("link_entities")!.validate!(pageArgs({ targetIds: [EVENT], targetTypes: ["events"] })),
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
      writer.link.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Project mismatch."));
      const { tools } = buildLinkTools({ writer });
      const result: any = await tools.linkEntities(
        pageArgs({ targetIds: [ITEM, ITEM_B, VEY], targetTypes: ["items", "items", "articles"] }) as any,
        ctx as any,
        [],
      );
      expect(writer.link).toHaveBeenCalledTimes(2);
      expect(result.error).toBe("Linked: Silver Key. Not linked: Brass Lamp, Vera Vey. Project mismatch.");
    });

    it("related unlink is refused", async () => {
      const { byName } = buildLinkTools();
      await expect(
        byName.get("unlink_entities")!.validate!({
          type: "articles",
          id: MARCUS,
          relationship: "related",
          targetIds: [ITEM],
        }),
      ).resolves.toBe("Page links can only be created by the assistant.");
    });

    it("related presents each target with its own type", async () => {
      const { byName } = buildLinkTools();
      const proposal: any = await byName.get("link_entities")!.present!(
        pageArgs({ targetIds: [ITEM, VEY], targetTypes: ["items", "articles"] }),
      );
      expect(proposal.target).toEqual({ id: EVENT, type: "events", label: "Event One" });
      expect(proposal.targets).toEqual([
        { id: ITEM, type: "items", label: "Silver Key" },
        { id: VEY, type: "articles", label: "Vera Vey" },
      ]);
    });
  });

  it("link_entities applyEdits writes edge edits back", async () => {
    const { byName } = buildLinkTools();
    const link = byName.get("link_entities")!;
    const args = {
      type: "issues",
      id: ISSUE,
      relationship: "highlightArticles",
      targetIds: [BOB, ZOE],
      edgeFields: [{ highlightDescription: "Bob's" }, { highlightDescription: "Zoe's" }],
    };

    const edited = link.applyEdits!(args, { [`edge:${ZOE}:highlightDescription`]: "Edited", "not-an-edge": "x" });
    expect(edited.edgeFields).toEqual([{ highlightDescription: "Bob's" }, { highlightDescription: "Edited" }]);
    expect(args.edgeFields[1].highlightDescription).toBe("Zoe's");

    const proposal: any = await link.present!(args);
    expect(proposal.attributes[`edge:${ZOE}:highlightDescription`]).toBe("Zoe's");
    expect(proposal.editable[`edge:${ZOE}:highlightDescription`]).toBe("text");
    expect(proposal.editable[`edge:${BOB}:highlightDescription`]).toBe("text");
  });

  it("link_entities shows a non-string edge field read-only and keeps string ones editable", async () => {
    const weighted = {
      ...issue,
      relationships: issue.relationships.map((candidate: any) =>
        candidate.name === "highlightArticles"
          ? {
              ...candidate,
              edgeFields: [...candidate.edgeFields, { name: "weight", type: "number", required: false }],
            }
          : candidate,
      ),
    };
    const { byName } = buildLinkTools({ entities: [weighted, articlePage, events, items] });
    const proposal: any = await byName.get("link_entities")!.present!({
      type: "issues",
      id: ISSUE,
      relationship: "highlightArticles",
      targetIds: [ZOE],
      edgeFields: [{ highlightDescription: "Zoe's", weight: 3 }],
    });
    expect(proposal.attributes[`edge:${ZOE}:weight`]).toBe(3);
    expect(proposal.editable[`edge:${ZOE}:weight`]).toBeUndefined();
    expect(proposal.editable[`edge:${ZOE}:highlightDescription`]).toBe("text");
  });

  it("with no writer bound and no edge fields, related stays read-only and the link schema is unchanged", async () => {
    const articlePolymorphic = {
      ...article,
      relationships: [projectRel("articles"), relatedRel("articles", false)],
    } as any;
    const { byName } = buildLinkTools({ entities: [articlePolymorphic], writer: null });
    await expect(
      byName.get("link_entities")!.validate!({
        type: "articles",
        id: MARCUS,
        relationship: "related",
        targetIds: [ZOE],
      }),
    ).resolves.toBe('Relationship "related" on articles is read-only and cannot be written.');

    const legacy = buildTools(articleLimited);
    expect(Object.keys((legacy.byName.get("link_entities")!.tool.schema as any).shape)).toEqual([
      "type",
      "id",
      "relationship",
      "targetIds",
    ]);
  });

  it("link_entities needs update permission, for page links and typed links alike", async () => {
    const denyUpdate = { can: vi.fn(async ({ action }: { action: string }) => action !== "update") };
    const refusal = { error: "You lack update permission on articles." };

    const page = buildLinkTools({ permissions: denyUpdate });
    expect(
      await page.tools.linkEntities(
        { type: "articles", id: MARCUS, relationship: "related", targetIds: [ITEM], targetTypes: ["items"] },
        ctx as any,
        [],
      ),
    ).toEqual(refusal);
    expect(page.writer!.link).not.toHaveBeenCalled();

    const typed = buildTools(articleLimited, denyUpdate);
    expect(
      await typed.tools.linkEntities(
        { type: "articles", id: MARCUS, relationship: "issues", targetIds: [ZOE] },
        ctx as any,
        [],
      ),
    ).toEqual(refusal);
    expect(writeCalls(typed.service)).toBe(0);
  });
});

describe("EntityWriteTools — write permission", () => {
  const permissions = { can: vi.fn(async ({ action }: { action: string }) => action !== "delete") };
  const { tools, service, byName } = buildTools(article, permissions);
  const deleteTool = byName.get("delete_entity")!;
  const toolsWithout = buildTools(article, null).tools;

  it("refuses a delete the user's grant does not allow, at validate and at execute", async () => {
    expect(await deleteTool.validate!({ type: "articles", id: "n1" })).toBe("You lack delete permission on articles.");
    expect(await tools.deleteEntity({ type: "articles", id: "n1" }, ctx as any, [])).toEqual({
      error: "You lack delete permission on articles.",
    });
    expect(service.delete).not.toHaveBeenCalled();
  });

  it("checks create, update and update-for-links with the run's company", async () => {
    await tools.createEntity({ type: "articles", fields: { name: "x" } }, ctx as any, []);
    await tools.updateEntity({ type: "articles", id: "n1", fields: { name: "y" } }, ctx as any, []);
    expect(permissions.can.mock.calls.map(([p]) => p.action)).toEqual(expect.arrayContaining(["create", "update"]));
    for (const [p] of permissions.can.mock.calls) {
      expect(p).toMatchObject({ userId: "u", companyId: "c", moduleId: "m-article" });
    }
  });

  it("refuses create, update and link at validate, before the approval card", async () => {
    const denyAll = { can: vi.fn(async () => false) };
    const denied = buildTools(article, denyAll).byName;
    expect(await denied.get("create_entity")!.validate!({ type: "articles", fields: { name: "x" } })).toBe(
      "You lack create permission on articles.",
    );
    expect(await denied.get("update_entity")!.validate!({ type: "articles", id: "n1", fields: { name: "y" } })).toBe(
      "You lack update permission on articles.",
    );
    const deniedLinks = buildTools(articleLimited, denyAll).byName;
    expect(
      await deniedLinks.get("link_entities")!.validate!({
        type: "articles",
        id: MARCUS,
        relationship: "issues",
        targetIds: [ZOE],
      }),
    ).toBe("You lack update permission on articles.");
  });

  it("refuses every write when no permission service was injected", async () => {
    expect(await toolsWithout.createEntity({ type: "articles", fields: { name: "x" } }, ctx as any, [])).toEqual({
      error: "You lack create permission on articles.",
    });
  });
});

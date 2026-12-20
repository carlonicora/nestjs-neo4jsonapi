import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import type { EntityServiceRegistry } from "../../../../common/registries/entity.service.registry";
import type { AbstractService } from "../../../../core/neo4j/abstracts/abstract.service";
import type { CatalogEntity } from "../../../graph/interfaces/graph.catalog.interface";
import type { GraphCatalogService } from "../../../graph/services/graph.catalog.service";
import type { GraphSearchService } from "../../../graph/services/graph.search.service";
import type { ScopeGuard } from "../../../graph/services/scope.guard";
import type { ToolCallRecord, UserContext } from "../../../graph/tools/tool.factory";
import type { RbacPermissionService } from "../../../../foundations/rbac/services/rbac-permission.service";
import { MentionLinkResolver } from "../mention-link.resolver";

const HASH = "1a2b3c4d";
const FOREIGN = "9f9f9f9f";

const entityOf = (type: string): CatalogEntity =>
  ({
    type,
    moduleId: `m-${type}`,
    description: type,
    fields: [
      { name: "name", type: "string" },
      { name: "description", type: "string", kind: { type: "richtext" } },
    ],
    relationships: [],
    nodeName: type,
    labelName: type,
  }) as unknown as CatalogEntity;

const doc = (...mentions: Array<{ id: string; entityType: string; alias: string }>) =>
  JSON.stringify([
    {
      type: "paragraph",
      content: [{ type: "text", text: "See ", styles: {} }, ...mentions.map((props) => ({ type: "mention", props }))],
    },
  ]);

const plainDoc = (value: string) =>
  JSON.stringify([{ type: "paragraph", content: [{ type: "text", text: value, styles: {} }] }]);
const nodeOf = (serialised: unknown) => (JSON.parse(serialised as string) as any[])[0].content[1];

type ServiceDouble = Mocked<Pick<AbstractService<any, any>, "findRecordById" | "patchFromDTO" | "restrictWrites">>;

describe("MentionLinkResolver", () => {
  let catalog: Mocked<GraphCatalogService>;
  let registry: Mocked<EntityServiceRegistry>;
  let scopeGuard: Mocked<ScopeGuard>;
  let search: Mocked<Pick<GraphSearchService, "findNamedInText">>;
  let permissions: { can: ReturnType<typeof vi.fn> };
  let services: Record<string, ServiceDouble>;
  let stored: Record<string, Record<string, unknown> | null>;
  let hidden: Set<string>;
  let resolver: MentionLinkResolver;
  const ctx: UserContext = {
    companyId: "c",
    userId: "u",
    userModuleIds: ["m"],
    scopeId: "proj",
    scopeType: "projects",
  };
  const articles = entityOf("articles");

  const serviceFor = (type: string): ServiceDouble => ({
    findRecordById: vi.fn(async ({ id }: { id: string }) => stored[`${type}/${id}`] ?? null),
    restrictWrites: vi.fn(async (data: any) => data),
    patchFromDTO: vi.fn(async () => ({}) as any),
  });

  beforeEach(() => {
    hidden = new Set();
    stored = {};
    services = { articles: serviceFor("articles"), items: serviceFor("items") };
    catalog = {
      getEntityDetail: vi.fn((type: string) =>
        hidden.has(type) || !["articles", "items"].includes(type) ? null : entityOf(type),
      ),
    } as unknown as Mocked<GraphCatalogService>;
    registry = {
      get: vi.fn((type: string) => services[type] as unknown as AbstractService<any, any> | undefined),
    } as unknown as Mocked<EntityServiceRegistry>;
    scopeGuard = { isInScope: vi.fn(async () => true) } as unknown as Mocked<ScopeGuard>;
    search = { findNamedInText: vi.fn(async () => []) };
    // Allow-all: the user may update every module unless a test says otherwise.
    permissions = { can: vi.fn(async () => true) };
    resolver = new MentionLinkResolver(
      catalog,
      registry,
      scopeGuard,
      search as unknown as GraphSearchService,
      permissions as unknown as RbacPermissionService,
    );
  });

  const resolve = (
    mention: { id: string; entityType: string; alias: string },
    opts: { refs?: Map<string, { type: string; id: string }>; runHash?: string; self?: any; ctx?: UserContext } = {},
  ) =>
    resolver
      .resolveFields({
        entity: articles,
        fields: { description: doc(mention), name: "Self" },
        self: opts.self ?? { type: "articles", id: "self-id", ref: "me" },
        refs: opts.refs ?? new Map(),
        runHash: "runHash" in opts ? opts.runHash : HASH,
        ctx: opts.ctx ?? ctx,
      })
      .then((fields) => {
        expect(fields.name).toBe("Self");
        return nodeOf(fields.description);
      });

  describe("resolveFields", () => {
    it("flattens a link to the record being written (its own id)", async () => {
      expect(await resolve({ id: "self-id", entityType: "articles", alias: "Me" })).toEqual({
        type: "text",
        text: "Me",
        styles: {},
      });
    });

    it("flattens a link to the record being written (new:<own ref>)", async () => {
      expect((await resolve({ id: "new:me", entityType: "articles", alias: "Me" })).type).toBe("text");
    });

    it("keeps a found, in-scope real id unchanged, alias untouched", async () => {
      stored["items/i1"] = { id: "i1", name: "Saved" };
      const node = await resolve({ id: "i1", entityType: "items", alias: "My alias" });
      expect(node).toEqual({ type: "mention", props: { id: "i1", entityType: "items", alias: "My alias" } });
    });

    it("flattens a real id whose record is not found", async () => {
      expect(await resolve({ id: "gone", entityType: "items", alias: "Gone" })).toEqual({
        type: "text",
        text: "Gone",
        styles: {},
      });
    });

    it("flattens a new:<key> whose ref resolves to the record being written (update of the record created with that ref)", async () => {
      stored["articles/self-id"] = { id: "self-id", name: "Me" };
      const node = await resolve(
        { id: "new:a", entityType: "articles", alias: "Me" },
        { refs: new Map([["a", { type: "articles", id: "self-id" }]]), self: { type: "articles", id: "self-id" } },
      );
      expect(node).toEqual({ type: "text", text: "Me", styles: {} });
    });

    it("flattens a real id whose record exists under another type (wrong entityType)", async () => {
      // i1 is an item; a link claiming it is an article is looked up through the articles service and not found.
      stored["items/i1"] = { id: "i1", name: "Saved" };
      expect(await resolve({ id: "i1", entityType: "articles", alias: "Wrong" })).toEqual({
        type: "text",
        text: "Wrong",
        styles: {},
      });
      expect(services.articles.findRecordById).toHaveBeenCalledWith({ id: "i1" });
    });

    it("flattens a real id out of scope", async () => {
      stored["items/i1"] = { id: "i1", name: "Saved" };
      scopeGuard.isInScope.mockResolvedValue(false);
      expect((await resolve({ id: "i1", entityType: "items", alias: "X" })).type).toBe("text");
    });

    it("flattens a real id of a type with no service", async () => {
      hidden = new Set();
      catalog.getEntityDetail.mockImplementation(() => entityOf("ghosts"));
      expect((await resolve({ id: "g1", entityType: "ghosts", alias: "X" })).type).toBe("text");
      expect(registry.get).toHaveBeenCalledWith("ghosts");
    });

    it("resolves new:<key> to the ref's record with its saved name", async () => {
      stored["items/i1"] = { id: "i1", name: "Lantern of Saved" };
      const node = await resolve(
        { id: "new:lantern", entityType: "items", alias: "Lantern" },
        { refs: new Map([["lantern", { type: "items", id: "i1" }]]) },
      );
      expect(node.props).toEqual({ id: "i1", entityType: "items", alias: "Lantern of Saved" });
    });

    it("flattens new:<key> when the ref's type differs", async () => {
      stored["items/i1"] = { id: "i1", name: "Saved" };
      const node = await resolve(
        { id: "new:lantern", entityType: "articles", alias: "Lantern" },
        { refs: new Map([["lantern", { type: "items", id: "i1" }]]) },
      );
      expect(node.type).toBe("text");
    });

    it("flattens new:<key> when the ref's record is gone", async () => {
      const node = await resolve(
        { id: "new:lantern", entityType: "items", alias: "Lantern" },
        { refs: new Map([["lantern", { type: "items", id: "i1" }]]) },
      );
      expect(node.type).toBe("text");
    });

    it("stores new:<key> with no ref yet as new:<runHash>:<key>", async () => {
      const node = await resolve({ id: "new:lantern", entityType: "items", alias: "Lantern" });
      expect(node.props.id).toBe(`new:${HASH}:lantern`);
    });

    it("flattens new:<key> with no ref and no runHash", async () => {
      const node = await resolve({ id: "new:lantern", entityType: "items", alias: "Lantern" }, { runHash: undefined });
      expect(node.type).toBe("text");
    });

    it("leaves another run's pending id unchanged", async () => {
      const node = await resolve({ id: `new:${FOREIGN}:x`, entityType: "items", alias: "X" });
      expect(node.props.id).toBe(`new:${FOREIGN}:x`);
    });

    it("resolves new:<own hash>:<key> with a known ref", async () => {
      stored["items/i1"] = { id: "i1", name: "Saved" };
      const node = await resolve(
        { id: `new:${HASH}:lantern`, entityType: "items", alias: "Lantern" },
        { refs: new Map([["lantern", { type: "items", id: "i1" }]]) },
      );
      expect(node.props).toEqual({ id: "i1", entityType: "items", alias: "Saved" });
    });

    it("keeps new:<own hash>:<key> with no ref exactly as is", async () => {
      const node = await resolve({ id: `new:${HASH}:lantern`, entityType: "items", alias: "Lantern" });
      expect(node.props.id).toBe(`new:${HASH}:lantern`);
    });

    it("flattens new:<own hash>:<own ref>", async () => {
      expect((await resolve({ id: `new:${HASH}:me`, entityType: "articles", alias: "Me" })).type).toBe("text");
    });

    it("flattens a type the catalog hides from this user, before the registry, also unscoped", async () => {
      stored["items/i1"] = { id: "i1", name: "Saved" };
      hidden.add("items");
      const unscoped: UserContext = { companyId: "c", userId: "u", userModuleIds: ["m"] };
      const node = await resolve({ id: "i1", entityType: "items", alias: "X" }, { ctx: unscoped });
      expect(node.type).toBe("text");
      expect(catalog.getEntityDetail).toHaveBeenCalledWith("items", ["m"]);
      expect(registry.get).not.toHaveBeenCalled();
    });
  });

  describe("plain names of the run's records (safety net)", () => {
    it("links a record created earlier in the run that the new record names in plain text", async () => {
      stored["articles/D"] = { id: "D", name: "Draco" };
      const fields = await resolver.resolveFields({
        entity: articles,
        fields: { description: plainDoc("She thinks Draco is evil.") },
        self: { type: "articles", id: "H", ref: "hermione" },
        refs: new Map([["draco", { type: "articles", id: "D" }]]),
        runHash: HASH,
        ctx,
      });
      expect(JSON.parse(fields.description as string)[0].content).toEqual([
        { type: "text", text: "She thinks ", styles: {} },
        { type: "mention", props: { id: "D", entityType: "articles", alias: "Draco" } },
        { type: "text", text: " is evil.", styles: {} },
      ]);
    });

    it("never links the record to itself, nor a record from outside the run", async () => {
      stored["articles/H"] = { id: "H", name: "Hermione" };
      stored["articles/X"] = { id: "X", name: "Ron" };
      const value = plainDoc("Hermione distrusts Ron.");
      const fields = await resolver.resolveFields({
        entity: articles,
        fields: { description: value },
        self: { type: "articles", id: "H", ref: "hermione" },
        refs: new Map([["hermione", { type: "articles", id: "H" }]]),
        runHash: HASH,
        ctx,
      });
      expect(fields.description).toBe(value);
    });

    it("does not link a run record the user cannot reach", async () => {
      stored["articles/D"] = { id: "D", name: "Draco" };
      scopeGuard.isInScope.mockResolvedValue(false);
      const value = plainDoc("Draco");
      const fields = await resolver.resolveFields({
        entity: articles,
        fields: { description: value },
        self: { type: "articles", id: "H" },
        refs: new Map([["draco", { type: "articles", id: "D" }]]),
        runHash: HASH,
        ctx,
      });
      expect(fields.description).toBe(value);
    });

    it("links an existing record the new record names in plain text, passing the user's scope", async () => {
      search.findNamedInText.mockResolvedValue([{ type: "articles", id: "DR", name: "Draco" }]);
      const fields = await resolver.resolveFields({
        entity: articles,
        fields: { description: plainDoc("Hermione's sister and Draco's lover.") },
        self: { type: "articles", id: "J", ref: "jan" },
        refs: new Map(),
        runHash: HASH,
        ctx,
      });
      expect(search.findNamedInText).toHaveBeenCalledWith({
        text: "Hermione's sister and Draco's lover.",
        companyId: "c",
        userModuleIds: ["m"],
        scopeId: "proj",
        scopeType: "projects",
      });
      expect(JSON.parse(fields.description as string)[0].content[1]).toEqual({
        type: "mention",
        props: { id: "DR", entityType: "articles", alias: "Draco" },
      });
    });

    it("leaves a name two existing records share as text, and never links the record itself", async () => {
      search.findNamedInText.mockResolvedValue([
        { type: "articles", id: "A1", name: "Ash" },
        { type: "locations", id: "A2", name: "Ash" },
        { type: "articles", id: "J", name: "Jan" },
      ]);
      const value = plainDoc("Jan walks to Ash.");
      const fields = await resolver.resolveFields({
        entity: articles,
        fields: { description: value },
        self: { type: "articles", id: "J" },
        refs: new Map(),
        runHash: HASH,
        ctx,
      });
      expect(fields.description).toBe(value);
    });

    it("keeps the save going when the name search fails", async () => {
      search.findNamedInText.mockRejectedValue(new Error("down"));
      const value = plainDoc("Draco.");
      const fields = await resolver.resolveFields({
        entity: articles,
        fields: { description: value },
        self: { type: "articles", id: "J" },
        refs: new Map(),
        runHash: HASH,
        ctx,
      });
      expect(fields.description).toBe(value);
    });

    it("at the end of the run links a record created later than the one naming it", async () => {
      // Draco was saved first, naming Hermione before she existed.
      stored["articles/A"] = { id: "A", name: "Draco", description: plainDoc("Hermione thinks he is evil.") };
      stored["articles/H"] = { id: "H", name: "Hermione", description: plainDoc("Unrelated.") };
      const createdH: ToolCallRecord = {
        tool: "create_entity",
        input: { ref: "hermione" },
        durationMs: 1,
        written: { type: "articles", id: "H", ref: "hermione" },
      };
      await resolver.settleRun({ records: [createdA, createdH], runHash: HASH, ctx });
      expect(services.articles.patchFromDTO).toHaveBeenCalledTimes(1);
      const call = services.articles.patchFromDTO.mock.calls[0][0];
      expect(call.data.id).toBe("A");
      expect(JSON.parse(call.data.attributes!.description as string)[0].content[0]).toEqual({
        type: "mention",
        props: { id: "H", entityType: "articles", alias: "Hermione" },
      });
    });
  });

  describe("refsOf / writtenOf", () => {
    it("maps refs of successful creates and lists written records deduped", () => {
      const records: ToolCallRecord[] = [
        { tool: "create_entity", input: { ref: "a" }, durationMs: 1, written: { type: "items", id: "i1", ref: "a" } },
        {
          tool: "create_entity",
          input: { ref: "b" },
          durationMs: 1,
          error: "x",
          written: { type: "items", id: "i2", ref: "b" },
        },
        { tool: "update_entity", input: { type: "articles", id: "n1" }, durationMs: 1 },
        { tool: "update_entity", input: { type: "articles", id: "n1" }, durationMs: 1 },
        { tool: "update_entity", input: { type: "articles", id: "n2" }, durationMs: 1, error: "denied" },
      ];
      expect([...resolver.refsOf(records).entries()]).toEqual([["a", { type: "items", id: "i1" }]]);
      expect(resolver.writtenOf(records)).toEqual([
        { type: "items", id: "i1" },
        { type: "articles", id: "n1" },
      ]);
    });
  });

  const createdA: ToolCallRecord = {
    tool: "create_entity",
    input: { ref: "a" },
    durationMs: 1,
    written: { type: "articles", id: "A", ref: "a" },
  };
  const createdLantern: ToolCallRecord = {
    tool: "create_entity",
    input: { ref: "lantern" },
    durationMs: 1,
    written: { type: "items", id: "i1", ref: "lantern" },
  };

  describe("fixUpPending", () => {
    it("patches only description, to the real id and saved name", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:lantern`, entityType: "items", alias: "Lantern" }),
      };
      stored["items/i1"] = { id: "i1", name: "Saved Lantern" };
      await resolver.fixUpPending({
        ref: "lantern",
        target: { type: "items", id: "i1" },
        records: [createdA, createdLantern],
        runHash: HASH,
        ctx,
      });
      expect(services.articles.patchFromDTO).toHaveBeenCalledTimes(1);
      const call = services.articles.patchFromDTO.mock.calls[0][0];
      expect(call.data.type).toBe("articles");
      expect(call.data.id).toBe("A");
      expect(Object.keys(call.data.attributes!)).toEqual(["description"]);
      expect(nodeOf(call.data.attributes!.description).props).toEqual({
        id: "i1",
        entityType: "items",
        alias: "Saved Lantern",
      });
      expect(services.items.patchFromDTO).not.toHaveBeenCalled();
    });

    it("keeps the user's edits made in between and replaces only the pending node", async () => {
      // A was edited after the assistant saved it: new text and a second, real link.
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: JSON.stringify([
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Edited by the user, carries ", styles: {} },
              { type: "mention", props: { id: `new:${HASH}:lantern`, entityType: "items", alias: "Lantern" } },
              { type: "text", text: " and knows ", styles: {} },
              { type: "mention", props: { id: "n9", entityType: "articles", alias: "Bram" } },
            ],
          },
        ]),
      };
      stored["items/i1"] = { id: "i1", name: "Saved Lantern" };
      await resolver.fixUpPending({
        ref: "lantern",
        target: { type: "items", id: "i1" },
        records: [createdA, createdLantern],
        runHash: HASH,
        ctx,
      });
      const call = services.articles.patchFromDTO.mock.calls[0][0];
      expect(JSON.parse(call.data.attributes!.description as string)[0].content).toEqual([
        { type: "text", text: "Edited by the user, carries ", styles: {} },
        { type: "mention", props: { id: "i1", entityType: "items", alias: "Saved Lantern" } },
        { type: "text", text: " and knows ", styles: {} },
        { type: "mention", props: { id: "n9", entityType: "articles", alias: "Bram" } },
      ]);
    });

    it("does not patch a record holding no pending link", async () => {
      stored["articles/A"] = { id: "A", name: "A", description: doc({ id: "x", entityType: "items", alias: "X" }) };
      stored["items/i1"] = { id: "i1", name: "Saved" };
      await resolver.fixUpPending({
        ref: "lantern",
        target: { type: "items", id: "i1" },
        records: [createdA],
        runHash: HASH,
        ctx,
      });
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
    });

    it("skips a record that is gone, without throwing", async () => {
      stored["items/i1"] = { id: "i1", name: "Saved" };
      await expect(
        resolver.fixUpPending({
          ref: "lantern",
          target: { type: "items", id: "i1" },
          records: [createdA],
          runHash: HASH,
          ctx,
        }),
      ).resolves.toBeUndefined();
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
    });

    it("leaves a pending link of another type unchanged", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:lantern`, entityType: "articles", alias: "Lantern" }),
      };
      stored["items/i1"] = { id: "i1", name: "Saved" };
      await resolver.fixUpPending({
        ref: "lantern",
        target: { type: "items", id: "i1" },
        records: [createdA],
        runHash: HASH,
        ctx,
      });
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
    });
  });

  describe("settleRun", () => {
    it("resolves a pending link whose ref has a record", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:lantern`, entityType: "items", alias: "Lantern" }),
      };
      stored["items/i1"] = { id: "i1", name: "Saved" };
      await resolver.settleRun({ records: [createdA, createdLantern], runHash: HASH, ctx });
      const call = services.articles.patchFromDTO.mock.calls[0][0];
      expect(nodeOf(call.data.attributes!.description).props).toEqual({
        id: "i1",
        entityType: "items",
        alias: "Saved",
      });
    });

    it("flattens a pending link with an unknown ref", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:nope`, entityType: "items", alias: "Nope" }),
      };
      await resolver.settleRun({ records: [createdA], runHash: HASH, ctx });
      const call = services.articles.patchFromDTO.mock.calls[0][0];
      expect(nodeOf(call.data.attributes!.description)).toEqual({ type: "text", text: "Nope", styles: {} });
    });

    it("flattens a pending link whose ref is the record holding it", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:a`, entityType: "articles", alias: "Self" }),
      };
      await resolver.settleRun({ records: [createdA], runHash: HASH, ctx });
      const call = services.articles.patchFromDTO.mock.calls[0][0];
      expect(nodeOf(call.data.attributes!.description)).toEqual({ type: "text", text: "Self", styles: {} });
    });

    it("skips a record deleted before the run settles, without throwing", async () => {
      stored["articles/A"] = null;
      await expect(resolver.settleRun({ records: [createdA], runHash: HASH, ctx })).resolves.toBeUndefined();
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
    });

    it("leaves another run's pending link untouched, with no patch", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${FOREIGN}:x`, entityType: "items", alias: "X" }),
      };
      await resolver.settleRun({ records: [createdA], runHash: HASH, ctx });
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
    });

    it("logs a rejected patch and does not throw", async () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:nope`, entityType: "items", alias: "Nope" }),
      };
      services.articles.patchFromDTO.mockRejectedValue(new Error("boom"));
      const warn = vi.spyOn((resolver as any).logger, "warn").mockImplementation(() => undefined);
      await expect(resolver.settleRun({ records: [createdA], runHash: HASH, ctx })).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("boom"));
    });
  });

  describe("update permission", () => {
    const pendingA = () => {
      stored["articles/A"] = {
        id: "A",
        name: "A",
        description: doc({ id: `new:${HASH}:lantern`, entityType: "items", alias: "Lantern" }),
      };
      stored["items/i1"] = { id: "i1", name: "Saved Lantern" };
    };
    const records = [createdA, createdLantern];
    const runHash = HASH;
    const ref = "lantern";
    const target = { type: "items", id: "i1" };

    it("settleRun skips a record whose module the user cannot update", async () => {
      pendingA();
      const service = services.articles;
      const warn = vi.spyOn((resolver as any).logger, "warn").mockImplementation(() => undefined);
      permissions.can.mockResolvedValue(false);
      await resolver.settleRun({ records, runHash, ctx });
      expect(service.patchFromDTO).not.toHaveBeenCalled();
      expect(permissions.can).toHaveBeenCalledWith({
        userId: ctx.userId,
        moduleId: expect.any(String),
        action: "update",
        companyId: ctx.companyId,
      });
      expect(warn).toHaveBeenCalledWith("settleRun: articles/A skipped — no update permission.");
    });

    it("fixUpPending skips a record whose module the user cannot update", async () => {
      pendingA();
      const warn = vi.spyOn((resolver as any).logger, "warn").mockImplementation(() => undefined);
      permissions.can.mockResolvedValue(false);
      await resolver.fixUpPending({ ref, target, records, runHash, ctx });
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
      expect(permissions.can).toHaveBeenCalledWith({
        userId: "u",
        moduleId: "m-articles",
        action: "update",
        companyId: "c",
      });
      expect(warn).toHaveBeenCalledWith("fixUpPending: articles/A skipped — no update permission.");
    });

    it("fixUpPending patches when allowed", async () => {
      pendingA();
      const service = services.articles;
      permissions.can.mockResolvedValue(true);
      await resolver.fixUpPending({ ref, target, records, runHash, ctx });
      expect(service.patchFromDTO).toHaveBeenCalled();
    });

    it("refuses every patch when no permission service was injected", async () => {
      pendingA();
      const without = new MentionLinkResolver(catalog, registry, scopeGuard, search as unknown as GraphSearchService);
      await without.fixUpPending({ ref, target, records, runHash, ctx });
      expect(services.articles.patchFromDTO).not.toHaveBeenCalled();
    });
  });
});

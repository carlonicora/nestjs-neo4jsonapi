import { GraphCatalogService } from "../graph.catalog.service";
import { FeatureDescriptor } from "../../../../foundations/feature/entities/feature";

function descriptor(opts: Partial<any>): any {
  return {
    model: { type: opts.type, nodeName: opts.type, labelName: opts.type },
    description: opts.description,
    moduleId: opts.moduleId,
    fields: opts.fields ?? {},
    relationships: opts.relationships ?? {},
    chat: opts.chat,
  };
}

describe("GraphCatalogService", () => {
  const account = descriptor({
    type: "accounts",
    moduleId: "11111111-1111-1111-1111-111111111111",
    description: "A customer or supplier.",
    fields: {
      name: { type: "string", description: "Display name." },
      secret: { type: "string" }, // no description → invisible
    },
    relationships: {
      orders: {
        model: { type: "orders", nodeName: "order", labelName: "Order" },
        direction: "out",
        relationship: "PLACED",
        cardinality: "many",
        description: "Sales orders placed by this account.",
        reverse: { name: "account", description: "The account that placed this order." },
      },
    },
  });

  const order = descriptor({
    type: "orders",
    moduleId: "22222222-2222-2222-2222-222222222222",
    description: "A sales order.",
    fields: { total: { type: "number", description: "Total value in EUR." } },
    relationships: {},
  });

  const undescribedWidget = descriptor({
    type: "widgets",
    moduleId: "11111111-1111-1111-1111-111111111111",
    // no description → invisible
    fields: { name: { type: "string", description: "Display name." } },
  });

  const loadAll = () => [account, order, undescribedWidget];

  it("skips entities without a top-level description", () => {
    const svc = new GraphCatalogService({ loadAll } as any);
    svc.buildCatalog();
    expect(svc.hasType("widgets")).toBe(false);
    expect(svc.hasType("accounts")).toBe(true);
  });

  it("materialises reverse relationships on the target entity", () => {
    const svc = new GraphCatalogService({ loadAll } as any);
    svc.buildCatalog();
    const orderDetail = svc.getEntityDetail("orders", [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
    ]);
    expect(orderDetail?.relationships.map((r) => r.name)).toContain("account");
    const reverse = orderDetail!.relationships.find((r) => r.name === "account");
    expect(reverse?.isReverse).toBe(true);
    expect(reverse?.cypherDirection).toBe("in");
    expect(reverse?.inverseKey).toBe("orders");
  });

  it("drops fields that have no description", () => {
    const svc = new GraphCatalogService({ loadAll } as any);
    svc.buildCatalog();
    const accountDetail = svc.getEntityDetail("accounts", [
      "11111111-1111-1111-1111-111111111111",
      "22222222-2222-2222-2222-222222222222",
    ]);
    expect(accountDetail?.fields.map((f) => f.name)).toEqual(["name"]);
  });

  it("marks a time field filterable and sortable, like date and datetime", () => {
    const meeting = descriptor({
      type: "meetings",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A meeting.",
      fields: {
        startTime: { type: "time", description: "Start time of day." },
        day: { type: "date", description: "Day." },
      },
    });
    const svc = new GraphCatalogService({ loadAll: () => [meeting] } as any);
    svc.buildCatalog();
    const entity = svc.getEntityDetail("meetings", ["11111111-1111-1111-1111-111111111111"]);
    const startTime = entity?.fields.find((f) => f.name === "startTime");
    expect(startTime).toMatchObject({ type: "time", filterable: true, sortable: true });
  });

  it("compiles chat.detailFields into CatalogEntity.detailFields", () => {
    const mail = descriptor({
      type: "mails",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A mail.",
      fields: { subject: { type: "string", description: "Subject." } },
      chat: { detailFields: { body: { type: "string", description: "b" } } },
    });
    const svc = new GraphCatalogService({ loadAll: () => [mail] } as any);
    svc.buildCatalog();
    const entity = svc.getEntityDetail("mails", ["11111111-1111-1111-1111-111111111111"]);
    expect(entity?.detailFields).toEqual([
      { name: "body", type: "string", description: "b", filterable: false, sortable: false },
    ]);
    expect(entity?.fields.map((f) => f.name)).toEqual(["subject"]);
  });

  it("omits detailFields when none are declared", () => {
    const svc = new GraphCatalogService({ loadAll } as any);
    svc.buildCatalog();
    const entity = svc.getEntityDetail("accounts", ["11111111-1111-1111-1111-111111111111"]);
    expect(entity?.detailFields).toBeUndefined();
  });

  it("throws when a detail field collides with a field", () => {
    const mail = descriptor({
      type: "mails",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A mail.",
      fields: { body: { type: "string", description: "Body." } },
      chat: { detailFields: { body: { type: "string", description: "b" } } },
    });
    const svc = new GraphCatalogService({ loadAll: () => [mail] } as any);
    expect(() => svc.buildCatalog()).toThrow(/detail field "body"/);
  });

  it("getMapFor only includes entities in the user's modules", () => {
    const svc = new GraphCatalogService({ loadAll } as any);
    svc.buildCatalog();
    const map = svc.getMapFor(["11111111-1111-1111-1111-111111111111"]);
    expect(map).toContain("accounts");
    expect(map).not.toContain("orders"); // sales module not enabled
  });

  it("getMapFor marks an integer field as a whole number", () => {
    const visit = descriptor({
      type: "visits",
      moduleId: "11111111-1111-1111-1111-111111111111",
      description: "A visit.",
      fields: { minutes: { type: "number", kind: { type: "integer" }, description: "Length in minutes." } },
    });
    const svc = new GraphCatalogService({ loadAll: () => [visit] } as any);
    svc.buildCatalog();
    const map = svc.getMapFor(["11111111-1111-1111-1111-111111111111"]);
    expect(map).toContain("- minutes (number, integer [whole number; never a fraction]");
  });

  it("getMapFor drops relationship lines whose target is in an inaccessible module", () => {
    const svc = new GraphCatalogService({ loadAll } as any);
    svc.buildCatalog();
    const map = svc.getMapFor(["11111111-1111-1111-1111-111111111111"]);
    // The account.orders relationship target is 'orders' (sales module); line must be dropped.
    expect(map).not.toContain("account.orders");
  });

  describe("getTypeIndexFor", () => {
    it("returns one line per accessible entity in the form `- type — description`", () => {
      const svc = new GraphCatalogService({ loadAll } as any);
      svc.buildCatalog();
      const index = svc.getTypeIndexFor([
        "11111111-1111-1111-1111-111111111111",
        "22222222-2222-2222-2222-222222222222",
      ]);
      const lines = index.split("\n").filter(Boolean);
      expect(lines).toContain("- accounts — A customer or supplier.");
      expect(lines).toContain("- orders — A sales order.");
    });

    it("filters by userModuleIds (entities in inaccessible modules are dropped)", () => {
      const svc = new GraphCatalogService({ loadAll } as any);
      svc.buildCatalog();
      const index = svc.getTypeIndexFor(["11111111-1111-1111-1111-111111111111"]);
      expect(index).toContain("accounts");
      expect(index).not.toContain("orders");
    });

    it("excludes fields and relationship descriptions (the index is types-only)", () => {
      const svc = new GraphCatalogService({ loadAll } as any);
      svc.buildCatalog();
      const index = svc.getTypeIndexFor([
        "11111111-1111-1111-1111-111111111111",
        "22222222-2222-2222-2222-222222222222",
      ]);
      // Field names from the descriptors must not appear.
      expect(index).not.toContain("name");
      expect(index).not.toContain("total");
      // Relationship lines from getMapFor must not appear.
      expect(index).not.toContain("-->");
      expect(index).not.toContain("PLACED");
    });

    it("returns an empty string when userModuleIds is empty", () => {
      const svc = new GraphCatalogService({ loadAll } as any);
      svc.buildCatalog();
      expect(svc.getTypeIndexFor([])).toBe("");
    });

    it("ignores entities without a description (same filter as buildCatalog)", () => {
      const svc = new GraphCatalogService({ loadAll } as any);
      svc.buildCatalog();
      const index = svc.getTypeIndexFor(["11111111-1111-1111-1111-111111111111"]);
      expect(index).not.toContain("widgets");
    });
  });

  describe("bridge support", () => {
    const moduleId = "00000000-0000-0000-0000-000000000001";

    function makeSource(extra: Partial<{ withInvalidBridgeTarget: boolean }> = {}) {
      return {
        loadAll() {
          const items = {
            model: { type: "items", nodeName: "item", labelName: "Item" },
            description: "An item.",
            moduleId,
            fields: { name: { type: "string", description: "Name." } },
            relationships: {},
          };
          const bomEntries = {
            model: { type: "bom-entries", nodeName: "bomEntry", labelName: "BomEntry" },
            description: "Junction record.",
            moduleId,
            fields: { position: { type: "number", description: "Row order." } },
            relationships: {
              item: {
                model: {
                  type: extra.withInvalidBridgeTarget ? "missing" : "items",
                  nodeName: "item",
                  labelName: "Item",
                },
                direction: "out" as const,
                relationship: "FOR_ITEM",
                cardinality: "one" as const,
                description: "Item this entry refers to.",
              },
            },
            bridge: { materialiseTo: ["item"] },
          };
          return [items, bomEntries];
        },
      } as any;
    }

    it("carries bridge onto the CatalogEntity", () => {
      const svc = new GraphCatalogService(makeSource());
      svc.buildCatalog();
      const entry = (svc as any).entities.get("bom-entries");
      expect(entry.bridge).toEqual({ materialiseTo: ["item"] });
    });

    it("renders the (bridge → …) marker in getTypeIndexFor", () => {
      const svc = new GraphCatalogService(makeSource());
      svc.buildCatalog();
      const text = svc.getTypeIndexFor([moduleId]);
      expect(text).toMatch(/- bom-entries — Junction record\. \(bridge → item\)/);
      expect(text).toMatch(/- items — An item\.$/m);
    });

    it("drops the materialiseTo entry when a bridge target type is missing from the catalog", () => {
      const svc = new GraphCatalogService(makeSource({ withInvalidBridgeTarget: true }));
      expect(() => svc.buildCatalog()).not.toThrow();
      const entry = (svc as any).entities.get("bom-entries");
      expect(entry.bridge).toEqual({ materialiseTo: [] });
    });
  });

  describe("chat.list", () => {
    const npc = descriptor({
      type: "npcs",
      moduleId: "44444444-4444-4444-4444-444444444444",
      description: "A non-player character.",
      fields: {
        name: { type: "string", description: "Display name." },
        tldr: { type: "string", description: "One-line summary." },
        summary: { type: "string", description: "Long-form summary." },
      },
      relationships: {},
      chat: { list: ["name", "tldr", "summary"] },
    });

    const npcNoList = descriptor({
      type: "npcs-no-list",
      moduleId: "44444444-4444-4444-4444-444444444444",
      description: "A non-player character without a declared list.",
      fields: {
        name: { type: "string", description: "Display name." },
      },
      relationships: {},
    });

    it("compiles chat.list onto CatalogEntity in declaration order", () => {
      const svc = new GraphCatalogService({ loadAll: () => [npc] } as any);
      svc.buildCatalog();
      const detail = svc.getEntityDetail("npcs", ["44444444-4444-4444-4444-444444444444"]);
      expect(detail?.list).toEqual(["name", "tldr", "summary"]);
    });

    it("throws at buildCatalog when chat.list names an undescribed field", () => {
      const badNpc = descriptor({
        type: "npcs",
        moduleId: "44444444-4444-4444-4444-444444444444",
        description: "A non-player character.",
        fields: {
          name: { type: "string", description: "Display name." },
        },
        relationships: {},
        chat: { list: ["name", "nope"] },
      });
      const svc = new GraphCatalogService({ loadAll: () => [badNpc] } as any);
      expect(() => svc.buildCatalog()).toThrow(/chat\.list.*"nope".*not a described field/);
    });

    it("leaves CatalogEntity.list undefined when chat.list is not declared", () => {
      const svc = new GraphCatalogService({ loadAll: () => [npcNoList] } as any);
      svc.buildCatalog();
      const detail = svc.getEntityDetail("npcs-no-list", ["44444444-4444-4444-4444-444444444444"]);
      expect(detail?.list).toBeUndefined();
    });
  });

  describe("chat.related", () => {
    const relatedModuleId = "55555555-5555-5555-5555-555555555555";

    const things = descriptor({
      type: "things",
      moduleId: relatedModuleId,
      description: "A thing.",
      fields: { name: { type: "string", description: "Display name." } },
      relationships: {},
      chat: { related: true },
    });

    const plainThings = descriptor({
      type: "plainthings",
      moduleId: relatedModuleId,
      description: "A thing that declares no related traversal.",
      fields: { name: { type: "string", description: "Display name." } },
      relationships: {},
    });

    it("compiles a polymorphic related relationship onto the entity", () => {
      const svc = new GraphCatalogService({ loadAll: () => [things] } as any);
      svc.buildCatalog();
      const entity = svc.getAllEntities().find((x) => x.type === "things")!;
      const rel = entity.relationships.find((r) => r.name === "related")!;
      expect(rel).toMatchObject({
        name: "related",
        sourceType: "things",
        targetType: "*",
        cardinality: "many",
        cypherDirection: "out",
        cypherLabel: "RELATES_TO",
        isReverse: false,
        polymorphic: true,
      });
      expect(rel.description).toBe(
        "Records linked to this one by mentions or GM-drawn links. Results carry their own type.",
      );
    });

    it("omits related when chat.related is not declared", () => {
      const svc = new GraphCatalogService({ loadAll: () => [plainThings] } as any);
      svc.buildCatalog();
      const entity = svc.getAllEntities().find((x) => x.type === "plainthings")!;
      expect(entity.relationships.find((r) => r.name === "related")).toBeUndefined();
    });

    it("keeps the polymorphic line in the cross-module filtered map", () => {
      const svc = new GraphCatalogService({ loadAll: () => [things, plainThings] } as any);
      svc.buildCatalog();
      const map = svc.getMapFor([relatedModuleId]);
      expect(map).toContain("(things) --> (*)");
      expect(map).toContain("[things.related]");
    });
  });

  /**
   * The write tools reach `AbstractService.*FromDTO`, which looks a relationship up
   * by `dtoKey`. A catalog that only carried the descriptor KEY would build payloads
   * the framework silently drops — no edge written, no error raised.
   */
  describe("dtoKey and owner", () => {
    const dtoModuleId = "66666666-6666-6666-6666-666666666666";

    const campaign = descriptor({
      type: "campaigns",
      moduleId: dtoModuleId,
      description: "A campaign.",
      fields: { name: { type: "string", description: "Name." } },
      relationships: {},
      chat: { scope: "self" },
    });

    /** The owner relationship is deliberately UNDESCRIBED — it is never catalogued. */
    const ownerRelationship = (extra: Record<string, unknown> = {}) => ({
      model: { type: "users", nodeName: "owner", labelName: "User" },
      direction: "in" as const,
      relationship: "CREATED",
      cardinality: "one" as const,
      dtoKey: "owner",
      ...extra,
    });

    const npc = (relationships: Record<string, unknown>) =>
      descriptor({
        type: "npcs",
        moduleId: dtoModuleId,
        description: "A non-player character.",
        fields: { name: { type: "string", description: "Name." } },
        relationships: {
          campaign: {
            model: { type: "campaigns", nodeName: "campaign", labelName: "Campaign" },
            direction: "out",
            relationship: "PART_OF",
            cardinality: "one",
            dtoKey: "campaigns",
            description: "The campaign this npc belongs to.",
          },
          scene: {
            model: { type: "scenes", nodeName: "scene", labelName: "Scene" },
            direction: "out",
            relationship: "APPEARS_IN",
            cardinality: "many",
            dtoKey: "scenes",
            description: "Scenes this npc appears in.",
          },
          player: {
            model: { type: "users", nodeName: "user", labelName: "User" },
            direction: "in",
            relationship: "PLAYS",
            cardinality: "one",
            description: "The user who plays this npc.",
          },
          ...relationships,
        },
        chat: { scope: "campaign" },
      });

    // Relationship targets must be catalogued themselves, or buildCatalog drops the edge.
    const scene = descriptor({
      type: "scenes",
      moduleId: dtoModuleId,
      description: "A scene.",
      fields: { name: { type: "string", description: "Name." } },
    });
    const user = descriptor({
      type: "users",
      moduleId: dtoModuleId,
      description: "A user.",
      fields: { name: { type: "string", description: "Name." } },
    });

    const build = (relationships: Record<string, unknown>) => {
      const svc = new GraphCatalogService({ loadAll: () => [campaign, scene, user, npc(relationships)] } as any);
      svc.buildCatalog();
      return svc.getEntityDetail("npcs", [dtoModuleId])!;
    };

    it("compiles dtoKey from the descriptor, falling back to the relationship key", () => {
      const entity = build({});
      const byName = new Map(entity.relationships.map((r) => [r.name, r]));

      expect(byName.get("scene")!.dtoKey).toBe("scenes");
      expect(byName.get("player")!.dtoKey).toBe("player");
    });

    it("compiles dtoKey onto the scope hop", () => {
      expect(build({}).scope!.path[0]).toMatchObject({ key: "campaign", dtoKey: "campaigns" });
    });

    it("compiles owner from the undescribed owner relationship", () => {
      expect(build({ owner: ownerRelationship() }).owner).toEqual({
        key: "owner",
        dtoKey: "owner",
        type: "users",
      });
    });

    it("keeps the owner out of the catalogued relationships (it has no description)", () => {
      const entity = build({ owner: ownerRelationship() });
      expect(entity.relationships.map((r) => r.name)).not.toContain("owner");
    });

    it("leaves owner undefined when the descriptor declares none", () => {
      expect(build({}).owner).toBeUndefined();
    });

    it("leaves owner undefined when the owner relationship is filled from CLS", () => {
      // A contextKey relationship is set by the framework from the request context,
      // so the write tools must NOT send it in the DTO.
      expect(build({ owner: ownerRelationship({ contextKey: "userId" }) }).owner).toBeUndefined();
    });
  });

  it("throws on reverse-name collision at build time", () => {
    const a = descriptor({
      type: "a",
      moduleId: "33333333-3333-3333-3333-333333333333",
      description: "A",
      fields: {},
      relationships: {
        self: {
          model: { type: "b", nodeName: "b", labelName: "B" },
          direction: "out",
          relationship: "R",
          cardinality: "one",
          description: "x",
          reverse: { name: "parent", description: "x" },
        },
      },
    });
    const c = descriptor({
      type: "c",
      moduleId: "33333333-3333-3333-3333-333333333333",
      description: "C",
      fields: {},
      relationships: {
        self: {
          model: { type: "b", nodeName: "b", labelName: "B" },
          direction: "out",
          relationship: "R2",
          cardinality: "one",
          description: "y",
          reverse: { name: "parent", description: "y" },
        },
      },
    });
    const b = descriptor({
      type: "b",
      moduleId: "33333333-3333-3333-3333-333333333333",
      description: "B",
      fields: {},
      relationships: {},
    });
    const svc = new GraphCatalogService({ loadAll: () => [a, b, c] } as any);
    expect(() => svc.buildCatalog()).toThrow(/reverse relationship name/i);
  });

  describe("chat.writable allow-lists", () => {
    const writableModuleId = "55555555-5555-5555-5555-555555555555";

    const campaign = descriptor({
      type: "campaigns",
      moduleId: writableModuleId,
      description: "A campaign.",
      fields: { name: { type: "string", description: "Name." } },
      relationships: {},
      chat: { scope: "self" },
    });

    // `scenes` carries a reverse, so `scenes.npcs` exists on the target and the
    // reverse name is exactly the kind of mistake the boot check has to catch.
    const npcDescriptor = (chat: any) =>
      descriptor({
        type: "npcs",
        moduleId: writableModuleId,
        description: "A non-player character.",
        fields: {
          name: { type: "string", description: "Name." },
          description: { type: "string", description: "Notes." },
          tldr: { type: "string", description: "Generated one-liner." },
        },
        relationships: {
          campaign: {
            model: { type: "campaigns", nodeName: "campaign", labelName: "Campaign" },
            direction: "out",
            relationship: "PART_OF",
            cardinality: "one",
            description: "The campaign this npc belongs to.",
          },
          scenes: {
            model: { type: "scenes", nodeName: "scene", labelName: "Scene" },
            direction: "out",
            relationship: "APPEARS_IN",
            cardinality: "many",
            description: "Scenes this npc appears in.",
            reverse: { name: "npcs", description: "Npcs appearing in this scene." },
          },
        },
        chat,
      });

    const scene = descriptor({
      type: "scenes",
      moduleId: writableModuleId,
      description: "A scene.",
      fields: { name: { type: "string", description: "Name." } },
      relationships: {},
      chat: { scope: "campaign", related: true },
    });

    /** `scenes` needs its own one-hop scope, or the writable/scope check fires instead. */
    const sceneWithScope = {
      ...scene,
      relationships: {
        campaign: {
          model: { type: "campaigns", nodeName: "campaign", labelName: "Campaign" },
          direction: "out",
          relationship: "PART_OF",
          cardinality: "one",
          description: "The campaign this scene belongs to.",
        },
      },
    };

    const build = (chat: any) => {
      const svc = new GraphCatalogService({ loadAll: () => [campaign, sceneWithScope, npcDescriptor(chat)] } as any);
      svc.buildCatalog();
      return svc.getEntityDetail("npcs", [writableModuleId])!;
    };

    it("compiles the object form into writable field and relationship allow-lists", () => {
      const entity = build({
        scope: "campaign",
        writable: { fields: ["name", "description"], relationships: ["scenes"] },
      });

      expect(entity.writable).toBe(true);
      expect(entity.writableFields).toEqual(["name", "description"]);
      expect(entity.writableRelationships).toEqual(["scenes"]);
    });

    it("compiles an omitted relationships list to none, not to all of them", () => {
      const entity = build({ scope: "campaign", writable: { fields: ["name"] } });
      expect(entity.writableRelationships).toEqual([]);
    });

    it("leaves both lists undefined for the legacy chat.writable: true", () => {
      const entity = build({ scope: "campaign", writable: true });
      expect(entity.writable).toBe(true);
      expect(entity.writableFields).toBeUndefined();
      expect(entity.writableRelationships).toBeUndefined();
    });

    it("throws when a writable field is not a described field", () => {
      expect(() => build({ scope: "campaign", writable: { fields: ["name", "nickname"] } })).toThrow(
        /chat\.writable field "nickname", which is not a described field/i,
      );
    });

    it("throws when a writable relationship does not exist", () => {
      expect(() => build({ scope: "campaign", writable: { fields: ["name"], relationships: ["places"] } })).toThrow(
        /chat\.writable relationship "places", which is not a catalogued relationship/i,
      );
    });

    it("throws when a writable relationship is a reverse one", () => {
      // `npcs` is materialised on scenes, not on npcs — but a reverse name on the
      // entity ITSELF must be refused too, so this uses scenes' own reverse view.
      const svc = new GraphCatalogService({
        loadAll: () => [
          campaign,
          { ...sceneWithScope, chat: { scope: "campaign", writable: { fields: ["name"], relationships: ["npcs"] } } },
          npcDescriptor({ scope: "campaign" }),
        ],
      } as any);
      expect(() => svc.buildCatalog()).toThrow(
        /chat\.writable relationship "npcs", which is read-only and cannot be written/i,
      );
    });

    it("throws when a writable relationship is the polymorphic related traversal", () => {
      const svc = new GraphCatalogService({
        loadAll: () => [
          campaign,
          {
            ...sceneWithScope,
            chat: { scope: "campaign", related: true, writable: { fields: ["name"], relationships: ["related"] } },
          },
          npcDescriptor({ scope: "campaign" }),
        ],
      } as any);
      expect(() => svc.buildCatalog()).toThrow(
        /chat\.writable relationship "related", which is read-only and cannot be written/i,
      );
    });

    it("throws when a writable relationship is the scope relationship", () => {
      expect(() => build({ scope: "campaign", writable: { fields: ["name"], relationships: ["campaign"] } })).toThrow(
        /chat\.writable relationship "campaign", which is the scope relationship/i,
      );
    });

    /** `npcDescriptor` with extra options on its `scenes` relationship. */
    const npcWithScenes = (chat: any, scenesExtra: Record<string, unknown>) => {
      const base = npcDescriptor(chat);
      return {
        ...base,
        relationships: { ...base.relationships, scenes: { ...base.relationships.scenes, ...scenesExtra } },
      };
    };

    it("compiles linksOnly and single", () => {
      const entity = build({
        scope: "campaign",
        writable: { linksOnly: true, relationships: ["scenes"], single: ["scenes"] },
      });
      expect(entity.linksOnly).toBe(true);
      expect(entity.writable).toBe(true);
      expect(entity.writableFields).toEqual([]);
      expect(entity.writableRelationships).toEqual(["scenes"]);
      expect(entity.singleRelationships).toEqual(["scenes"]);
    });

    it("leaves linksOnly and singleRelationships absent when not set", () => {
      const entity = build({ scope: "campaign", writable: { fields: ["name"], relationships: ["scenes"] } });
      expect("linksOnly" in entity).toBe(false);
      expect("singleRelationships" in entity).toBe(false);
    });

    it("throws when linksOnly declares fields", () => {
      expect(() =>
        build({ scope: "campaign", writable: { linksOnly: true, fields: ["name"], relationships: ["scenes"] } }),
      ).toThrow(/Entity "npcs" declares chat\.writable linksOnly with fields/);
    });

    it("throws when single names a relationship not in relationships", () => {
      expect(() =>
        build({ scope: "campaign", writable: { fields: ["name"], relationships: ["scenes"], single: ["campaign"] } }),
      ).toThrow(/chat\.writable single "campaign", which is not in its writable relationships/);
    });

    it("throws when a writable relationship is readOnly", () => {
      const svc = new GraphCatalogService({
        loadAll: () => [
          campaign,
          sceneWithScope,
          npcWithScenes(
            { scope: "campaign", writable: { fields: ["name"], relationships: ["scenes"] } },
            { readOnly: true },
          ),
        ],
      } as any);
      expect(() => svc.buildCatalog()).toThrow(/chat\.writable relationship "scenes", which is read-only/);
    });

    it("carries edge fields and readOnly", () => {
      const svc = new GraphCatalogService({
        loadAll: () => [
          campaign,
          sceneWithScope,
          npcWithScenes(
            { scope: "campaign" },
            { fields: [{ name: "tensionDescription", type: "string", required: true }], readOnly: true },
          ),
        ],
      } as any);
      svc.buildCatalog();
      const scenes = svc.getEntityDetail("npcs", [writableModuleId])!.relationships.find((r) => r.name === "scenes")!;
      expect(scenes.edgeFields).toEqual([{ name: "tensionDescription", type: "string", required: true }]);
      expect(scenes.readOnly).toBe(true);
    });

    it("defaults an edge field's required to false and leaves plain relationships without the new keys", () => {
      const svc = new GraphCatalogService({
        loadAll: () => [
          campaign,
          sceneWithScope,
          npcWithScenes({ scope: "campaign" }, { fields: [{ name: "note", type: "string" }] }),
        ],
      } as any);
      svc.buildCatalog();
      const npc = svc.getEntityDetail("npcs", [writableModuleId])!;
      expect(npc.relationships.find((r) => r.name === "scenes")!.edgeFields).toEqual([
        { name: "note", type: "string", required: false },
      ]);
      const campaignRel = npc.relationships.find((r) => r.name === "campaign")!;
      expect("edgeFields" in campaignRel).toBe(false);
      expect("readOnly" in campaignRel).toBe(false);
    });

    it("marks related createOnly only when a writer lists the type", () => {
      const load = () => [campaign, sceneWithScope, npcDescriptor({ scope: "campaign", related: true })];
      const related = (svc: GraphCatalogService, type: string) =>
        svc.getEntityDetail(type, [writableModuleId])!.relationships.find((r) => r.name === "related")!;

      const writer = { types: ["npcs"], check: async () => null, link: async () => undefined };
      const bound = new GraphCatalogService({ loadAll: load } as any, writer);
      bound.buildCatalog();
      expect(related(bound, "npcs").createOnly).toBe(true);
      expect("createOnly" in related(bound, "scenes")).toBe(false);

      const unbound = new GraphCatalogService({ loadAll: load } as any);
      unbound.buildCatalog();
      expect("createOnly" in related(unbound, "npcs")).toBe(false);
      expect("createOnly" in related(unbound, "scenes")).toBe(false);
    });
  });

  describe("uncatalogued relationship targets", () => {
    const moduleId = "66666666-6666-6666-6666-666666666666";

    const ghost = (type: string) => ({ type, nodeName: type, labelName: type });

    const folder = descriptor({
      type: "folders",
      moduleId,
      description: "A folder.",
      fields: { name: { type: "string", description: "Display name." } },
      relationships: {
        notes: {
          model: ghost("notes"),
          direction: "out",
          relationship: "HOLDS",
          cardinality: "many",
          description: "Notes in this folder.",
        },
        versions: {
          model: ghost("versions"),
          direction: "out",
          relationship: "HAS_VERSION",
          cardinality: "many",
          description: "Immutable versions of this folder.",
          reverse: { name: "folder", description: "The folder this version belongs to." },
        },
      },
      chat: { related: true },
    });

    const note = descriptor({
      type: "notes",
      moduleId,
      description: "A note.",
      fields: { title: { type: "string", description: "Title." } },
      relationships: {},
    });

    // Registered, but without a top-level description: never catalogued.
    const version = descriptor({
      type: "versions",
      moduleId,
      fields: { number: { type: "number", description: "Version number." } },
      relationships: {},
    });

    const build = () => {
      const svc = new GraphCatalogService({ loadAll: () => [folder, note, version] } as any);
      svc.buildCatalog();
      return svc;
    };

    it("drops a relationship whose target type is not catalogued", () => {
      const svc = build();
      const entity = svc.getEntityDetail("folders", [moduleId])!;
      expect(entity.relationships.map((r) => r.name)).toEqual(["notes", "related"]);
      expect(svc.getMapFor([moduleId])).not.toContain("folders.versions");
    });

    it("keeps the polymorphic related traversal, which has no single target type", () => {
      const entity = build().getEntityDetail("folders", [moduleId])!;
      expect(entity.relationships.find((r) => r.name === "related")?.polymorphic).toBe(true);
    });

    it("leaves the descriptor itself untouched", () => {
      build();
      expect(Object.keys(folder.relationships)).toEqual(["notes", "versions"]);
    });
  });
  describe("reverse cardinality", () => {
    const moduleId = "77777777-7777-7777-7777-777777777777";

    function reverseOf(forward: "one" | "many", reverse: Record<string, unknown>) {
      const source = descriptor({
        type: "sources",
        moduleId,
        description: "Source.",
        relationships: {
          target: {
            model: { type: "targets", nodeName: "target", labelName: "Target" },
            direction: "out",
            relationship: "POINTS_TO",
            cardinality: forward,
            description: "The target.",
            reverse,
          },
        },
      });
      const target = descriptor({ type: "targets", moduleId, description: "Target." });
      const svc = new GraphCatalogService({ loadAll: () => [source, target] } as any);
      svc.buildCatalog();
      return svc.getEntityDetail("targets", [moduleId])!.relationships.find((r) => r.name === "sources");
    }

    it("an undeclared reverse of a one forward is many", () => {
      expect(reverseOf("one", { name: "sources", description: "Sources." })?.cardinality).toBe("many");
    });

    it("a reverse declares many explicitly", () => {
      expect(reverseOf("one", { name: "sources", description: "Sources.", cardinality: "many" })?.cardinality).toBe(
        "many",
      );
    });

    it("a reverse declares one explicitly", () => {
      expect(reverseOf("one", { name: "sources", description: "Sources.", cardinality: "one" })?.cardinality).toBe(
        "one",
      );
    });

    it("a reverse of a many forward is many", () => {
      expect(reverseOf("many", { name: "sources", description: "Sources." })?.cardinality).toBe("many");
    });

    it("the library's own feature reverse declares nothing and is read as many", () => {
      const rel = FeatureDescriptor.relationships.module;
      expect(rel.reverse).not.toHaveProperty("cardinality");
      expect(reverseOf(rel.cardinality, { name: "sources", description: rel.reverse!.description })?.cardinality).toBe(
        "many",
      );
    });
  });
});

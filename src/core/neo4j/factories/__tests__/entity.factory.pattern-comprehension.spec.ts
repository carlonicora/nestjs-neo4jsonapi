import { describe, it, expect, beforeEach } from "vitest";
import { EntityFactory } from "../entity.factory";
import { TokenResolverService } from "../../services/token-resolver.service";
import { modelRegistry } from "../../../../common/registries/registry";
import { DataModelInterface, RelationshipInfo } from "../../../../common/interfaces/datamodel.interface";
import { PolymorphicConfig } from "../../../../common/interfaces/entity.schema.interface";

/**
 * Rows in the shape `AbstractRepository.buildReturnStatement()` returns for a `many` relationship
 * declaring `readAs: "list"`: a list column (nodes, or `{ node, … }` item maps when it carries
 * nested includes or polymorphic discriminator data) and its edge fields a separate complete
 * `_edgePropsCollection` column. A relationship without it keeps the single-column read.
 */

function makeRecord(cols: Record<string, unknown>): any {
  return {
    keys: Object.keys(cols),
    has: (k: string) => k in cols,
    get: (k: string) => cols[k],
  };
}

const node = (label: string, id: string, properties: Record<string, unknown> = {}) => ({
  labels: [label],
  properties: { id, ...properties },
});

/** A mapper that keeps the record and column it was given, so a spec can read what an item saw. */
function model(
  nodeName: string,
  labelName: string,
  rels: { single?: RelationshipInfo[]; many?: RelationshipInfo[] } = {},
  compute?: (params: { record: any; name?: string }) => Record<string, unknown>,
): DataModelInterface<any> {
  return {
    type: `${nodeName}s`,
    endpoint: `${nodeName}s`,
    nodeName,
    labelName,
    entity: undefined as any,
    mapper: (params: { data: any; record: any; name?: string }) => ({
      id: params.data.id,
      ...(params.data.name !== undefined ? { name: params.data.name } : {}),
      ...(compute ? compute(params) : {}),
    }),
    singleChildrenRelationships: rels.single ?? [],
    childrenRelationships: rels.many ?? [],
  };
}

const ids = (entities: any[] | undefined) => (entities ?? []).map((e) => e.id);

describe("EntityFactory.createGraphList — pattern-comprehension rows", () => {
  let factory: EntityFactory;

  beforeEach(() => {
    (modelRegistry as any).models = new Map();
    (modelRegistry as any).labelNameIndex = new Map();
    (modelRegistry as any).typeIndex = new Map();
    factory = new EntityFactory(new TokenResolverService());
  });

  it("maps a list of nodes to every related entity, and an empty list to none", () => {
    modelRegistry.register(model("memo", "Memo"));
    const host = model("host", "Host", { many: [{ nodeName: "memo", relationshipName: "memo", readAs: "list" }] });
    modelRegistry.register(host);

    const [withMemos, withoutMemos] = factory.createGraphList({
      model: host,
      records: [
        makeRecord({ host: node("Host", "h1"), host_memo: [node("Memo", "m1"), node("Memo", "m2")] }),
        makeRecord({ host: node("Host", "h2"), host_memo: [] }),
      ],
    });

    expect(ids(withMemos.memo)).toEqual(["m1", "m2"]);
    expect(withoutMemos.memo).toBeUndefined();
  });

  it("still maps a plain node column (hand-written queries returning one row per related node)", () => {
    modelRegistry.register(model("memo", "Memo"));
    const host = model("host", "Host", { many: [{ nodeName: "memo", relationshipName: "memo", readAs: "list" }] });
    modelRegistry.register(host);

    const [entity] = factory.createGraphList({
      model: host,
      records: [
        makeRecord({ host: node("Host", "h1"), host_memo: node("Memo", "m1") }),
        makeRecord({ host: node("Host", "h1"), host_memo: node("Memo", "m2") }),
      ],
    });

    expect(ids(entity.memo)).toEqual(["m1", "m2"]);
  });

  it("maps item maps with nested to-one and to-many includes, recursively, without mixing items", () => {
    modelRegistry.register(model("user", "User"));
    modelRegistry.register(
      model("npc", "Npc", {
        single: [{ nodeName: "user", relationshipName: "owner" }],
        many: [{ nodeName: "user", relationshipName: "user" }],
      }),
    );
    modelRegistry.register(model("turn", "Turn", { single: [{ nodeName: "npc", relationshipName: "npc" }] }));
    const round = model("round", "Round", {
      many: [{ nodeName: "turn", relationshipName: "turns", readAs: "list" }],
    });
    modelRegistry.register(round);

    const [entity] = factory.createGraphList({
      model: round,
      records: [
        makeRecord({
          round: node("Round", "r1"),
          round_turns: [
            {
              node: node("Turn", "t1"),
              npc: {
                node: node("Npc", "n1"),
                owner: node("User", "u-owner-1"),
                user: [node("User", "u-a"), node("User", "u-b")],
              },
            },
            {
              node: node("Turn", "t2"),
              npc: { node: node("Npc", "n2"), owner: null, user: [] },
            },
            { node: node("Turn", "t3"), npc: null },
          ],
        }),
      ],
    });

    expect(ids(entity.turns)).toEqual(["t1", "t2", "t3"]);
    const [t1, t2, t3] = entity.turns;
    expect(t1.npc.id).toBe("n1");
    expect(t1.npc.owner.id).toBe("u-owner-1");
    expect(ids(t1.npc.user)).toEqual(["u-a", "u-b"]);
    expect(t2.npc.id).toBe("n2");
    expect(t2.npc.owner).toBeUndefined();
    expect(t2.npc.user).toBeUndefined();
    expect(t3.npc).toBeUndefined();
  });

  it('ignores a list column on a relationship without readAs: "list", as before', () => {
    modelRegistry.register(model("memo", "Memo"));
    const host = model("host", "Host", { many: [{ nodeName: "memo", relationshipName: "memo" }] });
    modelRegistry.register(host);

    const [entity] = factory.createGraphList({
      model: host,
      records: [makeRecord({ host: node("Host", "h1"), host_memo: [node("Memo", "m1"), node("Memo", "m2")] })],
    });

    expect(entity.memo).toBeUndefined();
  });

  it('without readAs: "list", sets EdgeProps on the related entity from its own collection column, as before', () => {
    modelRegistry.register(model("turn", "Turn"));
    const round = model("round", "Round", { many: [{ nodeName: "turn", relationshipName: "turn" }] });
    modelRegistry.register(round);

    const [entity] = factory.createGraphList({
      model: round,
      records: [
        makeRecord({
          round: node("Round", "r1"),
          round_turn: node("Turn", "t1"),
          round_turn_edgePropsCollection: [{ nodeId: "t1", edgeProps: { isFirst: true } }],
        }),
      ],
    });

    expect(entity.turnEdgeProps).toEqual({ t1: { isFirst: true } });
    expect(entity.turn[0].EdgeProps).toEqual({ t1: { isFirst: true } });
  });

  it("keeps the edge props of every related node, whatever the includes", () => {
    modelRegistry.register(model("user", "User"));
    modelRegistry.register(model("turn", "Turn", { single: [{ nodeName: "user", relationshipName: "owner" }] }));
    const round = model("round", "Round", {
      many: [{ nodeName: "turn", relationshipName: "turn", readAs: "list" }],
    });
    modelRegistry.register(round);

    const [entity] = factory.createGraphList({
      model: round,
      records: [
        makeRecord({
          round: node("Round", "r1"),
          round_turn: [
            { node: node("Turn", "t1"), owner: node("User", "u1") },
            { node: node("Turn", "t2"), owner: node("User", "u2") },
          ],
          round_turn_edgePropsCollection: [
            { nodeId: "t1", edgeProps: { isFirst: true, note: "opening" } },
            { nodeId: "t2", edgeProps: { isFirst: false, note: "closing" } },
          ],
        }),
      ],
    });

    expect(ids(entity.turn)).toEqual(["t1", "t2"]);
    expect(entity.turn.map((t: any) => t.owner.id)).toEqual(["u1", "u2"]);
    expect(entity.turnEdgeProps).toEqual({
      t1: { isFirst: true, note: "opening" },
      t2: { isFirst: false, note: "closing" },
    });
    // The collection belongs to the round, never to the related turn.
    expect(entity.turn[0].EdgeProps).toBeUndefined();
  });

  it("polymorphic many with edge fields: per-item hasParent and discTarget, complete edge props (P3)", () => {
    const taxonomy = model("taxonomy", "Taxonomy");
    modelRegistry.register(taxonomy);
    const polymorphic = {
      candidates: [taxonomy],
      discriminator: () => taxonomy,
      discriminatorRelationship: "SPECIALISES",
      discriminatorDirection: "out",
      includeDiscriminatorTarget: true,
    } as unknown as PolymorphicConfig;
    const host = model("host", "Host", {
      many: [{ nodeName: "taxonomy", relationshipName: "taxonomy", polymorphic, readAs: "list" }],
    });
    modelRegistry.register(host);

    const [entity] = factory.createGraphList({
      model: host,
      records: [
        makeRecord({
          host: node("Host", "h1"),
          host_taxonomy: [
            { node: node("Taxonomy", "leaf"), hasParent: true, discTarget: node("Taxonomy", "root", { name: "Root" }) },
            { node: node("Taxonomy", "root2"), hasParent: false, discTarget: null },
          ],
          host_taxonomy_edgePropsCollection: [
            { nodeId: "leaf", edgeProps: { level: 2 } },
            { nodeId: "root2", edgeProps: { level: 1 } },
          ],
        }),
      ],
    });

    const [leaf, root2] = entity.taxonomy;
    expect(leaf._hasParent).toBe(true);
    expect(leaf._discTarget).toEqual({ id: "root", name: "Root" });
    expect(root2._hasParent).toBe(false);
    expect(root2._discTarget).toBeUndefined();
    expect(entity.taxonomyEdgeProps).toEqual({ leaf: { level: 2 }, root2: { level: 1 } });
  });

  it("gives each item its own extra columns, found first by a key-suffix lookup", () => {
    // A computed memberCount field looks up the first key ending in
    // `faction_memberCount`: each faction must read its own count.
    const memberCount = (params: { record: any }) => {
      const key = (params.record.keys as string[]).find((k) => k.endsWith("faction_memberCount"));
      return { memberCount: key ? params.record.get(key) : 0 };
    };
    const faction = model(
      "faction",
      "Faction",
      { single: [{ nodeName: "faction", relationshipName: "faction" }] },
      memberCount,
    );
    modelRegistry.register(faction);
    const npc = model("npc", "Npc", { many: [{ nodeName: "faction", relationshipName: "faction", readAs: "list" }] });
    modelRegistry.register(npc);

    const [entity] = factory.createGraphList({
      model: npc,
      records: [
        makeRecord({
          npc: node("Npc", "n1"),
          npc_faction: [
            {
              node: node("Faction", "sub"),
              memberCount: 3,
              faction: { node: node("Faction", "parent"), memberCount: 7 },
            },
            { node: node("Faction", "parent"), memberCount: 7, faction: null },
          ],
        }),
      ],
    });

    const byId = Object.fromEntries(entity.faction.map((f: any) => [f.id, f]));
    expect(byId.sub.memberCount).toBe(3);
    expect(byId.parent.memberCount).toBe(7);
    expect(byId.sub.faction.id).toBe("parent");
  });

  it("returns one root entity per row, with every related entity, for one row per root", () => {
    modelRegistry.register(model("memo", "Memo"));
    const host = model("host", "Host", { many: [{ nodeName: "memo", relationshipName: "memo", readAs: "list" }] });
    modelRegistry.register(host);

    const entities = factory.createGraphList({
      model: host,
      records: [
        makeRecord({ host: node("Host", "h1"), host_memo: [node("Memo", "m1")] }),
        makeRecord({ host: node("Host", "h2"), host_memo: [node("Memo", "m1"), node("Memo", "m2")] }),
      ],
    });

    expect(ids(entities)).toEqual(["h1", "h2"]);
    expect(ids(entities[0].memo)).toEqual(["m1"]);
    expect(ids(entities[1].memo)).toEqual(["m1", "m2"]);
  });
});

import { describe, it, expect, beforeEach } from "vitest";
import { EntityFactory } from "../entity.factory";
import { TokenResolverService } from "../../services/token-resolver.service";
import { modelRegistry } from "../../../../common/registries/registry";
import { DataModelInterface, RelationshipInfo } from "../../../../common/interfaces/datamodel.interface";

function makeRecord(cols: Record<string, unknown>): any {
  return {
    keys: Object.keys(cols),
    has: (k: string) => k in cols,
    get: (k: string) => cols[k],
  };
}

function makeNode(labels: string[], properties: Record<string, any>) {
  return { labels, properties };
}

function model(
  nodeName: string,
  labelName: string,
  rels: { single?: RelationshipInfo[]; many?: RelationshipInfo[] } = {},
): DataModelInterface<any> {
  return {
    type: `${nodeName}s`,
    endpoint: `${nodeName}s`,
    nodeName,
    labelName,
    entity: undefined as any,
    mapper: (params: { data: any }) => ({ id: params.data.id }),
    singleChildrenRelationships: rels.single ?? [],
    childrenRelationships: rels.many ?? [],
  };
}

/**
 * Rows with one related node per row, its includes as node columns and the complete
 * edgePropsCollection on every row (the single-column read, no `readAs: "list"`): the factory
 * merges the rows into one entity per related node.
 */
describe("EntityFactory.createGraphList — nested include under a MANY relationship with edge fields", () => {
  let factory: EntityFactory;
  let roundModel: DataModelInterface<any>;

  beforeEach(() => {
    (modelRegistry as any).models = new Map();
    (modelRegistry as any).labelNameIndex = new Map();
    (modelRegistry as any).typeIndex = new Map();
    modelRegistry.register(model("user", "User"));
    modelRegistry.register(
      model("turn", "Turn", {
        single: [{ nodeName: "user", relationshipName: "owner" }],
        many: [{ nodeName: "user", relationshipName: "user" }],
      }),
    );
    roundModel = model("round", "Round", {
      many: [{ nodeName: "turn", relationshipName: "turn" }],
    });
    modelRegistry.register(roundModel);
    factory = new EntityFactory(new TokenResolverService());
  });

  it("nests each related node's includes under it and keeps the edge props of every related node", () => {
    const edgePropsCollection = [
      { nodeId: "t1", edgeProps: { isFirst: true, note: "opening" } },
      { nodeId: "t2", edgeProps: { isFirst: false, note: "closing" } },
    ];
    const row = (turn: string, owner: string, user: string | null) =>
      makeRecord({
        round: makeNode(["Round"], { id: "r1" }),
        round_turn: makeNode(["Turn"], { id: turn }),
        round_turn_owner: makeNode(["User"], { id: owner }),
        round_turn_user: user ? makeNode(["User"], { id: user }) : null,
        round_turn_edgePropsCollection: edgePropsCollection,
      });

    const [round] = factory.createGraphList({
      model: roundModel,
      records: [row("t1", "u-owner-1", "u-a"), row("t1", "u-owner-1", "u-b"), row("t2", "u-owner-2", null)],
    });

    const byId = Object.fromEntries(round.turn.map((p: any) => [p.id, p]));
    expect(Object.keys(byId).sort()).toEqual(["t1", "t2"]);
    expect(byId.t1.owner.id).toBe("u-owner-1");
    expect(byId.t1.user.map((u: any) => u.id).sort()).toEqual(["u-a", "u-b"]);
    expect(byId.t2.owner.id).toBe("u-owner-2");
    expect(byId.t2.user).toBeUndefined();
    expect(round.turnEdgeProps).toEqual({
      t1: { isFirst: true, note: "opening" },
      t2: { isFirst: false, note: "closing" },
    });
  });
});

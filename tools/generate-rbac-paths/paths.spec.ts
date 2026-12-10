import { describe, expect, it } from "vitest";
import {
  buildGraph,
  buildModuleUserPaths,
  compareRoutes,
  enumerateUserPaths,
  findDroppedPaths,
  parseModuleUserPathsFile,
  renderModuleUserPathsFile,
} from "./paths";
import { EntityInfo, RelationshipInfo } from "./scan";

function rel(fieldName: string, targetEntity: string): RelationshipInfo {
  return { fieldName, targetEntity, direction: "out", relationship: fieldName.toUpperCase() };
}

function entity(labelName: string, relationships: RelationshipInfo[]): EntityInfo {
  return { name: labelName, labelName, relationships };
}

function pathsFrom(entities: EntityInfo[], start: string, maxDepth = 4): string[] {
  return enumerateUserPaths(buildGraph(entities), start, maxDepth);
}

/**
 * Mirrors the change that broke the old generator: Opportunity and Quote both reach
 * LabourCategory, and the BFS kept only the first route to each entity type.
 */
const baseModel: EntityInfo[] = [
  entity("Quote", [rel("opportunity", "Opportunity"), rel("labourLines", "LabourCategory"), rel("bom", "BoM")]),
  entity("Opportunity", [rel("owner", "User"), rel("labourLines", "LabourCategory")]),
  entity("LabourCategory", [rel("qualifiedUsers", "User")]),
  entity("BoM", [rel("tools", "Tool")]),
  entity("Tool", [rel("createdBy", "User")]),
];

describe("enumerateUserPaths", () => {
  it("finds a direct route", () => {
    expect(pathsFrom([entity("Pipeline", [rel("owner", "User")])], "Pipeline")).toEqual(["owner"]);
  });

  it("keeps every route to an entity type, not only the first one found", () => {
    expect(pathsFrom(baseModel, "Quote")).toEqual(
      [
        "bom.tools.createdBy",
        "labourLines.qualifiedUsers",
        "opportunity.owner",
        "opportunity.labourLines.qualifiedUsers",
      ].sort(compareRoutes),
    );
  });

  it("only adds routes when an entity is added", () => {
    const before = buildModuleUserPaths(baseModel, { Quote: "q", Opportunity: "o", BoM: "b" }, 4);
    const withEstimate = [
      ...baseModel,
      entity("Estimate", [
        rel("opportunity", "Opportunity"),
        rel("labourLines", "LabourCategory"),
        rel("estimateTools", "Tool"),
      ]),
    ];
    const after = buildModuleUserPaths(withEstimate, { Quote: "q", Opportunity: "o", BoM: "b", Estimate: "e" }, 4);

    expect(findDroppedPaths(before, after)).toEqual({});
    expect(after.e).toContain("opportunity.owner");
  });

  /**
   * A route is resolved at runtime by nextjs-jsonapi `getValueFromPath`, which walks the record's own
   * properties: the JSON:API relationship keys, i.e. the descriptor's forward keys. A `reverse:` name
   * exists only in the chatbot's graph catalogue; no record ever carries it, so a route through it can
   * never match and must not be offered.
   */
  it("never routes through a reverse link, even when a relationship declares one", () => {
    const declaresReverse = Object.assign(rel("opportunity", "Opportunity"), { reverse: "estimate" });
    const entities = [
      entity("Opportunity", [rel("owner", "User")]),
      entity("Estimate", [declaresReverse, rel("labourLines", "LabourCategory")]),
      entity("LabourCategory", [rel("qualifiedUsers", "User")]),
    ];
    expect(pathsFrom(entities, "Opportunity")).toEqual(["owner"]);
    expect(buildGraph(entities).get("Opportunity")).toEqual([{ fieldName: "owner", targetEntity: "User" }]);
    expect(pathsFrom(entities, "Estimate")).toEqual(
      ["opportunity.owner", "labourLines.qualifiedUsers"].sort(compareRoutes),
    );
  });

  it("emits only segments that are forward relationship keys of the entity they leave", () => {
    const declaresReverse = Object.assign(rel("account", "Account"), { reverse: "work-orders" });
    const entities = [
      entity("Delivery", [rel("account", "Account"), rel("workOrder", "WorkOrder")]),
      entity("Account", [rel("owner", "User")]),
      entity("WorkOrder", [declaresReverse, rel("assignedTo", "User")]),
    ];
    const graph = buildGraph(entities);
    const forwardKeys = new Map(entities.map((e) => [e.labelName, new Set(e.relationships.map((r) => r.fieldName))]));
    const targetOf = (label: string, key: string) =>
      entities.find((e) => e.labelName === label)!.relationships.find((r) => r.fieldName === key)!.targetEntity;

    const routes = enumerateUserPaths(graph, "Delivery", 4);
    expect(routes).toEqual(["account.owner", "workOrder.assignedTo", "workOrder.account.owner"]);
    for (const route of routes) {
      let label = "Delivery";
      for (const segment of route.split(".")) {
        expect(forwardKeys.get(label)?.has(segment)).toBe(true);
        label = targetOf(label, segment);
      }
    }
  });

  it("never visits an entity twice in one route, so cycles end", () => {
    const entities = [
      entity("A", [rel("b", "B")]),
      entity("B", [rel("a", "A"), rel("c", "C"), rel("owner", "User")]),
      entity("C", [rel("b", "B"), rel("owner", "User")]),
    ];
    // C -> b -> B would revisit B on a route that started there.
    expect(pathsFrom(entities, "A", 10)).toEqual(["b.owner", "b.c.owner"]);
    expect(pathsFrom(entities, "B", 10)).toEqual(["owner", "c.owner"]);
  });

  it("returns the same order whatever the order of the relationships", () => {
    const forward = [entity("X", [rel("z", "User"), rel("a", "Y"), rel("m", "User")]), entity("Y", [rel("u", "User")])];
    const reversed = [
      entity("Y", [rel("u", "User")]),
      entity("X", [rel("m", "User"), rel("a", "Y"), rel("z", "User")]),
    ];
    expect(pathsFrom(forward, "X")).toEqual(["m", "z", "a.u"]);
    expect(pathsFrom(reversed, "X")).toEqual(["m", "z", "a.u"]);
  });

  it("respects the depth bound", () => {
    const entities = [entity("A", [rel("b", "B")]), entity("B", [rel("c", "C")]), entity("C", [rel("owner", "User")])];
    expect(pathsFrom(entities, "A", 2)).toEqual([]);
    expect(pathsFrom(entities, "A", 3)).toEqual(["b.c.owner"]);
  });

  it("returns nothing when starting from User or when no route exists", () => {
    expect(pathsFrom([], "User")).toEqual([]);
    expect(pathsFrom([entity("Isolated", [rel("other", "Other")]), entity("Other", [])], "Isolated")).toEqual([]);
  });
});

describe("buildModuleUserPaths", () => {
  it("keys the map by module id, in the id map's order, with an empty list for unscanned modules", () => {
    const map = buildModuleUserPaths(baseModel, { Tool: "id-tool", Missing: "id-missing" }, 4);
    expect(Object.keys(map)).toEqual(["id-tool", "id-missing"]);
    expect(map["id-tool"]).toEqual(["createdBy"]);
    expect(map["id-missing"]).toEqual([]);
  });
});

describe("regression guard", () => {
  it("lists the paths a regeneration would drop, per module", () => {
    const previous = { m1: ["owner", "a.owner"], m2: ["x"], m3: ["y"] };
    const next = { m1: ["owner", "b.owner"], m2: ["x", "z"] };
    expect(findDroppedPaths(previous, next)).toEqual({ m1: ["a.owner"], m3: ["y"] });
  });

  it("reads back the file it writes", () => {
    const map = { "a1-b2": ["owner", "a.owner"], "c3-d4": [] };
    expect(parseModuleUserPathsFile(renderModuleUserPathsFile(map))).toEqual(map);
  });

  it("reads the file after prettier reformatted it", () => {
    const formatted = [
      "// Auto-generated by generate-rbac-paths CLI tool",
      "",
      "export const MODULE_USER_PATHS = {",
      '  "a1-b2": ["owner", "a.owner"],',
      '  "c3-d4": [',
      '    "x.y",',
      "  ],",
      "  plain: [],",
      "} as const;",
      "",
      "export type ModuleUserPathsType = typeof MODULE_USER_PATHS;",
    ].join("\n");
    expect(parseModuleUserPathsFile(formatted)).toEqual({ "a1-b2": ["owner", "a.owner"], "c3-d4": ["x.y"], plain: [] });
  });

  it("throws on a file without the map, instead of skipping the guard", () => {
    expect(() => parseModuleUserPathsFile("export const X = 1;")).toThrow("MODULE_USER_PATHS");
  });
});

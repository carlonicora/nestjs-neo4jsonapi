import { describe, expect, it } from "vitest";
import * as path from "path";
import {
  appendLibraryFolder,
  buildGraph,
  buildModuleUserPaths,
  compareRoutes,
  checkModuleIdMap,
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

    expect(findDroppedPaths(before, after)).toEqual({ dropped: {}, unmatchedKeys: {} });
    expect(after.e).toContain("opportunity.owner");
  });

  /**
   * A route is resolved on the web against the record's JSON:API relationships by name (model getters
   * second): the names the serialiser emits, i.e. the descriptor's forward names. A `reverse:` name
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

describe("buildGraph with a repeated label", () => {
  const main = entity("Opportunity", [rel("owner", "User"), rel("account", "Account")]);
  const portal = entity("Opportunity", [rel("portalcompany", "PortalCompany"), rel("account", "Account")]);

  it("merges the relationships of every descriptor of the label, whatever their order", () => {
    const keys = (entities: EntityInfo[]) =>
      buildGraph(entities)
        .get("Opportunity")!
        .map((e) => e.fieldName)
        .sort();
    expect(keys([main, portal])).toEqual(["account", "owner", "portalcompany"]);
    expect(keys([portal, main])).toEqual(["account", "owner", "portalcompany"]);
  });

  it("leaves out a key of the label that leads to different entities", () => {
    const clash = entity("Opportunity", [rel("owner", "PortalUser")]);
    const keys = buildGraph([main, clash])
      .get("Opportunity")!
      .map((e) => e.fieldName);
    expect(keys).not.toContain("owner");
  });
});

describe("checkModuleIdMap", () => {
  const scanned = [entity("Tool", [rel("createdBy", "User")])];
  const idMap = { Tool: "id-tool", Missing: "id-missing", Role: "id-role" };

  it("warns about every label in the id map that no scanned descriptor has, skipped labels apart", () => {
    const result = checkModuleIdMap(scanned, idMap, ["Role"], false);
    expect(result.unscanned).toEqual(["Missing"]);
    expect(result.fail).toBe(false);
  });

  it("fails under --check when a label was not scanned", () => {
    expect(checkModuleIdMap(scanned, idMap, ["Role"], true).fail).toBe(true);
    expect(checkModuleIdMap(scanned, { Tool: "id-tool" }, [], true).fail).toBe(false);
  });
});

describe("regression guard", () => {
  it("lists the paths a regeneration would drop, per module", () => {
    const previous = { m1: ["owner", "a.owner"], m2: ["x"], m3: ["y"] };
    const next = { m1: ["owner", "b.owner"], m2: ["x", "z"] };
    expect(findDroppedPaths(previous, next)).toEqual({ dropped: { m1: ["a.owner"] }, unmatchedKeys: { m3: ["y"] } });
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

  it("reads a hand-written map: a Record<string, string[]> annotation and no `as const`", () => {
    const handWritten = [
      "/**",
      " * AUTO-GENERATED FILE - DO NOT EDIT MANUALLY { not the map }",
      " */",
      "",
      "export const MODULE_USER_PATHS: Record<string, string[]> = {",
      '  account: ["owner", "user"],',
      "  // a comment between entries",
      "  'quote-email': ['owner'],",
      '  "chat-count": [],',
      "};",
      "",
      "export function unrelated() { return {}; }",
    ].join("\n");
    expect(parseModuleUserPathsFile(handWritten)).toEqual({
      account: ["owner", "user"],
      "quote-email": ["owner"],
      "chat-count": [],
    });
  });

  it("reads computed enum keys by their member name", () => {
    const computed = [
      "export const MODULE_USER_PATHS: Record<string, string[]> = {",
      '  [ModuleId.Opportunity]: ["owner"],',
      "  [CoreModuleId.Assistant]: [],",
      "};",
    ].join("\n");
    expect(parseModuleUserPathsFile(computed)).toEqual({ Opportunity: ["owner"], Assistant: [] });
  });

  it("names the expected shape when the map cannot be read", () => {
    expect(() => parseModuleUserPathsFile("export const MODULE_USER_PATHS = buildMap();")).toThrow(
      /Record<string, string\[\]>/,
    );
  });

  /**
   * An app moving from a hand-written name-keyed map (a360ai: `annotation: [...]`) to the id-keyed one
   * must still get a per-module comparison, not "every key disappeared".
   */
  it("matches old lower-cased name keys to the new id keys through the module id map", () => {
    const previous = { opportunity: ["owner", "gone.owner"], workorder: ["assignedTo"], orphan: ["x"] };
    const next = { "id-opp": ["owner"], "id-wo": ["assignedTo", "project.owner"] };
    const idMap = { Opportunity: "id-opp", "Work Order": "id-wo" };
    expect(findDroppedPaths(previous, next, idMap)).toEqual({
      dropped: { "id-opp": ["gone.owner"] },
      unmatchedKeys: { orphan: ["x"] },
    });
  });

  it("matches computed enum member keys to the new id keys too", () => {
    const previous = { Opportunity: ["owner"] };
    expect(findDroppedPaths(previous, { "id-opp": ["owner"] }, { Opportunity: "id-opp" })).toEqual({
      dropped: {},
      unmatchedKeys: {},
    });
  });

  it("an old key matching no module is listed separately", () => {
    expect(findDroppedPaths({ ghost: ["owner"] }, {}, {})).toEqual({
      dropped: {},
      unmatchedKeys: { ghost: ["owner"] },
    });
  });

  it("a module id of the id map whose paths all went is dropped, not unmatched", () => {
    expect(findDroppedPaths({ "id-1": ["owner"] }, {}, { Opportunity: "id-1" })).toEqual({
      dropped: { "id-1": ["owner"] },
      unmatchedKeys: {},
    });
  });

  it("reads annotated, satisfies and commented maps", () => {
    expect(
      parseModuleUserPathsFile('export const MODULE_USER_PATHS: Record<string, readonly string[]> = { a: ["x"] };'),
    ).toEqual({ a: ["x"] });
    expect(
      parseModuleUserPathsFile(
        "export const MODULE_USER_PATHS = { [ModuleId.A]: [\"x\"], 'b': ['y'], /* c */ } as const satisfies Record<string, readonly string[]>;",
      ),
    ).toEqual({ A: ["x"], b: ["y"] });
  });

  it("names the file and a line when the map cannot be read", () => {
    const content = ["// header", "", "export const MODULE_USER_PATHS = {", "  a: buildPaths(),", "};"].join("\n");
    expect(() => parseModuleUserPathsFile(content, "map.ts")).toThrow(/map\.ts.*line 4/);
  });

  it("throws on a file without the map, instead of skipping the guard", () => {
    expect(() => parseModuleUserPathsFile("export const X = 1;")).toThrow("MODULE_USER_PATHS");
  });
});

describe("appendLibraryFolder", () => {
  it("appendLibraryFolder adds the library folder last, once", () => {
    expect(appendLibraryFolder(["a", "b"], "/lib/dist/foundations")).toEqual(["a", "b", "/lib/dist/foundations"]);
    const given = ["a", "/lib/dist/../dist/foundations/"];
    expect(appendLibraryFolder(given, "/lib/dist/foundations")).toEqual(given);
    expect(
      appendLibraryFolder([path.relative(process.cwd(), "/lib/dist/foundations")], "/lib/dist/foundations"),
    ).toHaveLength(1);
  });
});

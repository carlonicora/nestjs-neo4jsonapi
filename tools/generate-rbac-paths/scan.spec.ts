import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { EntityInfo, mergeEntitiesByLabel, RelationshipInfo, scanDescriptorFolders } from "./scan";

const createdFolders: string[] = [];

function makeFolder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rbac-scan-"));
  createdFolders.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const filePath = path.join(dir, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf-8");
  }
  return dir;
}

function descriptorFile(exportName: string, labelName: string, relationships: Record<string, string>): string {
  const rels = Object.entries(relationships)
    .map(([key, target]) => `${JSON.stringify(key)}: { model: { labelName: ${JSON.stringify(target)} } }`)
    .join(", ");
  return `exports.${exportName} = { model: { labelName: ${JSON.stringify(labelName)} }, relationships: { ${rels} } };\n`;
}

afterEach(() => {
  while (createdFolders.length) {
    fs.rmSync(createdFolders.pop()!, { recursive: true, force: true });
  }
});

describe("scanDescriptorFolders", () => {
  it("scans one folder as before", () => {
    const dir = makeFolder({
      "course/course.entity.js": descriptorFile("CourseDescriptor", "Course", { document: "Document" }),
      "document/document.entity.js": descriptorFile("DocumentDescriptor", "Document", { author: "User" }),
    });

    const entities = scanDescriptorFolders([dir], []).entities;

    expect(entities.map((e) => e.labelName).sort()).toEqual(["Course", "Document"]);
    const course = entities.find((e) => e.labelName === "Course")!;
    expect(course.relationships).toEqual([
      { targetEntity: "Document", direction: "out", relationship: "DOCUMENT", fieldName: "document" },
    ]);
  });

  it("walks descriptors from several folders as one set", () => {
    const a = makeFolder({
      "course.entity.js": descriptorFile("CourseDescriptor", "Course", { document: "Document" }),
    });
    const b = makeFolder({
      "document.entity.js": descriptorFile("DocumentDescriptor", "Document", { author: "User" }),
    });

    const entities = scanDescriptorFolders([a, b], []).entities;

    expect(entities.map((e) => e.labelName).sort()).toEqual(["Course", "Document"]);
  });

  it("keeps the first folder's entity when a label is in two folders", () => {
    const a = makeFolder({ "document.entity.js": descriptorFile("DocumentDescriptor", "Document", { x: "User" }) });
    const b = makeFolder({ "document.entity.js": descriptorFile("DocumentDescriptor", "Document", { y: "User" }) });

    const entities = scanDescriptorFolders([a, b], []).entities;

    const documents = entities.filter((e) => e.labelName === "Document");
    expect(documents).toHaveLength(1);
    expect(documents[0].relationships.map((r) => r.fieldName)).toEqual(["x"]);
  });

  it("records forward relationships only: a declared reverse name is not a field of any record", () => {
    const dir = makeFolder({
      "estimate.entity.js":
        `exports.EstimateDescriptor = { model: { labelName: "Estimate" }, relationships: { ` +
        `opportunity: { model: { labelName: "Opportunity" }, direction: "out", relationship: "ESTIMATE_FOR", ` +
        `reverse: { name: "estimate", cardinality: "one" } }, owner: { model: { labelName: "User" } } } };\n`,
    });

    const [estimate] = scanDescriptorFolders([dir], []).entities;

    expect(estimate.relationships).toEqual([
      {
        targetEntity: "Opportunity",
        direction: "out",
        relationship: "ESTIMATE_FOR",
        fieldName: "opportunity",
      },
      { targetEntity: "User", direction: "out", relationship: "OWNER", fieldName: "owner" },
    ]);
  });

  /**
   * a360ai's portal descriptors reuse labels (Opportunity, Annotation, ...) with their own keys. The old
   * scan kept both and buildGraph let the last one win, so the result followed readdir order.
   */
  it("merges every descriptor of a label in one folder, the same whatever the file order", () => {
    const main = descriptorFile("OpportunityDescriptor", "Opportunity", { owner: "User", account: "Account" });
    const portal = descriptorFile("PortalOpportunityDescriptor", "Opportunity", {
      portalcompany: "PortalCompany",
      account: "Account",
    });
    const mainFirst = makeFolder({ "a/opportunity.js": main, "b/portal-opportunity.js": portal });
    const portalFirst = makeFolder({ "a/portal-opportunity.js": portal, "b/opportunity.js": main });

    const keysOf = (dir: string) => {
      const opportunities = scanDescriptorFolders([dir], []).entities.filter((e) => e.labelName === "Opportunity");
      expect(opportunities).toHaveLength(1);
      return opportunities[0].relationships.map((r) => r.fieldName).sort();
    };

    expect(keysOf(mainFirst)).toEqual(["account", "owner", "portalcompany"]);
    expect(keysOf(portalFirst)).toEqual(["account", "owner", "portalcompany"]);
    const [merged] = scanDescriptorFolders([portalFirst], []).entities;
    expect(merged.sources).toHaveLength(2);
  });

  it("counts a descriptor re-exported by an index file once", () => {
    const dir = makeFolder({
      "chunk/entities/chunk.js": descriptorFile("ChunkDescriptor", "Chunk", { owner: "User" }),
      "chunk/index.js": `Object.assign(exports, require("./entities/chunk.js"));\n`,
      "index.js": `Object.assign(exports, require("./chunk/index.js"));\n`,
    });

    const [chunk] = scanDescriptorFolders([dir], []).entities;

    expect(chunk.sources).toEqual(["chunk/entities/chunk.js#ChunkDescriptor"]);
  });

  it("returns the clash when two descriptors of one label send the same key to different entities", () => {
    const dir = makeFolder({
      "a.js": descriptorFile("ADescriptor", "Opportunity", { owner: "User" }),
      "b.js": descriptorFile("BDescriptor", "Opportunity", { owner: "PortalUser" }),
    });

    const result = scanDescriptorFolders([dir], []);

    expect(result.clashes).toHaveLength(1);
    expect(result.clashes[0]).toMatch(/Opportunity\.owner.*PortalUser.*User|Opportunity\.owner.*User.*PortalUser/s);
    expect(result.entities[0].relationships.map((r) => r.fieldName)).not.toContain("owner");
  });

  /**
   * The serialiser emits a relationship under its `dtoKey` when one is declared, and the web model and
   * nextjs-jsonapi web check looks it up under that name, case included (a360ai: Proceeding `user`
   * has dtoKey "users", GoogleAccount `accessuser` has dtoKey "accessUsers").
   */
  /**
   * a360ai's portal Annotation is a projection (`isProjection: true`) that sends the JSON:API name
   * "owner" to PortalUser while the owning Annotation sends it to User: the two cannot be merged, and a
   * record of the module is served through the owner, so the projection's relationships are not its keys.
   */
  it("ignores a projection of a label that has an owning descriptor, whatever the file order", () => {
    const owner = descriptorFile("AnnotationDescriptor", "Annotation", { owner: "User" });
    const projection =
      `exports.AnnotationDescriptor = { isProjection: true, model: { labelName: "Annotation" }, relationships: { ` +
      `portalowner: { model: { labelName: "PortalUser" }, dtoKey: "owner" } } };\n`;
    const ownerFirst = makeFolder({ "a/annotation.js": owner, "b/portal-annotation.js": projection });
    const projectionFirst = makeFolder({ "a/portal-annotation.js": projection, "b/annotation.js": owner });

    for (const dir of [ownerFirst, projectionFirst]) {
      const [annotation] = scanDescriptorFolders([dir], []).entities;
      expect(annotation.relationships.map((r) => [r.fieldName, r.targetEntity])).toEqual([["owner", "User"]]);
    }
  });

  it("keeps a projection when no owning descriptor of its label was scanned", () => {
    const dir = makeFolder({
      "portal.js":
        `exports.AnnotationDescriptor = { isProjection: true, model: { labelName: "Annotation" }, relationships: { ` +
        `owner: { model: { labelName: "User" } } } };\n`,
    });
    const [annotation] = scanDescriptorFolders([dir], []).entities;
    expect(annotation.relationships.map((r) => r.fieldName)).toEqual(["owner"]);
  });

  it("names a relationship by its JSON:API name: the dtoKey when declared, else the key", () => {
    const dir = makeFolder({
      "proceeding.js":
        `exports.ProceedingDescriptor = { model: { labelName: "Proceeding" }, relationships: { ` +
        `user: { model: { labelName: "User" }, dtoKey: "users" }, ` +
        `accessuser: { model: { labelName: "User" }, dtoKey: "accessUsers" }, ` +
        `owner: { model: { labelName: "User" } } } };\n`,
    });

    const [proceeding] = scanDescriptorFolders([dir], []).entities;

    expect(proceeding.relationships.map((r) => r.fieldName)).toEqual(["users", "accessUsers", "owner"]);
    expect(proceeding.relationships.map((r) => r.relationship)).toEqual(["USER", "ACCESSUSER", "OWNER"]);
  });

  it("throws when a folder does not exist", () => {
    expect(() => scanDescriptorFolders(["/nope"], [])).toThrow("Folder not found: /nope");
  });
});

function edge(
  fieldName: string,
  targetEntity: string,
  relationship: string,
  direction: "in" | "out" = "out",
): RelationshipInfo {
  return { fieldName, targetEntity, relationship, direction };
}

function described(
  source: string,
  relationships: RelationshipInfo[],
  extra: Partial<EntityInfo> = {},
  labelName = "Label",
): EntityInfo {
  return { name: labelName, labelName, relationships, sources: [source], ...extra };
}

describe("mergeEntitiesByLabel", () => {
  it("one name, same target, different edge is a clash", () => {
    const result = mergeEntitiesByLabel([
      described("a.js#A", [edge("owner", "User", "OWNS")]),
      described("b.js#B", [edge("owner", "User", "CREATED")]),
    ]);

    expect(result.clashes).toHaveLength(1);
    expect(result.clashes[0]).toContain("Label.owner");
    expect(result.entities[0].relationships.map((r) => r.fieldName)).not.toContain("owner");
  });

  it("one name, same edge, in two descriptors is one relationship", () => {
    const result = mergeEntitiesByLabel([
      described("a.js#A", [edge("owner", "User", "OWNS")]),
      described("b.js#B", [edge("owner", "User", "OWNS")]),
    ]);

    expect(result.clashes).toEqual([]);
    expect(result.entities[0].relationships).toEqual([edge("owner", "User", "OWNS")]);
  });

  it("flags a clash inside one descriptor", () => {
    const result = mergeEntitiesByLabel([
      described("a.js#A", [edge("owner", "User", "OWNS"), edge("owner", "Person", "OWNS"), edge("x", "User", "X")]),
    ]);

    expect(result.clashes).toHaveLength(1);
    expect(result.clashes[0]).toContain("Label.owner");
    expect(result.entities[0].relationships.map((r) => r.fieldName)).toEqual(["x"]);
  });

  it("a clash does not throw", () => {
    const entities = [
      described("a.js#A", [edge("owner", "User", "OWNER")]),
      described("b.js#B", [edge("owner", "PortalUser", "OWNER")]),
    ];

    expect(() => mergeEntitiesByLabel(entities)).not.toThrow();
    expect(mergeEntitiesByLabel(entities).clashes).toHaveLength(1);
  });

  it("an owner in a later folder beats an earlier projection", () => {
    const result = mergeEntitiesByLabel([
      described("p.js#P", [edge("portal", "PortalUser", "PORTAL")], { isProjection: true, folderIndex: 0 }),
      described("o.js#O", [edge("owner", "User", "OWNS")], { folderIndex: 1 }),
    ]);

    expect(result.entities).toHaveLength(1);
    expect(result.entities[0].relationships.map((r) => r.fieldName)).toEqual(["owner"]);
    expect(result.entities[0].ignoredProjections).toEqual(["p.js#P"]);
  });

  it("an earlier folder's owner replaces a later owner", () => {
    for (const order of [0, 1]) {
      const first = described("first.js#F", [edge("x", "User", "X")], { folderIndex: 0 });
      const second = described("second.js#S", [edge("y", "User", "Y")], { folderIndex: 1 });
      const result = mergeEntitiesByLabel(order === 0 ? [first, second] : [second, first]);

      expect(result.entities[0].relationships.map((r) => r.fieldName)).toEqual(["x"]);
    }
  });

  it("a projection-only label merges its projections and stays a projection", () => {
    const result = mergeEntitiesByLabel([
      described("a.js#A", [edge("x", "User", "X")], { isProjection: true, folderIndex: 0 }),
      described("b.js#B", [edge("y", "User", "Y")], { isProjection: true, folderIndex: 1 }),
    ]);

    expect(result.entities[0].relationships.map((r) => r.fieldName)).toEqual(["x", "y"]);
    expect(result.entities[0].isProjection).toBe(true);
  });

  it("a label with an owner is not a projection", () => {
    const result = mergeEntitiesByLabel([
      described("a.js#A", [edge("x", "User", "X")], { isProjection: true }),
      described("b.js#B", [edge("y", "User", "Y")]),
    ]);

    expect(result.entities[0].isProjection).toBeFalsy();
  });

  it("between projections, the same edge under two names keeps the first source's name", () => {
    for (const order of [0, 1]) {
      const a = described("a.js#A", [edge("users", "User", "WORKS_ON")], { isProjection: true });
      const b = described("b.js#B", [edge("user", "User", "WORKS_ON")], { isProjection: true });
      const result = mergeEntitiesByLabel(order === 0 ? [a, b] : [b, a]);

      expect(result.entities[0].relationships.map((r) => r.fieldName)).toEqual(["users"]);
      expect(result.notes).toHaveLength(1);
      expect(result.notes[0]).toContain("b.js#B");
      expect(result.notes[0]).toContain("user");
    }
  });

  it("two owners keep both names", () => {
    const result = mergeEntitiesByLabel([
      described("a.js#A", [edge("users", "User", "WORKS_ON")]),
      described("b.js#B", [edge("user", "User", "WORKS_ON")]),
    ]);

    expect(result.entities[0].relationships.map((r) => r.fieldName)).toEqual(["user", "users"]);
    expect(result.notes).toEqual([]);
  });
});

describe("scanDescriptorFolders load failures", () => {
  it("a descriptor that throws is reported", () => {
    const dir = path.join(__dirname, "__fixtures__", "load-failure");

    const result = scanDescriptorFolders([dir], []);

    expect(result.loadFailures).toEqual([{ file: path.join(dir, "bad.js"), error: "boom" }]);
    expect(result.entities.map((e) => e.labelName)).toEqual(["Document"]);
  });

  it("skips test code: __tests__ folders, *.spec.js and *.test.js are never loaded", () => {
    const throws = `throw new Error("test code must not be loaded");\n`;
    const dir = makeFolder({
      "document/document.entity.js": descriptorFile("DocumentDescriptor", "Document", { author: "User" }),
      "stripe/__tests__/mocks/stripe.mock.js": throws,
      "proforma/services/__tests__/proforma-service.harness.js": throws,
      "document/document.spec.js": throws,
      "document/document.test.js": throws,
    });

    const result = scanDescriptorFolders([dir], []);

    expect(result.loadFailures).toEqual([]);
    expect(result.entities.map((e) => e.labelName)).toEqual(["Document"]);
  });
});

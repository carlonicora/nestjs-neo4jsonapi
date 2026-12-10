import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { scanDescriptorFolders } from "./scan";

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

    const entities = scanDescriptorFolders([dir], []);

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

    const entities = scanDescriptorFolders([a, b], []);

    expect(entities.map((e) => e.labelName).sort()).toEqual(["Course", "Document"]);
  });

  it("keeps the first folder's entity when a label is in two folders", () => {
    const a = makeFolder({ "document.entity.js": descriptorFile("DocumentDescriptor", "Document", { x: "User" }) });
    const b = makeFolder({ "document.entity.js": descriptorFile("DocumentDescriptor", "Document", { y: "User" }) });

    const entities = scanDescriptorFolders([a, b], []);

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

    const [estimate] = scanDescriptorFolders([dir], []);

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

  it("throws when a folder does not exist", () => {
    expect(() => scanDescriptorFolders(["/nope"], [])).toThrow("Folder not found: /nope");
  });
});

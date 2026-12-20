import { describe, expect, it } from "vitest";
import type { CatalogEntity, CatalogRelationship } from "../../interfaces/graph.catalog.interface";
import { buildLinkPatch, readCurrentLinks, validateEdgeFields, validateTypedLink } from "../link.patch";

const relationship = (overrides: Partial<CatalogRelationship>): CatalogRelationship => ({
  name: "rel",
  dtoKey: "rel",
  sourceType: "issues",
  targetType: "articles",
  cardinality: "many",
  description: "",
  cypherDirection: "out",
  cypherLabel: "REL",
  isReverse: false,
  ...overrides,
});

const issue = {
  type: "issues",
  moduleId: "m",
  description: "",
  fields: [],
  relationships: [],
  nodeName: "issue",
  labelName: "Issue",
  personal: false,
  generatedFields: [],
} as CatalogEntity;

const highlights = relationship({
  name: "highlightArticles",
  dtoKey: "highlightArticles",
  edgeFields: [{ name: "highlightDescription", type: "string", required: true }],
});
const location = relationship({ name: "happensAtLocation", dtoKey: "location", targetType: "locations" });
const tagIssue = relationship({ name: "containedByIssue", dtoKey: "issue", targetType: "issues", cardinality: "one" });

describe("readCurrentLinks", () => {
  it("reads an array of related records with their edge props", () => {
    const record = {
      id: "s1",
      highlightArticles: [{ id: "a", name: "A" }, { id: "b" }],
      highlightArticlesEdgeProps: { a: { highlightDescription: "Old" } },
    };
    expect(readCurrentLinks(record, highlights)).toEqual([
      { id: "a", meta: { highlightDescription: "Old" } },
      { id: "b" },
    ]);
  });

  it("reads a single object for a to-one relationship", () => {
    expect(readCurrentLinks({ id: "c1", containedByIssue: { id: "s9", name: "S" } }, tagIssue)).toEqual([{ id: "s9" }]);
  });

  it("reads nothing from a missing record or relationship", () => {
    expect(readCurrentLinks(null, highlights)).toEqual([]);
    expect(readCurrentLinks({ id: "s1" }, highlights)).toEqual([]);
  });
});

describe("buildLinkPatch", () => {
  it("appends to a many link, keyed by dtoKey", () => {
    expect(
      buildLinkPatch({
        entity: issue,
        relationship: location,
        id: "s1",
        mode: "link",
        current: [{ id: "l1" }],
        targetIds: ["l2"],
        single: false,
      }),
    ).toEqual({
      type: "issues",
      id: "s1",
      relationships: {
        location: {
          data: [
            { type: "locations", id: "l1" },
            { type: "locations", id: "l2" },
          ],
        },
      },
    });
  });

  it("removes on unlink, down to an empty list", () => {
    const patch = buildLinkPatch({
      entity: issue,
      relationship: location,
      id: "s1",
      mode: "unlink",
      current: [{ id: "l1" }, { id: "l2" }],
      targetIds: ["l1"],
      single: false,
    });
    expect(patch.relationships!.location.data).toEqual([{ type: "locations", id: "l2" }]);

    const emptied = buildLinkPatch({
      entity: issue,
      relationship: location,
      id: "s1",
      mode: "unlink",
      current: [{ id: "l1" }],
      targetIds: ["l1"],
      single: false,
    });
    expect(emptied.relationships!.location.data).toEqual([]);
  });

  it("replaces a single link with the new record only", () => {
    const patch = buildLinkPatch({
      entity: issue,
      relationship: location,
      id: "s1",
      mode: "link",
      current: [{ id: "l1" }],
      targetIds: ["l2"],
      single: true,
    });
    expect(patch.relationships!.location.data).toEqual([{ type: "locations", id: "l2" }]);
  });

  it("sends one data object for a to-one relationship", () => {
    const patch = buildLinkPatch({
      entity: { ...issue, type: "tags" },
      relationship: tagIssue,
      id: "c1",
      mode: "link",
      current: [{ id: "s9" }],
      targetIds: ["s2"],
      single: true,
    });
    expect(patch.relationships!.issue.data).toEqual({ type: "issues", id: "s2" });
  });

  it("gives every item of an edge-field relationship its full meta", () => {
    const patch = buildLinkPatch({
      entity: issue,
      relationship: highlights,
      id: "s1",
      mode: "link",
      current: [{ id: "a", meta: { highlightDescription: "Old" } }, { id: "b" }],
      targetIds: ["c"],
      edgeFields: [{ highlightDescription: "New" }],
      single: false,
    });
    expect(patch.relationships!.highlightArticles.data).toEqual([
      { type: "articles", id: "a", meta: { highlightDescription: "Old" } },
      { type: "articles", id: "b", meta: { highlightDescription: null } },
      { type: "articles", id: "c", meta: { highlightDescription: "New" } },
    ]);
  });
});

describe("validateEdgeFields", () => {
  it("refuses a blank required value", () => {
    expect(validateEdgeFields(highlights, ["a"], [{ highlightDescription: "  " }])).toBe(
      'Relationship "highlightArticles" needs "highlightDescription" for every record linked.',
    );
    expect(validateEdgeFields(highlights, ["a"], undefined)).toBe(
      'Relationship "highlightArticles" needs "highlightDescription" for every record linked.',
    );
  });

  it("refuses unknown keys, wrong types, length mismatches and edge fields where none exist", () => {
    expect(validateEdgeFields(highlights, ["a"], [{ highlightDescription: "x", mood: "y" }])).toBe(
      'Relationship "highlightArticles" has no edge field "mood". Edge fields: [highlightDescription].',
    );
    expect(validateEdgeFields(highlights, ["a"], [{ highlightDescription: 3 }])).toBe(
      'Edge field "highlightDescription" on relationship "highlightArticles" must be a string.',
    );
    expect(validateEdgeFields(highlights, ["a", "b"], [{ highlightDescription: "x" }])).toBe(
      "edgeFields must have one entry per id in targetIds.",
    );
    expect(validateEdgeFields(location, ["a"], [{ x: 1 }])).toBe(
      'Relationship "happensAtLocation" has no edge fields.',
    );
    expect(validateEdgeFields(highlights, ["a"], [{ highlightDescription: "ok" }])).toBeNull();
  });
});

describe("validateTypedLink", () => {
  const base = { entity: issue, id: "s1", labels: { a: "Vey", l1: "Inn" } };

  it("refuses an already-linked record, a missing one on unlink, duplicates and self links", () => {
    expect(
      validateTypedLink({ ...base, relationship: location, mode: "link", current: [{ id: "a" }], targetIds: ["a"] }),
    ).toBe("Already linked: Vey");
    expect(validateTypedLink({ ...base, relationship: location, mode: "unlink", current: [], targetIds: ["l1"] })).toBe(
      "Not linked: Inn",
    );
    expect(
      validateTypedLink({ ...base, relationship: location, mode: "link", current: [], targetIds: ["x", "x"] }),
    ).toMatch(/more than once/);
    const enabledBy = relationship({ name: "enabledByIssues", targetType: "issues" });
    expect(
      validateTypedLink({ ...base, relationship: enabledBy, mode: "link", current: [], targetIds: ["s1"] }),
    ).toMatch(/itself/);
  });

  it("applies the single-link rules", () => {
    const single = { ...issue, singleRelationships: ["happensAtLocation"] };
    expect(
      validateTypedLink({
        ...base,
        entity: single,
        relationship: location,
        mode: "link",
        current: [{ id: "l1" }],
        targetIds: ["l1"],
      }),
    ).toBe("Already linked: Inn");
    expect(
      validateTypedLink({
        ...base,
        entity: single,
        relationship: location,
        mode: "link",
        current: [],
        targetIds: ["x", "y"],
      }),
    ).toBe('Relationship "happensAtLocation" on issues holds a single record; link exactly one.');
    expect(
      validateTypedLink({
        ...base,
        entity: single,
        relationship: location,
        mode: "unlink",
        current: [{ id: "l1" }],
        targetIds: ["l1"],
      }),
    ).toBe(
      'Relationship "happensAtLocation" on issues holds a single record and cannot be cleared. Link a different record instead.',
    );
  });
});

import { describe, expect, it } from "vitest";
import type { CatalogEntity, CatalogRelationship } from "../../interfaces/graph.catalog.interface";
import { buildLinkPatch, readCurrentLinks, validateEdgeFields, validateTypedLink } from "../link.patch";

const relationship = (overrides: Partial<CatalogRelationship>): CatalogRelationship => ({
  name: "rel",
  dtoKey: "rel",
  sourceType: "scenes",
  targetType: "npcs",
  cardinality: "many",
  description: "",
  cypherDirection: "out",
  cypherLabel: "REL",
  isReverse: false,
  ...overrides,
});

const scene = {
  type: "scenes",
  moduleId: "m",
  description: "",
  fields: [],
  relationships: [],
  nodeName: "scene",
  labelName: "Scene",
  personal: false,
  generatedFields: [],
} as CatalogEntity;

const tensions = relationship({
  name: "tensionNpcs",
  dtoKey: "tensionNpcs",
  edgeFields: [{ name: "tensionDescription", type: "string", required: true }],
});
const location = relationship({ name: "happensAtLocation", dtoKey: "location", targetType: "locations" });
const clueScene = relationship({ name: "containedByScene", dtoKey: "scene", targetType: "scenes", cardinality: "one" });

describe("readCurrentLinks", () => {
  it("reads an array of related records with their edge props", () => {
    const record = {
      id: "s1",
      tensionNpcs: [{ id: "a", name: "A" }, { id: "b" }],
      tensionNpcsEdgeProps: { a: { tensionDescription: "Old" } },
    };
    expect(readCurrentLinks(record, tensions)).toEqual([{ id: "a", meta: { tensionDescription: "Old" } }, { id: "b" }]);
  });

  it("reads a single object for a to-one relationship", () => {
    expect(readCurrentLinks({ id: "c1", containedByScene: { id: "s9", name: "S" } }, clueScene)).toEqual([
      { id: "s9" },
    ]);
  });

  it("reads nothing from a missing record or relationship", () => {
    expect(readCurrentLinks(null, tensions)).toEqual([]);
    expect(readCurrentLinks({ id: "s1" }, tensions)).toEqual([]);
  });
});

describe("buildLinkPatch", () => {
  it("appends to a many link, keyed by dtoKey", () => {
    expect(
      buildLinkPatch({
        entity: scene,
        relationship: location,
        id: "s1",
        mode: "link",
        current: [{ id: "l1" }],
        targetIds: ["l2"],
        single: false,
      }),
    ).toEqual({
      type: "scenes",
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
      entity: scene,
      relationship: location,
      id: "s1",
      mode: "unlink",
      current: [{ id: "l1" }, { id: "l2" }],
      targetIds: ["l1"],
      single: false,
    });
    expect(patch.relationships!.location.data).toEqual([{ type: "locations", id: "l2" }]);

    const emptied = buildLinkPatch({
      entity: scene,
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
      entity: scene,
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
      entity: { ...scene, type: "clues" },
      relationship: clueScene,
      id: "c1",
      mode: "link",
      current: [{ id: "s9" }],
      targetIds: ["s2"],
      single: true,
    });
    expect(patch.relationships!.scene.data).toEqual({ type: "scenes", id: "s2" });
  });

  it("gives every item of an edge-field relationship its full meta", () => {
    const patch = buildLinkPatch({
      entity: scene,
      relationship: tensions,
      id: "s1",
      mode: "link",
      current: [{ id: "a", meta: { tensionDescription: "Old" } }, { id: "b" }],
      targetIds: ["c"],
      edgeFields: [{ tensionDescription: "New" }],
      single: false,
    });
    expect(patch.relationships!.tensionNpcs.data).toEqual([
      { type: "npcs", id: "a", meta: { tensionDescription: "Old" } },
      { type: "npcs", id: "b", meta: { tensionDescription: null } },
      { type: "npcs", id: "c", meta: { tensionDescription: "New" } },
    ]);
  });
});

describe("validateEdgeFields", () => {
  it("refuses a blank required value", () => {
    expect(validateEdgeFields(tensions, ["a"], [{ tensionDescription: "  " }])).toBe(
      'Relationship "tensionNpcs" needs "tensionDescription" for every record linked.',
    );
    expect(validateEdgeFields(tensions, ["a"], undefined)).toBe(
      'Relationship "tensionNpcs" needs "tensionDescription" for every record linked.',
    );
  });

  it("refuses unknown keys, wrong types, length mismatches and edge fields where none exist", () => {
    expect(validateEdgeFields(tensions, ["a"], [{ tensionDescription: "x", mood: "y" }])).toBe(
      'Relationship "tensionNpcs" has no edge field "mood". Edge fields: [tensionDescription].',
    );
    expect(validateEdgeFields(tensions, ["a"], [{ tensionDescription: 3 }])).toBe(
      'Edge field "tensionDescription" on relationship "tensionNpcs" must be a string.',
    );
    expect(validateEdgeFields(tensions, ["a", "b"], [{ tensionDescription: "x" }])).toBe(
      "edgeFields must have one entry per id in targetIds.",
    );
    expect(validateEdgeFields(location, ["a"], [{ x: 1 }])).toBe(
      'Relationship "happensAtLocation" has no edge fields.',
    );
    expect(validateEdgeFields(tensions, ["a"], [{ tensionDescription: "ok" }])).toBeNull();
  });
});

describe("validateTypedLink", () => {
  const base = { entity: scene, id: "s1", labels: { a: "Vey", l1: "Inn" } };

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
    const enabledBy = relationship({ name: "enabledByScenes", targetType: "scenes" });
    expect(
      validateTypedLink({ ...base, relationship: enabledBy, mode: "link", current: [], targetIds: ["s1"] }),
    ).toMatch(/itself/);
  });

  it("applies the single-link rules", () => {
    const single = { ...scene, singleRelationships: ["happensAtLocation"] };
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
    ).toBe('Relationship "happensAtLocation" on scenes holds a single record; link exactly one.');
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
      'Relationship "happensAtLocation" on scenes holds a single record and cannot be cleared. Link a different record instead.',
    );
  });
});

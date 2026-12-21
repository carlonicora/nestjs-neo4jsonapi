import { afterAll, describe, expect, it } from "vitest";
import { entityDescriptorRegistry } from "../../registries/entity-descriptor.registry";
import { entityTenancyRegistry } from "../../registries/entity-tenancy.registry";
import { defineEntity } from "../define-entity";
import { restrictedFieldsOf } from "../restricted-fields";

/**
 * A projection (`isProjection: true`) is a read-only view of a label another descriptor owns.
 * Its `fields` are columns a custom query returns, not stored properties of the label, so it
 * must derive no schema: no FULLTEXT index, no constraint. The owner alone defines the label's
 * schema. Its `restrictedTo` and `kind` keep working as on any descriptor.
 */
describe("defineEntity — isProjection derives no schema", () => {
  const owner = defineEntity<{ name: string; notes: string }>()({
    type: "projection-spec-owners",
    endpoint: "projection-spec-owners",
    nodeName: "projectionSpecOwner",
    labelName: "ProjectionSpecOwner",
    fields: {
      name: { type: "string", required: true },
      notes: { type: "string" },
    },
    relationships: {},
  });

  const projection = defineEntity<{ ownerName: string; currency: string; margin: number; total: number }>()({
    type: "projection-spec-rows",
    endpoint: "projection-spec-rows",
    nodeName: "projectionSpecRow",
    labelName: "ProjectionSpecOwner",
    isProjection: true,
    fields: {
      ownerName: { type: "string" },
      currency: { type: "string" },
      margin: { type: "number", kind: { type: "money" }, restrictedTo: "m-cost" },
      total: { type: "number", kind: { type: "money" } },
    },
    relationships: {},
  });

  afterAll(() => {
    entityDescriptorRegistry.unregister("projection-spec-owners");
    entityDescriptorRegistry.unregister("projection-spec-rows");
    entityTenancyRegistry.unregister("ProjectionSpecOwner");
  });

  it("derives no FULLTEXT index for a projection, even with string fields", () => {
    expect(projection.indexes).toEqual([]);
    expect(projection.fulltextIndexName).toBe("");
  });

  it("derives no constraint for a projection", () => {
    expect(projection.constraints).toEqual([]);
  });

  it("still derives the owner's schema", () => {
    expect(owner.constraints).toEqual([{ property: "id", type: "UNIQUE" }]);
    expect(owner.indexes).toEqual([
      { name: "projectionSpecOwner_search_index", properties: ["name", "notes"], type: "FULLTEXT" },
    ]);
    expect(owner.fulltextIndexName).toBe("projectionSpecOwner_search_index");
  });

  it("marks the projection's model, and only the projection's", () => {
    expect(projection.model.isProjection).toBe(true);
    expect(owner.model.isProjection).toBeUndefined();
  });

  it("keeps restrictedTo and kind on projection fields", () => {
    expect(restrictedFieldsOf(projection)).toEqual({ fields: { margin: "m-cost" }, edgeFields: {} });
    expect(projection.fields.margin).toEqual({ type: "number", kind: { type: "money" }, restrictedTo: "m-cost" });
    expect(projection.fields.total?.kind).toEqual({ type: "money" });
    expect(projection.fieldNames).toEqual(["ownerName", "currency", "margin", "total"]);
  });

  it("lists every defined descriptor, projections included, once", () => {
    const all = entityDescriptorRegistry.all();
    expect(all.filter((descriptor) => descriptor === owner)).toHaveLength(1);
    expect(all.filter((descriptor) => descriptor === projection)).toHaveLength(1);
  });
});

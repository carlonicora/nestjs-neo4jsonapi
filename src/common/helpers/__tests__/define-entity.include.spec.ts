import { afterAll, describe, it, expect } from "vitest";
import { entityDescriptorRegistry } from "../../registries/entity-descriptor.registry";
import { entityTenancyRegistry } from "../../registries/entity-tenancy.registry";
import { defineEntity, MAX_INCLUDE_DEPTH } from "../define-entity";

const authorMeta = { type: "authors", endpoint: "authors", nodeName: "author", labelName: "Author" };
const remarkMeta = { type: "remarks", endpoint: "remarks", nodeName: "remark", labelName: "Remark" };

type Remark = { id: string };

const buildRemark = (relOverrides: Record<string, any> = {}) =>
  defineEntity<Remark>()({
    ...remarkMeta,
    isCompanyScoped: false,
    fields: {},
    relationships: {
      author: {
        model: authorMeta,
        direction: "out",
        relationship: "AUTHORED_BY",
        cardinality: "one",
        required: false,
        ...relOverrides,
      },
    },
  });

// The registries are shared by every spec of the worker: leave no "articles" endpoint behind.
afterAll(() => {
  entityDescriptorRegistry.unregister("remarks");
  entityDescriptorRegistry.unregister("articles");
  entityTenancyRegistry.unregister("Remark");
  entityTenancyRegistry.unregister("Article");
});

describe("defineEntity — enriched RelationshipInfo", () => {
  it("populates direction/relationship/cardinality/required on singleChildrenRelationships", () => {
    const descriptor = buildRemark();
    const author = descriptor.model.singleChildrenRelationships!.find((r) => r.relationshipName === "author");
    expect(author).toMatchObject({
      nodeName: "author",
      relationshipName: "author",
      direction: "out",
      relationship: "AUTHORED_BY",
      cardinality: "one",
      required: false,
    });
  });
});

describe("defineEntity — include validation", () => {
  it("accepts a valid include path and preserves it on the descriptor", () => {
    const descriptor = defineEntity<{ id: string }>()({
      type: "articles",
      endpoint: "articles",
      nodeName: "article",
      labelName: "Article",
      isCompanyScoped: false,
      fields: {},
      relationships: {
        remarks: {
          model: remarkMeta,
          direction: "in",
          relationship: "PART_OF",
          cardinality: "many",
          include: ["author"],
        },
      },
    });
    expect(descriptor.relationships.remarks.include).toEqual(["author"]);
  });

  it("throws when an include path is deeper than MAX_INCLUDE_DEPTH", () => {
    const tooDeep = Array.from({ length: MAX_INCLUDE_DEPTH + 1 }, () => "x").join(".");
    expect(() =>
      defineEntity<{ id: string }>()({
        type: "articles",
        endpoint: "articles",
        nodeName: "article",
        labelName: "Article",
        isCompanyScoped: false,
        fields: {},
        relationships: {
          remarks: {
            model: remarkMeta,
            direction: "in",
            relationship: "PART_OF",
            cardinality: "many",
            include: [tooDeep],
          },
        },
      }),
    ).toThrow(/MAX_INCLUDE_DEPTH/);
  });

  it("throws when include is declared on a relationship that also has edge fields", () => {
    expect(() =>
      defineEntity<{ id: string }>()({
        type: "articles",
        endpoint: "articles",
        nodeName: "article",
        labelName: "Article",
        isCompanyScoped: false,
        fields: {},
        relationships: {
          remarks: {
            model: remarkMeta,
            direction: "in",
            relationship: "PART_OF",
            cardinality: "many",
            fields: [{ name: "position", type: "number" }],
            include: ["author"],
          },
        },
      }),
    ).toThrow(/edge .*fields.* include|include.*edge/i);
  });
});

describe("defineEntity — externalSource", () => {
  it("propagates externalSource onto RelationshipInfo (one and many)", () => {
    const descriptor = defineEntity<{ id: string }>()({
      type: "articles",
      endpoint: "articles",
      nodeName: "article",
      labelName: "Article",
      isCompanyScoped: false,
      fields: {},
      relationships: {
        author: {
          model: authorMeta,
          direction: "out",
          relationship: "AUTHORED_BY",
          cardinality: "one",
          externalSource: true,
        },
        remarks: {
          model: remarkMeta,
          direction: "in",
          relationship: "PART_OF",
          cardinality: "many",
          externalSource: true,
        },
      },
    });
    expect(descriptor.model.singleChildrenRelationships!.find((r) => r.relationshipName === "author")).toMatchObject({
      externalSource: true,
    });
    expect(descriptor.model.childrenRelationships!.find((r) => r.relationshipName === "remarks")).toMatchObject({
      externalSource: true,
    });
  });

  it("leaves externalSource undefined by default", () => {
    const author = buildRemark().model.singleChildrenRelationships!.find((r) => r.relationshipName === "author");
    expect(author!.externalSource).toBeUndefined();
  });

  it("throws when externalSource is combined with include", () => {
    expect(() =>
      defineEntity<{ id: string }>()({
        type: "articles",
        endpoint: "articles",
        nodeName: "article",
        labelName: "Article",
        isCompanyScoped: false,
        fields: {},
        relationships: {
          remarks: {
            model: remarkMeta,
            direction: "in",
            relationship: "PART_OF",
            cardinality: "many",
            include: ["author"],
            externalSource: true,
          },
        },
      }),
    ).toThrow(/externalSource/);
  });
});

describe("defineEntity — readAs", () => {
  const article = (remarks: Record<string, unknown>) =>
    defineEntity<{ id: string }>()({
      type: "articles",
      endpoint: "articles",
      nodeName: "article",
      labelName: "Article",
      isCompanyScoped: false,
      fields: {},
      relationships: {
        remarks: {
          model: remarkMeta,
          direction: "in",
          relationship: "PART_OF",
          cardinality: "many",
          ...remarks,
        } as any,
      },
    });

  it('accepts include together with edge fields when the relationship declares readAs: "list"', () => {
    const descriptor = article({ fields: [{ name: "position", type: "number" }], include: ["author"], readAs: "list" });
    expect(descriptor.relationships.remarks.include).toEqual(["author"]);
    expect(descriptor.relationships.remarks.fields).toEqual([{ name: "position", type: "number" }]);
  });

  it('still throws on include with edge fields under readAs: "rows", and names the opt-in', () => {
    expect(() =>
      article({ fields: [{ name: "position", type: "number" }], include: ["author"], readAs: "rows" }),
    ).toThrow(/not supported \(v1\)\. Declare readAs: "list"/);
  });

  it('throws when readAs: "list" is declared on a cardinality "one" relationship', () => {
    expect(() => article({ cardinality: "one", readAs: "list" })).toThrow(
      /relationship "remarks" declares readAs: "list"; it is only supported on a cardinality "many" relationship/,
    );
  });

  it("carries readAs onto RelationshipInfo only when declared", () => {
    const listed = article({ readAs: "list" }).model.childrenRelationships!.find(
      (r) => r.relationshipName === "remarks",
    );
    expect(listed!.readAs).toBe("list");
    const plain = article({}).model.childrenRelationships!.find((r) => r.relationshipName === "remarks");
    expect(plain).not.toHaveProperty("readAs");
  });
});

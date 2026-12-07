import { describe, it, expect } from "vitest";
import { defineEntity, MAX_INCLUDE_DEPTH } from "../define-entity";

const npcMeta = { type: "npcs", endpoint: "npcs", nodeName: "npc", labelName: "Npc" };
const turnMeta = { type: "turns", endpoint: "turns", nodeName: "turn", labelName: "Turn" };

type Turn = { id: string };

const buildTurn = (relOverrides: Record<string, any> = {}) =>
  defineEntity<Turn>()({
    ...turnMeta,
    isCompanyScoped: false,
    fields: {},
    relationships: {
      npc: {
        model: npcMeta,
        direction: "out",
        relationship: "PLAYED_BY",
        cardinality: "one",
        required: false,
        ...relOverrides,
      },
    },
  });

describe("defineEntity — enriched RelationshipInfo", () => {
  it("populates direction/relationship/cardinality/required on singleChildrenRelationships", () => {
    const descriptor = buildTurn();
    const npc = descriptor.model.singleChildrenRelationships!.find((r) => r.relationshipName === "npc");
    expect(npc).toMatchObject({
      nodeName: "npc",
      relationshipName: "npc",
      direction: "out",
      relationship: "PLAYED_BY",
      cardinality: "one",
      required: false,
    });
  });
});

describe("defineEntity — include validation", () => {
  it("accepts a valid include path and preserves it on the descriptor", () => {
    const descriptor = defineEntity<{ id: string }>()({
      type: "rounds",
      endpoint: "rounds",
      nodeName: "round",
      labelName: "Round",
      isCompanyScoped: false,
      fields: {},
      relationships: {
        turns: { model: turnMeta, direction: "in", relationship: "PART_OF", cardinality: "many", include: ["npc"] },
      },
    });
    expect(descriptor.relationships.turns.include).toEqual(["npc"]);
  });

  it("throws when an include path is deeper than MAX_INCLUDE_DEPTH", () => {
    const tooDeep = Array.from({ length: MAX_INCLUDE_DEPTH + 1 }, () => "x").join(".");
    expect(() =>
      defineEntity<{ id: string }>()({
        type: "rounds",
        endpoint: "rounds",
        nodeName: "round",
        labelName: "Round",
        isCompanyScoped: false,
        fields: {},
        relationships: {
          turns: { model: turnMeta, direction: "in", relationship: "PART_OF", cardinality: "many", include: [tooDeep] },
        },
      }),
    ).toThrow(/MAX_INCLUDE_DEPTH/);
  });

  it("throws when include is declared on a relationship that also has edge fields", () => {
    expect(() =>
      defineEntity<{ id: string }>()({
        type: "rounds",
        endpoint: "rounds",
        nodeName: "round",
        labelName: "Round",
        isCompanyScoped: false,
        fields: {},
        relationships: {
          turns: {
            model: turnMeta,
            direction: "in",
            relationship: "PART_OF",
            cardinality: "many",
            fields: [{ name: "position", type: "number" }],
            include: ["npc"],
          },
        },
      }),
    ).toThrow(/edge .*fields.* include|include.*edge/i);
  });
});

describe("defineEntity — externalSource", () => {
  it("propagates externalSource onto RelationshipInfo (one and many)", () => {
    const descriptor = defineEntity<{ id: string }>()({
      type: "rounds",
      endpoint: "rounds",
      nodeName: "round",
      labelName: "Round",
      isCompanyScoped: false,
      fields: {},
      relationships: {
        npc: { model: npcMeta, direction: "out", relationship: "PLAYED_BY", cardinality: "one", externalSource: true },
        turns: { model: turnMeta, direction: "in", relationship: "PART_OF", cardinality: "many", externalSource: true },
      },
    });
    expect(descriptor.model.singleChildrenRelationships!.find((r) => r.relationshipName === "npc")).toMatchObject({
      externalSource: true,
    });
    expect(descriptor.model.childrenRelationships!.find((r) => r.relationshipName === "turns")).toMatchObject({
      externalSource: true,
    });
  });

  it("leaves externalSource undefined by default", () => {
    const npc = buildTurn().model.singleChildrenRelationships!.find((r) => r.relationshipName === "npc");
    expect(npc!.externalSource).toBeUndefined();
  });

  it("throws when externalSource is combined with include", () => {
    expect(() =>
      defineEntity<{ id: string }>()({
        type: "rounds",
        endpoint: "rounds",
        nodeName: "round",
        labelName: "Round",
        isCompanyScoped: false,
        fields: {},
        relationships: {
          turns: {
            model: turnMeta,
            direction: "in",
            relationship: "PART_OF",
            cardinality: "many",
            include: ["npc"],
            externalSource: true,
          },
        },
      }),
    ).toThrow(/externalSource/);
  });
});

describe("defineEntity — readAs", () => {
  const round = (turns: Record<string, unknown>) =>
    defineEntity<{ id: string }>()({
      type: "rounds",
      endpoint: "rounds",
      nodeName: "round",
      labelName: "Round",
      isCompanyScoped: false,
      fields: {},
      relationships: {
        turns: { model: turnMeta, direction: "in", relationship: "PART_OF", cardinality: "many", ...turns } as any,
      },
    });

  it('accepts include together with edge fields when the relationship declares readAs: "list"', () => {
    const descriptor = round({ fields: [{ name: "position", type: "number" }], include: ["npc"], readAs: "list" });
    expect(descriptor.relationships.turns.include).toEqual(["npc"]);
    expect(descriptor.relationships.turns.fields).toEqual([{ name: "position", type: "number" }]);
  });

  it('still throws on include with edge fields under readAs: "rows", and names the opt-in', () => {
    expect(() => round({ fields: [{ name: "position", type: "number" }], include: ["npc"], readAs: "rows" })).toThrow(
      /not supported \(v1\)\. Declare readAs: "list"/,
    );
  });

  it('throws when readAs: "list" is declared on a cardinality "one" relationship', () => {
    expect(() => round({ cardinality: "one", readAs: "list" })).toThrow(
      /relationship "turns" declares readAs: "list"; it is only supported on a cardinality "many" relationship/,
    );
  });

  it("carries readAs onto RelationshipInfo only when declared", () => {
    const listed = round({ readAs: "list" }).model.childrenRelationships!.find((r) => r.relationshipName === "turns");
    expect(listed!.readAs).toBe("list");
    const plain = round({}).model.childrenRelationships!.find((r) => r.relationshipName === "turns");
    expect(plain).not.toHaveProperty("readAs");
  });
});

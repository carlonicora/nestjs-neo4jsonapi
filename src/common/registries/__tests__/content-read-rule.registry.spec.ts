import { afterEach, describe, expect, it } from "vitest";
import { contentReadRuleRegistry } from "../content-read-rule.registry";

const rule = (over: Record<string, unknown> = {}) => ({
  label: "PrivateNote",
  predicate: ({ alias }: { alias: string }) => `${alias}.ownerId = $currentUserId`,
  ...over,
});

describe("contentReadRuleRegistry", () => {
  afterEach(() => contentReadRuleRegistry.clear());

  it("answers nothing when no rule is registered", () => {
    expect(contentReadRuleRegistry.conjuncts({ alias: "data", hasUser: true })).toEqual([]);
    expect(contentReadRuleRegistry.conjuncts({ alias: "data", hasUser: false })).toEqual([]);
    expect(contentReadRuleRegistry.communityExcludedLabels()).toEqual([]);
  });

  it("compiles a rule on the given alias, leaving every other label alone", () => {
    contentReadRuleRegistry.register(rule());
    expect(contentReadRuleRegistry.conjuncts({ alias: "scopedData", hasUser: true })).toEqual([
      "(NOT scopedData:PrivateNote OR (scopedData.ownerId = $currentUserId))",
    ]);
  });

  it("refuses the label altogether when there is no user", () => {
    contentReadRuleRegistry.register(rule());
    expect(contentReadRuleRegistry.conjuncts({ alias: "data", hasUser: false })).toEqual(["NOT data:PrivateNote"]);
  });

  it("replaces the rule of the same label and keeps the others, in registration order", () => {
    contentReadRuleRegistry.register(rule());
    contentReadRuleRegistry.register(rule({ label: "Journal", excludeFromCommunities: true }));
    contentReadRuleRegistry.register(rule({ predicate: () => "false" }));
    expect(contentReadRuleRegistry.conjuncts({ alias: "data", hasUser: true })).toEqual([
      "(NOT data:PrivateNote OR (false))",
      "(NOT data:Journal OR (data.ownerId = $currentUserId))",
    ]);
  });

  it("lists only the labels that asked to stay out of communities", () => {
    contentReadRuleRegistry.register(rule());
    contentReadRuleRegistry.register(rule({ label: "Journal", excludeFromCommunities: true }));
    expect(contentReadRuleRegistry.communityExcludedLabels()).toEqual(["Journal"]);
  });

  it.each(["", "Private Note", "Note) OR (true", "1Note"])("refuses the label %j", (label) => {
    expect(() => contentReadRuleRegistry.register(rule({ label }))).toThrow("is not a valid Neo4j label");
  });

  it("refuses an empty predicate", () => {
    expect(() => contentReadRuleRegistry.register(rule({ predicate: () => "  " }))).toThrow("empty predicate");
  });

  it("refuses a parameter the retrieval queries do not bind", () => {
    expect(() =>
      contentReadRuleRegistry.register(rule({ predicate: () => "data.ownerId = $ownerId AND $companyId = 'x'" })),
    ).toThrow("uses $ownerId; only $currentUserId and $companyId are bound");
  });

  it.each(["(data)-[:OWNED_BY]->(currentUser)", "(data)-[:IN]->( company )", "(currentUser:User)-->(data)"])(
    "refuses the request aliases, which are out of scope there: %s",
    (pattern) => {
      expect(() => contentReadRuleRegistry.register(rule({ predicate: () => `EXISTS { MATCH ${pattern} }` }))).toThrow(
        "currentUser and company are not in scope",
      );
    },
  );

  it("a refused rule leaves the registry as it was", () => {
    contentReadRuleRegistry.register(rule());
    expect(() => contentReadRuleRegistry.register(rule({ predicate: () => "$nope" }))).toThrow();
    expect(contentReadRuleRegistry.conjuncts({ alias: "data", hasUser: true })).toHaveLength(1);
    expect(contentReadRuleRegistry.conjuncts({ alias: "data", hasUser: true })[0]).toContain("ownerId");
  });
});

import { describe, expect, it } from "vitest";
import { buildScopeExists, buildScopePattern, scopePaths } from "../scope.pattern";

const partyTo = {
  key: "",
  dtoKey: "",
  cypherLabel: "PARTY_TO",
  cypherDirection: "out",
  targetLabel: "Campaign",
  targetType: "campaigns",
  inline: true,
};
const memberContact = {
  key: "",
  dtoKey: "",
  cypherLabel: "MEMBER_CONTACT",
  cypherDirection: "in",
  targetLabel: "Membership",
  targetType: "memberships",
  inline: true,
};
const memberOf = {
  key: "campaign",
  dtoKey: "campaign",
  cypherLabel: "MEMBER_OF",
  cypherDirection: "out",
  targetLabel: "Campaign",
  targetType: "campaigns",
};

const multi = {
  rootType: "campaigns",
  rootLabel: "Campaign",
  path: [partyTo],
  alternativePaths: [[memberContact, memberOf]],
} as any;
const single = { rootType: "campaigns", rootLabel: "Campaign", path: [partyTo] } as any;

describe("scope.pattern", () => {
  it("scopePaths lists path first, then the alternatives", () => {
    expect(scopePaths(multi)).toEqual([[partyTo], [memberContact, memberOf]]);
    expect(scopePaths(single)).toEqual([[partyTo]]);
  });

  it("buildScopePattern walks the given path", () => {
    expect(buildScopePattern({ scope: multi, path: multi.alternativePaths[0], alias: "n", paramName: "id" })).toBe(
      "(n)<-[:MEMBER_CONTACT]-(:Membership)-[:MEMBER_OF]->(:Campaign { id: $id })",
    );
  });

  it("buildScopePattern walks scope.path when no path is given", () => {
    expect(buildScopePattern({ scope: multi, alias: "n", paramName: "id" })).toBe(
      "(n)-[:PARTY_TO]->(:Campaign { id: $id })",
    );
  });

  it("buildScopeExists keeps the single-path form", () => {
    expect(buildScopeExists({ scope: single, alias: "n", paramName: "id" })).toBe(
      "EXISTS { MATCH (n)-[:PARTY_TO]->(:Campaign { id: $id }) }",
    );
  });

  it("buildScopeExists ORs one EXISTS per path", () => {
    expect(buildScopeExists({ scope: multi, alias: "n", paramName: "id" })).toBe(
      "(EXISTS { MATCH (n)-[:PARTY_TO]->(:Campaign { id: $id }) } OR EXISTS { MATCH (n)<-[:MEMBER_CONTACT]-(:Membership)-[:MEMBER_OF]->(:Campaign { id: $id }) })",
    );
  });
});

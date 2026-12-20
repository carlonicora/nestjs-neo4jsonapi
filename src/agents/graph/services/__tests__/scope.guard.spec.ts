import { describe, expect, it, vi } from "vitest";
import type { Neo4jScalarRow, Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { ScopeGuard } from "../scope.guard";

// buildMatchClause never reads the database; the guard still needs the dependency.
const unusedNeo4j = { read: vi.fn() } as unknown as Neo4jService;

const transcriptSegment = {
  type: "transcript-segments",
  labelName: "TranscriptSegment",
  scope: {
    rootType: "projects",
    rootLabel: "Project",
    path: [
      {
        key: "transcript",
        cypherLabel: "PART_OF",
        cypherDirection: "out",
        targetLabel: "Transcript",
        targetType: "transcripts",
      },
      {
        key: "recording",
        cypherLabel: "FROM_RECORDING",
        cypherDirection: "out",
        targetLabel: "Recording",
        targetType: "recordings",
      },
      {
        key: "project",
        cypherLabel: "PART_OF",
        cypherDirection: "out",
        targetLabel: "Project",
        targetType: "projects",
      },
    ],
  },
} as any;

const articleInbound = {
  type: "articles",
  labelName: "Article",
  scope: {
    rootType: "projects",
    rootLabel: "Project",
    path: [
      {
        key: "project",
        cypherLabel: "OWNS",
        cypherDirection: "in",
        targetLabel: "Project",
        targetType: "projects",
      },
    ],
  },
} as any;

const userInline = {
  type: "users",
  labelName: "User",
  scope: {
    rootType: "proceedings",
    rootLabel: "Proceeding",
    path: [
      {
        key: "",
        dtoKey: "",
        cypherLabel: "WORKS_ON|OWNS_PROCEEDING",
        cypherDirection: "out",
        targetLabel: "Proceeding",
        targetType: "proceedings",
        inline: true,
      },
    ],
  },
} as any;

const sharedLaw = { type: "laws", labelName: "Law", scopeShared: true } as any;

const partyToHop = {
  key: "",
  dtoKey: "",
  cypherLabel: "PARTY_TO",
  cypherDirection: "out",
  targetLabel: "Project",
  targetType: "projects",
  inline: true,
};
const memberContactHop = {
  key: "",
  dtoKey: "",
  cypherLabel: "MEMBER_CONTACT",
  cypherDirection: "in",
  targetLabel: "Membership",
  targetType: "memberships",
  inline: true,
};
const memberOfHop = {
  key: "project",
  dtoKey: "project",
  cypherLabel: "MEMBER_OF",
  cypherDirection: "out",
  targetLabel: "Project",
  targetType: "projects",
};
const contactMulti = {
  type: "contacts",
  labelName: "Contact",
  scope: {
    rootType: "projects",
    rootLabel: "Project",
    path: [partyToHop],
    alternativePaths: [[memberContactHop, memberOfHop]],
  },
} as any;

const scopedCtx = { companyId: "c", userId: "u", userModuleIds: [], scopeId: "proj-1", scopeType: "projects" };
const unscopedCtx = { companyId: "c", userId: "u", userModuleIds: [] };

describe("ScopeGuard.buildMatchClause", () => {
  it("emits a parameterised EXISTS chain for a three-hop scope", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => transcriptSegment } as any, unusedNeo4j);
    const result = guard.buildMatchClause({ entity: transcriptSegment, ctx: scopedCtx, nodeAlias: "node" })!;

    expect(result.cypher.replace(/\s+/g, " ").trim()).toBe(
      "AND EXISTS { MATCH (node)-[:PART_OF]->(:Transcript)-[:FROM_RECORDING]->(:Recording)-[:PART_OF]->(:Project { id: $scopeId }) }",
    );
    expect(result.params).toEqual({ scopeId: "proj-1" });
    expect(result.cypher).not.toContain("proj-1");
  });

  it("reverses the arrow for an inbound hop", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => articleInbound } as any, unusedNeo4j);
    const result = guard.buildMatchClause({ entity: articleInbound, ctx: scopedCtx, nodeAlias: "node" })!;
    expect(result.cypher).toContain("(node)<-[:OWNS]-(:Project { id: $scopeId })");
  });

  it("emits an alternation for an inline out hop", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => userInline } as any, unusedNeo4j);
    const ctx = { ...scopedCtx, scopeId: "p-1", scopeType: "proceedings" };
    const result = guard.buildMatchClause({ entity: userInline, ctx, nodeAlias: "node" })!;
    expect(result.cypher).toContain("-[:WORKS_ON|OWNS_PROCEEDING]->(:Proceeding { id: $scopeId })");
    expect(result.params).toEqual({ scopeId: "p-1" });
  });

  it("returns an empty clause (no constraint) for a scopeShared entity in a scoped run", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => sharedLaw } as any, unusedNeo4j);
    expect(guard.buildMatchClause({ entity: sharedLaw, ctx: scopedCtx, nodeAlias: "node" })).toEqual({
      cypher: "",
      params: {},
    });
  });

  it("returns null when the run is unscoped", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => transcriptSegment } as any, unusedNeo4j);
    expect(guard.buildMatchClause({ entity: transcriptSegment, ctx: unscopedCtx, nodeAlias: "node" })).toBeNull();
  });

  it("ORs one EXISTS per scope path", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => contactMulti } as any, unusedNeo4j);
    const result = guard.buildMatchClause({ entity: contactMulti, ctx: scopedCtx, nodeAlias: "node" })!;
    expect(result.cypher.replace(/\s+/g, " ").trim()).toBe(
      "AND (EXISTS { MATCH (node)-[:PARTY_TO]->(:Project { id: $scopeId }) } OR EXISTS { MATCH (node)<-[:MEMBER_CONTACT]-(:Membership)-[:MEMBER_OF]->(:Project { id: $scopeId }) })",
    );
    expect(result.params).toEqual({ scopeId: "proj-1" });
  });

  it("returns null when the entity's root type is not the run's scope type", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => transcriptSegment } as any, unusedNeo4j);
    const otherRoot = { ...scopedCtx, scopeType: "tenants" };
    expect(guard.buildMatchClause({ entity: transcriptSegment, ctx: otherRoot, nodeAlias: "node" })).toBeNull();
  });
});

// filter and findRootId read scalar columns through Neo4jService.readScalars, never the raw driver result.
const scalarRows = (rowsFor: (query: string) => Neo4jScalarRow[]) =>
  vi.fn(
    async (params: { query: string; queryParams?: Record<string, unknown>; map: (row: Neo4jScalarRow) => unknown }) =>
      rowsFor(params.query).map(params.map),
  );

describe("ScopeGuard.filter", () => {
  it("keeps only records the scope query returns", async () => {
    const readScalars = scalarRows(() => [{ id: "a" }]);
    const read = vi.fn();
    const guard = new ScopeGuard({ getEntityDetail: () => articleInbound } as any, { read, readScalars } as any);

    const kept = await guard.filter({
      type: "articles",
      records: [{ id: "a" }, { id: "b" }],
      ctx: scopedCtx,
    });

    expect(kept).toEqual([{ id: "a" }]);
    expect(readScalars).toHaveBeenCalledTimes(1);
    expect(readScalars.mock.calls[0][0].queryParams).toEqual({ ids: ["a", "b"], scopeId: scopedCtx.scopeId });
    expect(read).not.toHaveBeenCalled();
  });

  it("passes everything through when the run is unscoped", async () => {
    const readScalars = vi.fn();
    const guard = new ScopeGuard({ getEntityDetail: () => articleInbound } as any, { readScalars } as any);
    const records = [{ id: "a" }, { id: "b" }];
    await expect(guard.filter({ type: "articles", records, ctx: unscopedCtx })).resolves.toBe(records);
    expect(readScalars).not.toHaveBeenCalled();
  });

  it("keeps every record of a scopeShared type without querying", async () => {
    const readScalars = vi.fn();
    const guard = new ScopeGuard({ getEntityDetail: () => sharedLaw } as any, { readScalars } as any);
    const records = [{ id: "a" }, { id: "b" }];
    await expect(guard.filter({ type: "laws", records, ctx: scopedCtx })).resolves.toEqual(records);
    expect(readScalars).not.toHaveBeenCalled();
  });

  it("isInScope passes a scopeShared type through", async () => {
    const readScalars = vi.fn();
    const guard = new ScopeGuard({ getEntityDetail: () => sharedLaw } as any, { readScalars } as any);
    await expect(guard.isInScope({ type: "laws", id: "a", ctx: scopedCtx })).resolves.toBe(true);
    expect(readScalars).not.toHaveBeenCalled();
  });

  it("checks every scope path in one query", async () => {
    const readScalars = scalarRows(() => [{ id: "c1" }]);
    const guard = new ScopeGuard({ getEntityDetail: () => contactMulti } as any, { readScalars } as any);

    await expect(
      guard.filter({ type: "contacts", records: [{ id: "c1" }, { id: "c2" }], ctx: scopedCtx }),
    ).resolves.toEqual([{ id: "c1" }]);
    expect(readScalars).toHaveBeenCalledTimes(1);
    const [{ query }] = readScalars.mock.calls[0];
    expect(query).toContain("-[:PARTY_TO]->(:Project { id: $scopeId })");
    expect(query).toContain("<-[:MEMBER_CONTACT]-(:Membership)");
    expect(query).toContain(" OR EXISTS");
  });

  it("returns an empty list when the type is catalogued but unscoped in a scoped run", async () => {
    const readScalars = vi.fn();
    const guard = new ScopeGuard(
      { getEntityDetail: () => ({ type: "x", labelName: "X" }) } as any,
      { readScalars } as any,
    );
    await expect(guard.filter({ type: "x", records: [{ id: "a" }], ctx: scopedCtx })).resolves.toEqual([]);
    expect(readScalars).not.toHaveBeenCalled();
  });
});

describe("ScopeGuard.findRootId", () => {
  it("reads the root a record sits under through the scope path", async () => {
    const readScalars = scalarRows(() => [{ id: "proj-1" }]);
    const read = vi.fn();
    const guard = new ScopeGuard({ getEntityDetail: () => articleInbound } as any, { read, readScalars } as any);

    await expect(guard.findRootId({ type: "articles", id: "n1", userModuleIds: [] })).resolves.toBe("proj-1");
    const [{ query, queryParams }] = readScalars.mock.calls[0];
    expect(query).toContain("MATCH (node:Article { id: $id })");
    expect(query).toContain("(node)<-[:OWNS]-(scopeRoot:Project)");
    expect(queryParams).toEqual({ id: "n1" });
    expect(read).not.toHaveBeenCalled();
  });

  it("returns null when the record is not found", async () => {
    const readScalars = scalarRows(() => []);
    const guard = new ScopeGuard({ getEntityDetail: () => articleInbound } as any, { readScalars } as any);
    await expect(guard.findRootId({ type: "articles", id: "gone", userModuleIds: [] })).resolves.toBeNull();
  });

  it("reads the root through a later scope path when the first finds none", async () => {
    const readScalars = scalarRows((query) => (query.includes("MEMBER_CONTACT") ? [{ id: "proj-1" }] : []));
    const guard = new ScopeGuard({ getEntityDetail: () => contactMulti } as any, { readScalars } as any);

    await expect(guard.findRootId({ type: "contacts", id: "c1", userModuleIds: [] })).resolves.toBe("proj-1");
    expect(readScalars).toHaveBeenCalledTimes(2);
    expect(readScalars.mock.calls[0][0].query).toContain("(node)-[:PARTY_TO]->(scopeRoot:Project)");
    expect(readScalars.mock.calls[1][0].query).toContain(
      "(node)<-[:MEMBER_CONTACT]-(:Membership)-[:MEMBER_OF]->(scopeRoot:Project)",
    );
  });

  it("returns null without querying for a type with no scope chain", async () => {
    const readScalars = vi.fn();
    const guard = new ScopeGuard(
      { getEntityDetail: () => ({ type: "x", labelName: "X" }) } as any,
      { readScalars } as any,
    );
    await expect(guard.findRootId({ type: "x", id: "a", userModuleIds: [] })).resolves.toBeNull();
    expect(readScalars).not.toHaveBeenCalled();
  });
});

describe("ScopeGuard on a viaService type", () => {
  const massima = {
    type: "massime",
    labelName: "Massima",
    scope: { rootType: "projects", rootLabel: "Project", path: [], viaService: true },
  } as any;

  it("filter on a viaService type delegates to the service's filterInScope", async () => {
    const read = vi.fn();
    const filterInScope = vi.fn(async () => ["c", "a"]);
    const registry = { get: vi.fn(() => ({ filterInScope })) };
    const guard = new ScopeGuard({ getEntityDetail: () => massima } as any, { read } as any, registry as any);

    const kept = await guard.filter({
      type: "massime",
      records: [{ id: "a" }, { id: "b" }, { id: "c" }],
      ctx: scopedCtx,
    });

    expect(filterInScope).toHaveBeenCalledWith({ ids: ["a", "b", "c"], scopeType: "projects", scopeId: "proj-1" });
    expect(registry.get).toHaveBeenCalledWith("massime");
    // Only the returned ids, in the INPUT order.
    expect(kept).toEqual([{ id: "a" }, { id: "c" }]);
    expect(read).not.toHaveBeenCalled();
  });

  it("filter on a viaService type whose service lacks filterInScope returns []", async () => {
    const read = vi.fn();
    const registry = { get: vi.fn(() => ({ findRecordById: vi.fn() })) };
    const guard = new ScopeGuard({ getEntityDetail: () => massima } as any, { read } as any, registry as any);

    await expect(guard.filter({ type: "massime", records: [{ id: "a" }], ctx: scopedCtx })).resolves.toEqual([]);
    await expect(guard.isInScope({ type: "massime", id: "a", ctx: scopedCtx })).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("buildMatchClause returns null for a viaService type in a scoped run", () => {
    const guard = new ScopeGuard({ getEntityDetail: () => massima } as any, unusedNeo4j);
    expect(guard.buildMatchClause({ entity: massima, ctx: scopedCtx, nodeAlias: "node" })).toBeNull();
  });
});

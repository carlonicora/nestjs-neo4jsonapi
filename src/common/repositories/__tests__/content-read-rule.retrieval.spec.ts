import { ClsService } from "nestjs-cls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AtomicFactRepository } from "../../../foundations/atomicfact/repositories/atomicfact.repository";
import { ChunkRepository } from "../../../foundations/chunk/repositories/chunk.repository";
import { EXACT_SCAN_MAX_SCOPED_CHUNKS } from "../../../foundations/chunk/repositories/retrieval.constants";
import { KeyConceptRepository } from "../../../foundations/keyconcept/repositories/keyconcept.repository";
import { contentReadRuleRegistry } from "../../registries/content-read-rule.registry";
import { AGENT_SCOPE_CLS_KEY } from "../../types/agent.scope";
import { AgentScopeFilterService } from "../agent-scope.filter";
import { DefaultAiSourceQueryProvider } from "../default.ai-source-query.provider";

const RULE = {
  label: "PrivateNote",
  predicate: ({ alias }: { alias: string }) => `EXISTS { MATCH (${alias})-[:OWNED_BY]->(:User {id: $currentUserId}) }`,
  excludeFromCommunities: true,
};
const conjunct = (alias: string) =>
  `(NOT ${alias}:PrivateNote OR (EXISTS { MATCH (${alias})-[:OWNED_BY]->(:User {id: $currentUserId}) }))`;

let values: Map<string, unknown>;
let neo4j: Record<string, any>;
let scopedCount: number;

/** The three repositories over one filter; `filter` stands in for the pre-rule filter where a test needs it. */
const build = (filter?: AgentScopeFilterService) => {
  const cls = { get: (key: string) => values.get(key), has: (key: string) => values.has(key) } as unknown as ClsService;
  const scopeSource = {
    build: ({ alias }: { alias: string }) => ({ cypher: `(${alias}:Root)`, params: { agentScopeId: "root-1" } }),
  };
  const agentScope = filter ?? new AgentScopeFilterService(cls, scopeSource);
  const security = { recordAccess: () => "true", userHasAccess: () => "" } as any;
  const embedder = { vectoriseText: vi.fn(async () => [0.1]) } as any;
  const model = { getEmbedderDimensions: () => 1 } as any;
  const source = new DefaultAiSourceQueryProvider();
  return {
    chunks: new ChunkRepository(neo4j as any, model, embedder, cls, security, source, agentScope),
    facts: new AtomicFactRepository(neo4j as any, security, cls, source, agentScope),
    concepts: new KeyConceptRepository(neo4j as any, embedder, model, security, cls, source, agentScope),
  };
};
/** Every query text sent, in call order per method. */
const sent = (): string[] =>
  ["readScalars", "readMany", "readOne"].flatMap((m) => neo4j[m].mock.calls.map((call: any[]) => call[0].query));

beforeEach(() => {
  values = new Map<string, unknown>([
    ["companyId", "c-1"],
    ["userId", "u-1"],
  ]);
  scopedCount = 3;
  neo4j = {
    initQuery: vi.fn(() => ({ query: "", queryParams: { companyId: "c-1", currentUserId: "u-1" } })),
    readMany: vi.fn(async () => []),
    readOne: vi.fn(async () => null),
    readScalars: vi.fn(async ({ query, map }: any) =>
      query.includes("AS scopedCount") ? [map({ scopedCount })] : [map({ id: "chunk-1" })],
    ),
  };
});

afterEach(() => contentReadRuleRegistry.clear());

// The texts below are the queries as they were before read rules existed, whole and byte for byte:
// an application that registers no rule must keep sending exactly these.
describe("with no rule registered", () => {
  it("neighbours, unscoped: the query is unchanged", async () => {
    await build().concepts.findNeighboursByKeyConcepts({ keyConcepts: ["a"], dataLimits: {} });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toBe(`
      MATCH (startingKeyConcept:KeyConcept)<-[:RELATES_TO]-(keyConceptRelationship:KeyConceptRelationship)-[:RELATES_TO]->(keyconcept:KeyConcept)
      WHERE startingKeyConcept.value IN $keyConcepts
      AND NOT keyconcept.value IN $keyConcepts
      AND NOT EXISTS {
        MATCH (startingKeyConcept)<-[:HAS_KEY_CONCEPT]-()<-[:HAS_ATOMIC_FACT]-()-[:HAS_ATOMIC_FACT]->()-[:HAS_KEY_CONCEPT]->(keyconcept)
      }
      
      // Company scoping: the neighbour is reachable only if the relationship that
      // bridges to it belongs to the caller's company or is global (no company).
      // The previous gate accepted a relationship owned by ANY company and relied on
      // an unlinked aiSourceQuery data match, which leaked cross-company concepts.
      AND (
        $isCompanyIndependent = true
        OR (keyConceptRelationship)-[:BELONGS_TO]->(:Company {id: $companyId})
        OR NOT EXISTS { (keyConceptRelationship)-[:BELONGS_TO]->(:Company) }
      )
      WITH COLLECT(DISTINCT keyconcept) AS neighbors
      UNWIND neighbors AS candidateKeyConcept
      RETURN candidateKeyConcept
      LIMIT 100
    `);
  });

  it("neighbours, scoped: the query is unchanged", async () => {
    values.set(AGENT_SCOPE_CLS_KEY, { id: "root-1", type: "roots", label: "Root" });
    await build().concepts.findNeighboursByKeyConcepts({ keyConcepts: ["a"], dataLimits: {} });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toBe(`
      MATCH (startingKeyConcept:KeyConcept)<-[:RELATES_TO]-(keyConceptRelationship:KeyConceptRelationship)-[:RELATES_TO]->(keyconcept:KeyConcept)
      WHERE startingKeyConcept.value IN $keyConcepts
      AND NOT keyconcept.value IN $keyConcepts
      AND NOT EXISTS {
        MATCH (startingKeyConcept)<-[:HAS_KEY_CONCEPT]-()<-[:HAS_ATOMIC_FACT]-()-[:HAS_ATOMIC_FACT]->()-[:HAS_KEY_CONCEPT]->(keyconcept)
      }
      AND EXISTS {
        MATCH (keyConceptRelationship)-[:OCCURS_IN]->(:Chunk)<-[:HAS_CHUNK]-(scopedData)
        WHERE (scopedData:Root)
      }
      // Company scoping: the neighbour is reachable only if the relationship that
      // bridges to it belongs to the caller's company or is global (no company).
      // The previous gate accepted a relationship owned by ANY company and relied on
      // an unlinked aiSourceQuery data match, which leaked cross-company concepts.
      AND (
        $isCompanyIndependent = true
        OR (keyConceptRelationship)-[:BELONGS_TO]->(:Company {id: $companyId})
        OR NOT EXISTS { (keyConceptRelationship)-[:BELONGS_TO]->(:Company) }
      )
      WITH COLLECT(DISTINCT keyconcept) AS neighbors
      UNWIND neighbors AS candidateKeyConcept
      RETURN candidateKeyConcept
      LIMIT 100
    `);
  });

  it("chunks, facts and key concepts send what an unfiltered run sends", async () => {
    const run = async (filter?: AgentScopeFilterService): Promise<string[]> => {
      for (const method of ["readScalars", "readMany", "readOne"]) neo4j[method].mockClear();
      const { chunks, facts, concepts } = build(filter);
      await chunks.findPotentialChunks({ question: "q", dataLimits: {} });
      await facts.findAtomicFactsByKeyConcepts({
        keyConcepts: ["a"],
        skipChunkIds: [],
        skipAtomicFactIds: [],
        dataLimits: {},
      });
      await concepts.findPotentialKeyConcepts({ question: "q", dataLimits: {} });
      await chunks.findChunkById({ chunkId: "x", dataLimits: {} });
      await chunks.findChunksByIds({ chunkIds: ["x"], dataLimits: {} });
      return sent();
    };
    const unfiltered = {
      build: () => ({ cypher: "", params: {}, applied: false }),
      predicate: () => null,
    } as unknown as AgentScopeFilterService;

    const expected = await run(unfiltered);
    expect(expected.length).toBeGreaterThanOrEqual(5);
    expect(await run()).toEqual(expected);
  });
});

describe("with a rule registered", () => {
  beforeEach(() => contentReadRuleRegistry.register(RULE));

  it.each([
    ["exact scan", 3],
    ["vector index", EXACT_SCAN_MAX_SCOPED_CHUNKS + 1],
  ])("chunks (%s): the count, the vector and the lexical query are all gated", async (_name, count) => {
    scopedCount = count as number;
    await build().chunks.findPotentialChunks({ question: "q", dataLimits: {} });
    const queries = neo4j.readScalars.mock.calls.slice(0, 3).map((call: any[]) => call[0].query);
    expect(queries).toHaveLength(3);
    for (const query of queries) expect(query).toContain(`WHERE ${conjunct("data")}`);
  });

  it("facts and key concepts are gated before anything is gathered from the content", async () => {
    const { facts, concepts } = build();
    await facts.findAtomicFactsByKeyConcepts({
      keyConcepts: ["a"],
      skipChunkIds: [],
      skipAtomicFactIds: [],
      dataLimits: {},
    });
    await concepts.findPotentialKeyConcepts({ question: "q", dataLimits: {} });
    expect(sent()).toHaveLength(2);
    for (const query of sent()) {
      const gate = query.indexOf(`WHERE ${conjunct("data")}`);
      expect(gate).toBeGreaterThan(-1);
      expect(gate).toBeLessThan(query.indexOf(":HAS_ATOMIC_FACT"));
    }
  });

  it.each([{}, { howToMode: true }])("a chunk read by id is gated, whoever chose the id (%o)", async (dataLimits) => {
    const { chunks } = build();
    await chunks.findChunkById({ chunkId: "x", dataLimits });
    await chunks.findChunksByIds({ chunkIds: ["x"], dataLimits });
    expect(sent()).toHaveLength(2);
    for (const query of sent())
      expect(query).toContain(`EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(data) WHERE ${conjunct("data")} }`);
  });

  it("the chunk pipeline still reads its own chunk", async () => {
    values.set("isAutomatedJob", true);
    await build().chunks.findChunkById({ chunkId: "x" });
    expect(sent()[0]).not.toContain("PrivateNote");
  });

  it("neighbours, unscoped: a relationship with no chunk stays; otherwise a readable chunk of this company is needed", async () => {
    await build().concepts.findNeighboursByKeyConcepts({ keyConcepts: ["a"], dataLimits: {} });
    const query = sent()[0].replace(/\s+/g, " ");
    expect(query).toContain(
      "AND ( NOT EXISTS { MATCH (keyConceptRelationship)-[:OCCURS_IN]->(:Chunk) } " +
        "OR EXISTS { MATCH (keyConceptRelationship)-[:OCCURS_IN]->(:Chunk)<-[:HAS_CHUNK]-(scopedData) " +
        "WHERE ( $isCompanyIndependent = true OR (scopedData)-[:BELONGS_TO]->(:Company {id: $companyId}) " +
        "OR NOT EXISTS { (scopedData)-[:BELONGS_TO]->(:Company) } ) " +
        `AND ${conjunct("scopedData")} } )`,
    );
  });

  it("neighbours, scoped: ONE chunk must be both in scope and readable, and the strict form stays", async () => {
    values.set(AGENT_SCOPE_CLS_KEY, { id: "root-1", type: "roots", label: "Root" });
    await build().concepts.findNeighboursByKeyConcepts({ keyConcepts: ["a"], dataLimits: {} });
    const query = sent()[0].replace(/\s+/g, " ");
    expect(query).toContain(
      "AND EXISTS { MATCH (keyConceptRelationship)-[:OCCURS_IN]->(:Chunk)<-[:HAS_CHUNK]-(scopedData) " +
        `WHERE ((scopedData:Root)) AND ${conjunct("scopedData")} }`,
    );
    expect(query).not.toContain("NOT EXISTS { MATCH (keyConceptRelationship)-[:OCCURS_IN]->(:Chunk) }");
  });
});

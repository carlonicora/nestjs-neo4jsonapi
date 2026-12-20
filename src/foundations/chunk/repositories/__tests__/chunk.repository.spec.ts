import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { ChunkRepository } from "../chunk.repository";
import { Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { AI_SOURCE_QUERY } from "../../../../common/repositories/ai-source-query.provider";
import { modelRegistry } from "../../../../common/registries/registry";
import { defineEntity } from "../../../../common/helpers/define-entity";
import { DataModelInterface } from "../../../../common/interfaces/datamodel.interface";
import { ModelService } from "../../../../core/llm/services/model.service";
import { EmbedderService } from "../../../../core/llm/services/embedder.service";
import { EntityFactory } from "../../../../core/neo4j/factories/entity.factory";
import { TokenResolverService } from "../../../../core/neo4j/services/token-resolver.service";
import { Chunk, ChunkDescriptor } from "../../entities/chunk.entity";
import { AiStatus, EntityAiStatus } from "../../../../common/enums/ai.status";
import { AgentScopeFilterService } from "../../../../common/repositories/agent-scope.filter";
import { CHUNK_VECTOR_OVERFETCH, EXACT_SCAN_MAX_SCOPED_CHUNKS } from "../retrieval.constants";

// Test IDs
const TEST_IDS = {
  companyId: "550e8400-e29b-41d4-a716-446655440000",
  userId: "660e8400-e29b-41d4-a716-446655440001",
  chunkId: "770e8400-e29b-41d4-a716-446655440002",
  nextChunkId: "880e8400-e29b-41d4-a716-446655440003",
  contentId: "990e8400-e29b-41d4-a716-446655440004",
};

// Mock embedding vector
const MOCK_EMBEDDING = [0.1, 0.2, 0.3, 0.4, 0.5];

// Mock factories
const createMockNeo4jService = () => ({
  writeOne: vi.fn(),
  readOne: vi.fn(),
  readMany: vi.fn(),
  read: vi.fn(),
  writeScalars: vi.fn(),
  readScalars: vi.fn(),
  executeInTransaction: vi.fn(),
  initQuery: vi.fn(),
});

const createMockModelService = () => ({
  getEmbedderDimensions: vi.fn().mockReturnValue(1536),
});

const createMockEmbedderService = () => ({
  vectoriseText: vi.fn().mockResolvedValue(MOCK_EMBEDDING),
  // One vector per input text, tagged with the text so slice ordering is assertable.
  vectoriseTextBatch: vi.fn(async (texts: string[]) => texts.map((text) => [`vector:${text}`])),
});

const createMockSecurityService = () => ({
  userHasAccess: vi.fn((params: { validator: () => string }) => params.validator()),
  isCurrentUserCompanyAdmin: vi.fn().mockReturnValue(true),
  // A recognisable stand-in for the record path rule `SecurityService.recordAccess` emits.
  recordAccess: vi.fn(
    (params: { label: string; alias: string; action: string; related?: boolean }) =>
      `/*rbac:${params.label}*/ RULE(${params.alias}, ${params.action}${params.related ? ", related" : ""})`,
  ),
});

const createMockClsService = () => ({
  has: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
});

// A scalar row of the `id` / `score` shape the cosine read returns.
const scoreRow = (id: string, score: number) => ({ id, score });

// `readScalars` hands `map` rows of plain values (driver Integers already numbers); this runs the
// repository's real mapper over the given rows.
const rowsFor =
  (rows: Record<string, unknown>[]) => async (params: { map: (row: Record<string, unknown>) => unknown }) =>
    rows.map((row) => params.map(row));

// Every content label the specs below chunk under, as a real descriptor. `ChunkRepository` reads
// the model from the model registry and the descriptor of its label from the descriptor registry,
// and scopes the content node through `buildDescriptorMatch`, so a label the app never registered
// is refused. "Content", "Article", "Glossary", "Document" and "Tutorial" are company-scoped (the
// default: an app's documents and knowledge-graph entities); "Guide" is global
// content like HowTo.
const contentDescriptor = (labelName: string, scope: "company" | "global") => {
  const nodeName = labelName.toLowerCase();
  return defineEntity<{ name: string; aiStatus: string }>()({
    type: `${nodeName}s`,
    endpoint: `${nodeName}s`,
    nodeName,
    labelName,
    ...(scope === "global" ? { isCompanyScoped: false, tenancy: "global" as const } : {}),
    // `aiStatus` marks a type the chunk pipeline processes: the by-id gate's owner candidates.
    fields: { name: { type: "string" as const }, aiStatus: { type: "string" as const } },
    relationships: {},
  });
};
const CONTENT_DESCRIPTORS = [
  ...["Content", "Article", "Glossary", "Document", "Tutorial"].map((label) => contentDescriptor(label, "company")),
  contentDescriptor("Guide", "global"),
];
const registerContentLabels = () => {
  for (const descriptor of CONTENT_DESCRIPTORS) modelRegistry.register(descriptor.model);
};

const createMockAgentScopeFilter = () => ({
  current: vi.fn(() => undefined as any),
  build: vi.fn(() => ({ cypher: "", params: {}, applied: false })),
  predicate: vi.fn(() => null as any),
});

describe("ChunkRepository", () => {
  let repository: ChunkRepository;
  let agentScopeFilter: ReturnType<typeof createMockAgentScopeFilter>;
  let neo4jService: ReturnType<typeof createMockNeo4jService>;
  let modelService: ReturnType<typeof createMockModelService>;
  let embedderService: ReturnType<typeof createMockEmbedderService>;
  let securityService: ReturnType<typeof createMockSecurityService>;
  let clsService: ReturnType<typeof createMockClsService>;
  let aiSourceQueryBuild: ReturnType<typeof vi.fn>;

  // What `initQuery()` seeds under the default CLS context below: the company is bound.
  const createMockQuery = () => ({
    query: "",
    queryParams: { companyId: TEST_IDS.companyId } as Record<string, unknown>,
  });
  // `initQuery()` with no company in CLS (a job that carried none).
  const noCompanyQuery = () => ({
    query: "",
    queryParams: { companyId: null } as Record<string, unknown>,
  });

  // Queues one `readScalars` answer per batch, in call order.
  const queueScalarRows = (...batches: Record<string, unknown>[][]) => {
    for (const rows of batches) neo4jService.readScalars.mockImplementationOnce(rowsFor(rows));
  };
  // The query text and parameters of the `index`-th `readScalars` call (negative counts from the end).
  const scalarCall = (index: number): [string, Record<string, unknown>] => {
    const call = neo4jService.readScalars.mock.calls.at(index);
    if (!call) throw new Error(`no readScalars call at ${index}`);
    return [String(call[0].query), call[0].queryParams];
  };

  const MOCK_CHUNK: Chunk = {
    id: TEST_IDS.chunkId,
    type: "chunks",
    content: "Test chunk content",
    createdAt: new Date("2025-01-01T00:00:00Z"),
    updatedAt: new Date("2025-01-01T00:00:00Z"),
  };

  beforeEach(async () => {
    registerContentLabels();
    agentScopeFilter = createMockAgentScopeFilter();
    neo4jService = createMockNeo4jService();
    modelService = createMockModelService();
    embedderService = createMockEmbedderService();
    securityService = createMockSecurityService();
    clsService = createMockClsService();

    // Default CLS context
    clsService.get.mockImplementation((key: string) => {
      if (key === "companyId") return TEST_IDS.companyId;
      if (key === "userId") return TEST_IDS.userId;
      return null;
    });

    // The AI_SOURCE_QUERY seam: a captured spy so tests can assert how it is invoked.
    aiSourceQueryBuild = vi.fn(() => ({
      cypher: "MATCH (data)-[:BELONGS_TO]->(company) WITH data",
      params: {},
    }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: AgentScopeFilterService, useValue: agentScopeFilter },
        ChunkRepository,
        { provide: Neo4jService, useValue: neo4jService },
        { provide: ModelService, useValue: modelService },
        { provide: EmbedderService, useValue: embedderService },
        { provide: SecurityService, useValue: securityService },
        { provide: ClsService, useValue: clsService },
        {
          provide: AI_SOURCE_QUERY,
          useValue: { build: aiSourceQueryBuild },
        },
      ],
    }).compile();

    repository = module.get<ChunkRepository>(ChunkRepository);

    // Sane defaults so tests that don't explicitly wire every read/write still
    // exercise the method under test without crashing on `undefined.records`.
    // Individual tests override these with mockReturnValue/mockResolvedValueOnce.
    neo4jService.initQuery.mockImplementation(() => createMockQuery());
    neo4jService.read.mockResolvedValue({ records: [] });
    neo4jService.readMany.mockResolvedValue([]);
    neo4jService.readScalars.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // buildChunkRepositoryUnderTest: the spec file already builds a fresh
  // repository + mocks per test via beforeEach; this just exposes them under
  // the names the plan's test snippets use.
  const buildChunkRepositoryUnderTest = () => ({
    repository,
    neo4j: neo4jService,
    embedder: embedderService,
  });

  describe("onModuleInit", () => {
    it("should create unique constraint on id field", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: "CREATE CONSTRAINT chunk_id IF NOT EXISTS FOR (chunk:Chunk) REQUIRE chunk.id IS UNIQUE",
      });
    });

    it("should create vector index with embedder dimensions", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(modelService.getEmbedderDimensions).toHaveBeenCalled();
      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: expect.stringContaining("CREATE VECTOR INDEX chunks IF NOT EXISTS"),
      });
      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: expect.stringContaining("1536"),
      });
    });

    it("should create both constraint and index", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      // constraint + vector index + fulltext index (chunk_content_search) = 3
      expect(neo4jService.writeOne).toHaveBeenCalledTimes(3);
    });

    it("should handle errors", async () => {
      const error = new Error("Index creation failed");
      neo4jService.writeOne.mockRejectedValue(error);

      await expect(repository.onModuleInit()).rejects.toThrow("Index creation failed");
    });
  });

  // Hybrid retrieval (Task 1, reshaped by Task A into scope-first retrieval):
  // a cheap COUNT decides exact-scan vs index-overfetch for the vector branch,
  // a lexical (fulltext) branch runs the same scope-first shape, fused with RRF.
  describe("findPotentialChunks (hybrid retrieval)", () => {
    const chunkC1: Chunk = { ...MOCK_CHUNK, id: "c1" };
    const chunkC2: Chunk = { ...MOCK_CHUNK, id: "c2" };
    const chunkC3: Chunk = { ...MOCK_CHUNK, id: "c3" };

    // Below EXACT_SCAN_MAX_SCOPED_CHUNKS -> exact-scan branch (the common case).
    const SCOPE_COUNT_SMALL = 3;
    // Above EXACT_SCAN_MAX_SCOPED_CHUNKS -> index-overfetch fallback branch.
    const SCOPE_COUNT_LARGE = EXACT_SCAN_MAX_SCOPED_CHUNKS + 1000;

    // Wire the three reads (scoped count, vector branch, lexical branch) plus the
    // final ordered hydration via readMany.
    const wireHybridReads = (scopedCount: number = SCOPE_COUNT_SMALL) => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      queueScalarRows([{ scopedCount }], [{ id: "c1" }, { id: "c2" }], [{ id: "c2" }, { id: "c3" }]);
      neo4jService.readMany.mockResolvedValue([chunkC1, chunkC2, chunkC3]);
    };

    it("derives the access-scoped chunk count from the AI_SOURCE_QUERY provider", async () => {
      wireHybridReads();

      await repository.findPotentialChunks({ question: "test question", dataLimits: {} });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({ text: "test question" });
      expect(aiSourceQueryBuild).toHaveBeenCalledWith(expect.objectContaining({ returnsData: true }));

      const [countReadQuery] = scalarCall(0);
      expect(countReadQuery).toContain("MATCH (data)-[:BELONGS_TO]->(company) WITH data");
      expect(countReadQuery).toContain("MATCH (chunk:Chunk)<-[:HAS_CHUNK]-(data)");
      expect(countReadQuery).toContain("count(DISTINCT chunk) AS scopedCount");
    });

    it("runs the exact-scan vector branch (cosine over the scoped set) when the scope is small", async () => {
      wireHybridReads(SCOPE_COUNT_SMALL);

      await repository.findPotentialChunks({ question: "test question", dataLimits: {} });

      const [vectorQuery, vectorParams] = scalarCall(1);
      expect(vectorQuery).toContain("vector.similarity.cosine(chunk.embedding, $queryEmbedding)");
      expect(vectorQuery).not.toContain("db.index.vector.queryNodes");
      expect(vectorParams.queryEmbedding).toEqual(MOCK_EMBEDDING);
    });

    it("falls back to the vector index with an overfetch when the scoped set is large", async () => {
      wireHybridReads(SCOPE_COUNT_LARGE);

      await repository.findPotentialChunks({ question: "test question", dataLimits: {} });

      const [vectorQuery, vectorParams] = scalarCall(1);
      expect(vectorQuery).toContain("db.index.vector.queryNodes('chunks'");
      expect(vectorParams.queryEmbedding).toEqual(MOCK_EMBEDDING);
      expect(vectorParams.overFetch).toBe(CHUNK_VECTOR_OVERFETCH);
    });

    it("runs the lexical branch with a Lucene-escaped fulltext term scoped to the id-set", async () => {
      wireHybridReads();

      await repository.findPotentialChunks({ question: "contract (terms)?", dataLimits: {} });

      const [lexicalQuery, lexicalParams] = scalarCall(2);
      expect(lexicalQuery).toContain("db.index.fulltext.queryNodes('chunk_content_search'");
      // Reserved characters are ESCAPED, not tokenised. `buildFulltextTerm`
      // AND-joins a wildcard per token, which is correct for a search box and
      // fatal for a natural-language question: every token becomes a required
      // clause, so a 28-word question matches nothing at all.
      expect(lexicalParams.term).toBe("contract \\(terms\\)\\?");
    });

    it("does NOT AND-join the question into per-token wildcards", async () => {
      wireHybridReads();

      // Regression guard. Measured against the eval corpus, the AND-joined form
      // of this question returned 0 fulltext hits where the escaped form
      // returned 1,786 — hybrid retrieval silently lost its lexical half.
      await repository.findPotentialChunks({
        question: "Quale termine di adempimento prevede il contratto di locazione",
        dataLimits: {},
      });

      const [, lexicalParams] = scalarCall(2);
      expect(String(lexicalParams.term)).not.toContain(" AND ");
      expect(String(lexicalParams.term)).not.toContain("*");
    });

    it("fuses the vector + lexical rankings (RRF) and returns chunks in fused order", async () => {
      wireHybridReads();

      const result = await repository.findPotentialChunks({ question: "test question", dataLimits: {} });

      // vector=[c1,c2], lexical=[c2,c3] => RRF rewards the shared c2 first, then c1, then c3.
      expect(result.map((chunk) => chunk.id)).toEqual(["c2", "c1", "c3"]);
      // count + vector + lexical, then the cosine-score read the hydration attaches
      // in JS: `readMany` maps rows through the descriptor's generated mapper, which
      // only reads the descriptor's own fields, so a projected `score` column never
      // reaches the entity and has to be fetched separately.
      expect(neo4jService.readScalars).toHaveBeenCalledTimes(4);
      expect(neo4jService.read).not.toHaveBeenCalled();
      expect(neo4jService.readMany).toHaveBeenCalledTimes(1);
    });

    // Both retrieval halves must reach the notebook on ONE scale: the answer node
    // orders entries best-score-first and fills a character budget, so a document-half
    // chunk with no score sorts last regardless of how good it is. Cosine (not the
    // rank-derived RRF score) is that scale.
    it("returns chunks carrying a cosine score against the question embedding", async () => {
      wireHybridReads();
      queueScalarRows([scoreRow("c1", 0.61), scoreRow("c2", 0.83), scoreRow("c3", 0.42)]);

      const result = await repository.findPotentialChunks({ question: "test question", dataLimits: {} });

      expect(result.map((chunk) => chunk.id)).toEqual(["c2", "c1", "c3"]);
      expect(result.map((chunk) => chunk.score)).toEqual([0.83, 0.61, 0.42]);

      const [scoreQuery, scoreParams] = scalarCall(3);
      expect(scoreQuery).toMatch(/vector\.similarity\.cosine/);
      expect(scoreParams.queryEmbedding).toEqual(MOCK_EMBEDDING);
    });

    // Task 3a-A was deliberately NOT implemented: measurement showed the spec's bar
    // admits every candidate on this corpus, and the owner's decision is that the
    // notebook's character budget — not a floor or a count cap — decides what reaches
    // the answer. A floor reintroduced here would silently drop candidates.
    it("applies no cosine floor to the exact-scan branch", async () => {
      wireHybridReads();

      await repository.findPotentialChunks({ question: "test question", dataLimits: {} });

      const [exactScanQuery] = scalarCall(1);
      expect(exactScanQuery).toContain("vector.similarity.cosine(chunk.embedding, $queryEmbedding)");
      expect(exactScanQuery).not.toContain("$relativeFloor");
      expect(exactScanQuery).not.toContain("$absoluteFloor");
    });

    it("returns an empty array when the scope yields no chunks (no vector/lexical reads)", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      queueScalarRows([{ scopedCount: 0 }]);

      const result = await repository.findPotentialChunks({ question: "nothing", dataLimits: {} });

      expect(result).toEqual([]);
      expect(neo4jService.readScalars).toHaveBeenCalledTimes(1);
      expect(neo4jService.readMany).not.toHaveBeenCalled();
    });

    it("does not embed the question when a queryEmbedding is supplied", async () => {
      wireHybridReads();

      await repository.findPotentialChunks({
        question: "test question",
        dataLimits: {},
        queryEmbedding: [0.9, 0.8, 0.7],
      });

      expect(embedderService.vectoriseText).not.toHaveBeenCalled();
      const [, vectorParams] = scalarCall(1);
      expect(vectorParams.queryEmbedding).toEqual([0.9, 0.8, 0.7]);
    });

    it("propagates embedding errors", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      embedderService.vectoriseText.mockRejectedValue(new Error("Embedding failed"));

      await expect(repository.findPotentialChunks({ question: "test", dataLimits: {} })).rejects.toThrow(
        "Embedding failed",
      );
    });
  });

  // Task A (Phase 2): the scope gate runs first (a COUNT), so no query ever
  // materialises the full in-scope chunk id-set into the Node heap / a query
  // parameter — that materialisation plus a single global vector-index top-1000
  // is the cross-tenant recall cliff this task removes.
  describe("findPotentialChunks — scope-first retrieval", () => {
    it("issues no query that materialises the full in-scope id set", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      await repository.findPotentialChunks({ question: "q", dataLimits: {} });

      const cyphers = neo4j.readScalars.mock.calls.map((call: any[]) => String(call[0].query));
      for (const cypher of cyphers) {
        expect(cypher).not.toMatch(/COLLECT\(DISTINCT\s+chunk\.id\)/i);
      }
    });

    it("does not embed the question when one is supplied", async () => {
      const { repository, embedder } = buildChunkRepositoryUnderTest();
      await repository.findPotentialChunks({
        question: "q",
        dataLimits: {},
        queryEmbedding: [0.1, 0.2, 0.3],
      });
      expect(embedder.vectoriseText).not.toHaveBeenCalled();
    });

    it("embeds the question when none is supplied", async () => {
      const { repository, embedder } = buildChunkRepositoryUnderTest();
      await repository.findPotentialChunks({ question: "q", dataLimits: {} });
      expect(embedder.vectoriseText).toHaveBeenCalledTimes(1);
    });
  });

  describe("findChunkNeighbors — bounded walk", () => {
    it("bounds the NEXT traversal to the requested window", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      await repository.findChunkNeighbors({ chunkIds: ["c1"], window: 1 });

      const [cypher] = scalarCall(-1);
      expect(cypher).not.toMatch(/\[:NEXT\*1\.\.\]/);
      expect(cypher).toMatch(/\[:NEXT\*1\.\.\d+\]/);
    });

    it("clamps an out-of-range window into [1, 5]", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      await repository.findChunkNeighbors({ chunkIds: ["c1"], window: 999 });

      const [cypher] = scalarCall(-1);
      expect(cypher).toContain("[:NEXT*1..5]");
    });

    it("no longer passes window as a query parameter", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      await repository.findChunkNeighbors({ chunkIds: ["c1"], window: 2 });

      const [, params] = scalarCall(-1);
      expect(params.window).toBeUndefined();
    });

    it("reads the neighbours through readScalars and keeps their order", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readScalars.mockImplementation(
        rowsFor([
          { chunkId: "c1", before: ["b2", "b1"], after: ["a1"] },
          { chunkId: "c2", before: [], after: null },
        ]),
      );

      await expect(repository.findChunkNeighbors({ chunkIds: ["c1", "c2"], window: 2 })).resolves.toEqual([
        { chunkId: "c1", before: ["b2", "b1"], after: ["a1"] },
        { chunkId: "c2", before: [], after: [] },
      ]);
      expect(neo4j.read).not.toHaveBeenCalled();
    });
  });

  describe("findChunksByIds", () => {
    it("hydrates every id in ONE query", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readScalars.mockClear();
      await repository.findChunksByIds({ chunkIds: ["c1", "c2", "c3"], dataLimits: {} });
      expect(neo4j.readMany).toHaveBeenCalledTimes(1);
    });

    it("returns an empty array without querying when given no ids", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readMany.mockClear();
      await expect(repository.findChunksByIds({ chunkIds: [] })).resolves.toEqual([]);
      expect(neo4j.readMany).not.toHaveBeenCalled();
    });

    it("mirrors findChunkById's scope gate exactly (same EXISTS shape)", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      agentScopeFilter.predicate.mockReturnValue({
        cypher: "(data:Child)",
        params: { agentScopeId: "root-1" },
      } as any);
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.findChunksByIds({ chunkIds: ["c1"], dataLimits: {} });

      expect(mockQuery.query).toContain("EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(data) WHERE (data:Child) }");
      expect((mockQuery.queryParams as any).agentScopeId).toBe("root-1");
    });

    it("does not gate on the scope root when the run is unscoped", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.findChunksByIds({ chunkIds: ["c1"] });

      expect(mockQuery.query).not.toContain("(chunk)<-[:HAS_CHUNK]-(data)");
    });

    // The loop this method replaced hydrated in queue order. That order reaches the
    // contextualiser's per-chunk fan-out and the notebook entries it writes, so a
    // store-ordered result silently changes what the answer node cites.
    it("returns chunks in the caller's id order, not the store's row order", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readMany.mockResolvedValue([
        { id: "c3", content: "three" },
        { id: "c1", content: "one" },
        { id: "c2", content: "two" },
      ]);

      const chunks = await repository.findChunksByIds({ chunkIds: ["c1", "c2", "c3"], dataLimits: {} });

      expect(chunks.map((chunk) => chunk.id)).toEqual(["c1", "c2", "c3"]);
    });

    // The graph half arrives from a fact join with no score of its own. Without one it
    // sorts last in the notebook budget regardless of quality — which is exactly why an
    // LLM had to judge these chunks before. Cosine against the question embedding puts
    // this half on the same scale as the document half.
    it("scores each chunk against the question embedding when one is supplied", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readScalars.mockClear();
      neo4j.readMany.mockResolvedValue([
        { id: "c1", content: "one" },
        { id: "c2", content: "two" },
      ]);
      neo4j.readScalars.mockImplementation(rowsFor([scoreRow("c1", 0.55), scoreRow("c2", 0.31)]));

      const chunks = await repository.findChunksByIds({
        chunkIds: ["c1", "c2"],
        dataLimits: {},
        queryEmbedding: MOCK_EMBEDDING,
      });

      const [scoreQuery, scoreParams] = scalarCall(-1);
      expect(scoreQuery).toMatch(/vector\.similarity\.cosine/);
      expect(scoreParams.queryEmbedding).toEqual(MOCK_EMBEDDING);
      expect(chunks.map((chunk) => chunk.score)).toEqual([0.55, 0.31]);
    });

    it("emits no scoring clause at all when no embedding is supplied", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readScalars.mockClear();
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4j.readMany.mockResolvedValue([{ id: "c1", content: "one" }]);

      const chunks = await repository.findChunksByIds({ chunkIds: ["c1"], dataLimits: {} });

      expect(mockQuery.query).not.toMatch(/vector\.similarity\.cosine/);
      for (const call of neo4j.readScalars.mock.calls)
        expect(String(call[0].query)).not.toMatch(/vector\.similarity\.cosine/);
      expect(chunks[0].score).toBeUndefined();
    });

    // Same regression guard as above, with scoring on: attaching a score must not be
    // allowed to re-order the result into store order.
    it("returns scored chunks in the caller's id order, not the store's row order", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readScalars.mockClear();
      neo4j.readMany.mockResolvedValue([
        { id: "c3", content: "three" },
        { id: "c1", content: "one" },
        { id: "c2", content: "two" },
      ]);
      neo4j.readScalars.mockImplementation(rowsFor([scoreRow("c2", 0.9), scoreRow("c3", 0.1), scoreRow("c1", 0.5)]));

      const chunks = await repository.findChunksByIds({
        chunkIds: ["c1", "c2", "c3"],
        dataLimits: {},
        queryEmbedding: MOCK_EMBEDDING,
      });

      expect(chunks.map((chunk) => chunk.id)).toEqual(["c1", "c2", "c3"]);
      expect(chunks.map((chunk) => chunk.score)).toEqual([0.5, 0.9, 0.1]);
    });

    it("drops ids the query did not return without disturbing the order of the rest", async () => {
      const { repository, neo4j } = buildChunkRepositoryUnderTest();
      neo4j.readMany.mockResolvedValue([
        { id: "c3", content: "three" },
        { id: "c1", content: "one" },
      ]);

      const chunks = await repository.findChunksByIds({ chunkIds: ["c1", "c2", "c3"], dataLimits: {} });

      expect(chunks.map((chunk) => chunk.id)).toEqual(["c1", "c3"]);
    });
  });

  describe("findSubsequentChunkId", () => {
    it("should find next chunk", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_CHUNK);

      const result = await repository.findSubsequentChunkId({ chunkId: TEST_IDS.chunkId });

      expect(mockQuery.queryParams.chunkId).toBe(TEST_IDS.chunkId);
      expect(mockQuery.query).toContain("(current:Chunk {id: $chunkId})-[:NEXT]->(chunk:Chunk)");
      expect(result).toEqual(MOCK_CHUNK);
    });

    it("should return null when no next chunk exists", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findSubsequentChunkId({ chunkId: TEST_IDS.chunkId });

      expect(result).toBeNull();
    });
  });

  describe("findPreviousChunkId", () => {
    it("should find previous chunk", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_CHUNK);

      const result = await repository.findPreviousChunkId({ chunkId: TEST_IDS.chunkId });

      expect(mockQuery.queryParams.chunkId).toBe(TEST_IDS.chunkId);
      expect(mockQuery.query).toContain("(current:Chunk {id: $chunkId})<-[:NEXT]-(chunk:Chunk)");
      expect(result).toEqual(MOCK_CHUNK);
    });

    it("should return null when no previous chunk exists", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findPreviousChunkId({ chunkId: TEST_IDS.chunkId });

      expect(result).toBeNull();
    });
  });

  describe("findChunkById", () => {
    it("should find chunk by ID", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_CHUNK);

      const result = await repository.findChunkById({ chunkId: TEST_IDS.chunkId });

      expect(mockQuery.queryParams.chunkId).toBe(TEST_IDS.chunkId);
      expect(mockQuery.query).toContain("(chunk:Chunk {id: $chunkId})");
      expect(result).toEqual(MOCK_CHUNK);
    });

    it("should return null when chunk not found", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findChunkById({ chunkId: "nonexistent" });

      expect(result).toBeNull();
    });
  });

  describe("findChunks", () => {
    it("should find chunks by node ID and type", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_CHUNK]);

      const result = await repository.findChunks({
        id: TEST_IDS.contentId,
        nodeType: "Content",
      });

      expect(mockQuery.queryParams.searchValue).toBe(TEST_IDS.contentId);
      expect(mockQuery.query).toContain("MATCH (content:Content {id: $searchValue})");
      expect(mockQuery.query).toContain("MATCH (content)-[:HAS_CHUNK]->(chunkNode:Chunk)");
      expect(mockQuery.query).toContain("ORDER BY chunkNode.position");
      expect(result).toEqual([MOCK_CHUNK]);
    });

    it("should return empty array when no chunks found", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findChunks({
        id: "nonexistent",
        nodeType: "Content",
      });

      expect(result).toEqual([]);
    });

    // Heap guard: a :Chunk node carries a full embedding vector and NO consumer of
    // findChunks reads it, so the projection must not return it.
    it("projects chunk properties WITHOUT the embedding (and drops the dead chunk_type binding)", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findChunks({ id: TEST_IDS.contentId, nodeType: "Content" });

      expect(mockQuery.query).not.toContain("embedding");
      expect(mockQuery.query).not.toContain("chunk_type");
      // Aliased back to the descriptor's nodeName so EntityFactory still finds the column.
      expect(mockQuery.query).toContain("} AS chunk");
      expect(mockQuery.query).toContain("labels: labels(chunkNode)");
      expect(mockQuery.query).toContain("properties: chunkNode {");
    });
  });

  // C2 mapper-compat proof: findChunks returns a hand-built `{ labels, properties }` map
  // rather than a Node. EntityFactory keys "is this a node?" off the `labels` field and
  // maps `properties`, so the projected shape must hydrate exactly like a real node did.
  describe("findChunks projection — descriptor mapper compatibility", () => {
    const makeRecord = (cols: Record<string, unknown>): any => ({
      keys: Object.keys(cols),
      has: (key: string) => key in cols,
      get: (key: string) => cols[key],
    });

    // Mirrors the RETURN of findChunks: labels + the descriptor's own properties, no embedding.
    const projectedChunkRow = {
      labels: ["Chunk"],
      properties: {
        id: TEST_IDS.chunkId,
        content: "Test chunk content",
        heading: "Articolo 3",
        position: 2,
        aiStatus: AiStatus.Completed,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        imagePath: null,
        dates: JSON.stringify([{ date: "2024-03-01", description: "udienza" }]),
        propagatedDates: null,
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-02T00:00:00Z",
      },
    };

    it("hydrates content/heading/position/dates and leaves embedding undefined", () => {
      const factory = new EntityFactory(new TokenResolverService());

      const [chunk] = factory.createGraphList({
        model: ChunkDescriptor.model,
        records: [makeRecord({ chunk: projectedChunkRow })],
      });

      expect(chunk.id).toBe(TEST_IDS.chunkId);
      expect(chunk.type).toBe("chunk");
      expect(chunk.content).toBe("Test chunk content");
      expect(chunk.heading).toBe("Articolo 3");
      expect(chunk.position).toBe(2);
      expect(chunk.dates).toEqual([{ date: "2024-03-01", description: "udienza" }]);
      expect(chunk.createdAt).toEqual(new Date("2025-01-01T00:00:00Z"));

      // The whole point of the projection.
      expect(chunk.embedding).toBeUndefined();
    });
  });

  describe("createChunk", () => {
    it("should create chunk with required fields", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        content: "Test chunk content",
        position: 0,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({
        text: "Test chunk content",
        attribution: { relationshipId: TEST_IDS.contentId, relationshipType: "Content" },
      });
      expect(mockQuery.queryParams).toMatchObject({
        id: TEST_IDS.chunkId,
        content: "Test chunk content",
        position: 0,
        vector: MOCK_EMBEDDING,
        aiStatus: AiStatus.Pending,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        searchValue: TEST_IDS.contentId,
      });
      expect(mockQuery.query).toContain("MATCH (nodeType:Content {id: $searchValue})");
      expect(mockQuery.query).toContain("CREATE (chunk:Chunk");
      expect(mockQuery.query).toContain("MERGE (nodeType)-[:HAS_CHUNK]->(chunk)");
      expect(mockQuery.query).not.toContain("OPTIONAL MATCH (nodeType)");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });

    it("should create chunk with optional imagePath", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        content: "Test chunk",
        position: 0,
        imagePath: "/path/to/image.png",
      });

      expect(mockQuery.queryParams.imagePath).toBe("/path/to/image.png");
      expect(mockQuery.query).toContain("imagePath: $imagePath");
    });

    it("should create chunk with previous chunk relationship", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        content: "Test chunk",
        position: 1,
        previousChunkId: TEST_IDS.nextChunkId,
      });

      expect(mockQuery.queryParams.previousChunkId).toBe(TEST_IDS.nextChunkId);
      // The previous chunk is matched through the content node already scoped above, never by a
      // bare id: a chunk of another content (or company) is never linked.
      const cypher = mockQuery.query.replace(/\s+/g, " ");
      expect(cypher).toContain(
        "WITH chunk, nodeType MATCH (nodeType)-[:HAS_CHUNK]->(previous:Chunk {id: $previousChunkId}) MERGE (previous)-[:NEXT]->(chunk)",
      );
      expect(cypher).not.toMatch(/MATCH \(previous:Chunk/);
    });

    // Cost attribution: the upload path must bill the embedding to the chunk's parent
    // node, so EmbedderService writes a TokenUsage record against it.
    it("attributes the embedding to the parent node (nodeId/nodeType)", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: "doc-1",
        nodeType: "Document",
        content: "Test chunk content",
        position: 0,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith(
        expect.objectContaining({
          attribution: { relationshipId: "doc-1", relationshipType: "Document" },
        }),
      );
    });

    it("should handle embedding errors", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      const error = new Error("Embedding service unavailable");
      embedderService.vectoriseText.mockRejectedValue(error);

      await expect(
        repository.createChunk({
          id: TEST_IDS.chunkId,
          nodeId: TEST_IDS.contentId,
          nodeType: "Content",
          content: "Test",
          position: 0,
        }),
      ).rejects.toThrow("Embedding service unavailable");
    });
  });

  describe("updateStatus", () => {
    it("should update chunk AI status", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateStatus({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.Completed,
      });

      expect(mockQuery.queryParams).toMatchObject({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.Completed,
      });
      expect(mockQuery.query).toContain("MATCH (chunk:Chunk {id: $id})");
      expect(mockQuery.query).toContain("SET chunk.aiStatus = $aiStatus");
      expect(mockQuery.query).toContain("chunk.updatedAt = datetime()");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });

    it("should handle different AI statuses", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const statuses = [AiStatus.Pending, AiStatus.InProgress, AiStatus.Completed, AiStatus.Failed];

      for (const status of statuses) {
        vi.clearAllMocks();
        neo4jService.initQuery.mockReturnValue(createMockQuery());
        neo4jService.writeOne.mockResolvedValue(undefined);

        await repository.updateStatus({ id: TEST_IDS.chunkId, aiStatus: status });

        expect(neo4jService.writeOne).toHaveBeenCalled();
      }
    });
  });

  describe("claimFinalisationRun", () => {
    it("takes the node's write lock before it checks the run and the chunks", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue([TEST_IDS.contentId]);

      const claimed = await repository.claimFinalisationRun({
        id: TEST_IDS.contentId,
        nodeType: "Article",
        runToken: "token-1",
      });

      expect(claimed).toBe(true);
      expect(mockQuery.queryParams).toEqual(
        expect.objectContaining({
          searchValue: TEST_IDS.contentId,
          runToken: "token-1",
          pendingStatus: [AiStatus.InProgress, AiStatus.Pending],
        }),
      );
      const cypher = mockQuery.query;
      expect(cypher).toContain("MATCH (content:Article {id: $searchValue})");
      expect(cypher).toContain("MATCH (content)-[:BELONGS_TO]-(company)");
      const lock = cypher.indexOf("SET content.finalisationRunLock = datetime()");
      const check = cypher.indexOf("WHERE content.finalisationRunToken IS NULL");
      const write = cypher.indexOf("SET content.finalisationRunToken = $runToken");
      expect(lock).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(check);
      expect(check).toBeLessThan(write);
      expect(cypher).toContain("WHERE chunk.aiStatus IN $pendingStatus");
    });

    it("returns false when no row matches (lost claim)", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.writeScalars.mockResolvedValue([]);

      await expect(
        repository.claimFinalisationRun({ id: TEST_IDS.contentId, nodeType: "Article", runToken: "token-1" }),
      ).resolves.toBe(false);
    });
  });

  describe("findStaleFinalisationRuns", () => {
    it("selects open, fully chunked content of the CLS company, by token age or last write", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readScalars.mockImplementation((async (params: {
        map: (row: Record<string, unknown>) => unknown;
      }) => [params.map({ id: "n-1", runToken: "t-1" }), params.map({ id: "n-2", runToken: null })]) as never);

      const rows = await repository.findStaleFinalisationRuns({
        nodeType: "Article",
        tokenStaleBefore: "2026-11-28T11:45:00.000Z",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(rows).toEqual([
        { id: "n-1", runToken: "t-1" },
        { id: "n-2", runToken: null },
      ]);
      expect(mockQuery.query).toContain("MATCH (content:Article)");
      expect(mockQuery.query).toContain("MATCH (content)-[:BELONGS_TO]-(company)");
      expect(mockQuery.query).toContain("content.aiStatus IN $openStatus");
      expect(mockQuery.query).toContain("finalisationRunEnqueuedAt < datetime($tokenStaleBefore)");
      expect(mockQuery.query).toContain("content.updatedAt < datetime($untokenedStaleBefore)");
      expect(mockQuery.queryParams).toEqual(
        expect.objectContaining({
          openStatus: [AiStatus.InProgress, AiStatus.Summarising, EntityAiStatus.Pending, EntityAiStatus.Summarising],
          pendingStatus: [AiStatus.InProgress, AiStatus.Pending],
        }),
      );
    });

    // A Document can store the entity vocabulary: `Pending` while chunking, `Summarising`
    // while summarising. A Document stuck in either must be swept like the lowercase states.
    it.each([EntityAiStatus.Pending, EntityAiStatus.Summarising, AiStatus.InProgress, AiStatus.Summarising])(
      "treats content stored as %s as open",
      async (status) => {
        const mockQuery = createMockQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findStaleFinalisationRuns({
          nodeType: "Document",
          tokenStaleBefore: "2026-11-28T11:45:00.000Z",
          untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
        });

        expect(mockQuery.queryParams.openStatus).toContain(status);
      },
    );

    it("does not treat finished or failed content as open, in either vocabulary", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.findStaleFinalisationRuns({
        nodeType: "Document",
        tokenStaleBefore: "2026-11-28T11:45:00.000Z",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      for (const status of [
        AiStatus.Completed,
        AiStatus.Failed,
        AiStatus.Pending,
        EntityAiStatus.Completed,
        EntityAiStatus.Failed,
        EntityAiStatus.PendingCredits,
      ]) {
        expect(mockQuery.queryParams.openStatus).not.toContain(status);
      }
    });

    // The sweep runs once per company: global content would be selected by every company's pass.
    it("selects nothing and runs no query for a global content type", async () => {
      const rows = await repository.findStaleFinalisationRuns({
        nodeType: "Guide",
        tokenStaleBefore: "2026-11-28T11:45:00.000Z",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(rows).toEqual([]);
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(neo4jService.readScalars).not.toHaveBeenCalled();
    });
  });

  describe("closeFinalisationRun", () => {
    it("locks, re-checks the run, then fails it and removes the run state", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue(["n-1"]);

      const closed = await repository.closeFinalisationRun({
        id: "n-1",
        nodeType: "Article",
        runToken: "t-1",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(closed).toBe(true);
      const cypher = mockQuery.query;
      const lock = cypher.indexOf("SET content.finalisationRunLock = datetime()");
      const check = cypher.indexOf("WHERE content.aiStatus IN $openStatus");
      const write = cypher.indexOf("SET content.aiStatus = CASE");
      expect(lock).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(check);
      expect(check).toBeLessThan(write);
      expect(cypher).toContain("content.finalisationRunToken = $runToken");
      expect(cypher).toContain("REMOVE content.finalisationRunToken");
      expect(mockQuery.queryParams).toEqual(
        expect.objectContaining({ searchValue: "n-1", runToken: "t-1", failed: AiStatus.Failed }),
      );
    });

    it("re-checks the same open statuses the sweep selected, both vocabularies included", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue(["n-1"]);

      await repository.closeFinalisationRun({
        id: "n-1",
        nodeType: "Document",
        runToken: null,
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(mockQuery.queryParams.openStatus).toEqual([
        AiStatus.InProgress,
        AiStatus.Summarising,
        EntityAiStatus.Pending,
        EntityAiStatus.Summarising,
      ]);
    });

    it("writes the failed status in the vocabulary of the open status the owner stored", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue(["n-1"]);

      await repository.closeFinalisationRun({
        id: "n-1",
        nodeType: "Document",
        runToken: "t-1",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(mockQuery.query).toContain(
        "SET content.aiStatus = CASE WHEN content.aiStatus IN $entityOpenStatus THEN $entityFailed ELSE $failed END",
      );
      // Entity vocabulary (e.g. a Document or a knowledge-graph entity): `Pending` / `Summarising` close as `Failed`.
      expect(mockQuery.queryParams.entityOpenStatus).toEqual([EntityAiStatus.Pending, EntityAiStatus.Summarising]);
      expect(mockQuery.queryParams.entityFailed).toBe("Failed");
      // Chunk vocabulary (content, HowTo, HandbookPage): `in_progress` / `summarising` close as `failed`.
      expect(mockQuery.queryParams.failed).toBe("failed");
      expect(mockQuery.queryParams.entityOpenStatus).not.toContain(AiStatus.InProgress);
      expect(mockQuery.queryParams.entityOpenStatus).not.toContain(AiStatus.Summarising);
    });

    it("never writes the bare lowercase value over an entity-vocabulary owner", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue(["n-1"]);

      await repository.closeFinalisationRun({
        id: "n-1",
        nodeType: "Document",
        runToken: "t-1",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(mockQuery.query).not.toMatch(/SET content\.aiStatus = \$failed\b/);
      expect(mockQuery.query).not.toMatch(/SET content\.aiStatus = \$entityFailed\b/);
    });

    it("returns false when the re-check matches nothing (run moved on)", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.writeScalars.mockResolvedValue([]);

      await expect(
        repository.closeFinalisationRun({
          id: "n-1",
          nodeType: "Article",
          runToken: null,
          untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
        }),
      ).resolves.toBe(false);
    });
  });

  describe("markOwnerPendingCredits", () => {
    it("marks the owner PendingCredits through its descriptor's match, with no company predicate of its own", async () => {
      const mockQuery = { query: "", queryParams: { companyId: TEST_IDS.companyId } as Record<string, unknown> };
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue([TEST_IDS.contentId]);

      const marked = await repository.markOwnerPendingCredits({ id: TEST_IDS.contentId, nodeType: "Document" });

      expect(marked).toBe(true);
      const cypher = mockQuery.query.replace(/\s+/g, " ");
      // The only BELONGS_TO is the one `buildDescriptorMatch` emits inside its `$companyId IS NULL OR EXISTS`.
      expect(cypher).toContain(
        "MATCH (content:Document {id: $searchValue}) WHERE ($companyId IS NULL OR EXISTS { MATCH (content)-[:BELONGS_TO]-(company) })",
      );
      expect(cypher.match(/BELONGS_TO/g)).toHaveLength(1);
      expect(cypher).not.toContain("-[:BELONGS_TO]->(company)");
      expect(cypher).toContain("/*rbac:exempt chunk pipeline content read, scoped by its descriptor*/ true");
      expect(cypher).toContain(
        "SET content.aiStatus = CASE WHEN content.aiStatus IN $chunkVocabularyStatus THEN $pendingCredits ELSE $entityPendingCredits END, content.creditsDeferredAt = datetime()",
      );
      expect(mockQuery.queryParams).toEqual(expect.objectContaining({ searchValue: TEST_IDS.contentId }));
    });

    // The owner keeps its own vocabulary, as `closeFinalisationRun`'s CASE does for `failed`.
    it("writes pending_credits over a chunk-vocabulary owner and PendingCredits over any other", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue([TEST_IDS.contentId]);

      await repository.markOwnerPendingCredits({ id: TEST_IDS.contentId, nodeType: "Article" });

      expect(mockQuery.queryParams.pendingCredits).toBe("pending_credits");
      expect(mockQuery.queryParams.entityPendingCredits).toBe("PendingCredits");
      // Content, HowTo, HandbookPage: every lowercase value is the chunk vocabulary.
      for (const status of [AiStatus.Pending, AiStatus.InProgress, AiStatus.Summarising, AiStatus.Completed]) {
        expect(mockQuery.queryParams.chunkVocabularyStatus).toContain(status);
      }
      // Entity-vocabulary types (e.g. a Document): the entity vocabulary falls to the ELSE branch.
      for (const status of [
        EntityAiStatus.Pending,
        EntityAiStatus.Summarising,
        EntityAiStatus.Completed,
        EntityAiStatus.Failed,
      ]) {
        expect(mockQuery.queryParams.chunkVocabularyStatus).not.toContain(status);
      }
      expect(mockQuery.query).not.toMatch(/SET content\.aiStatus = \$(pendingCredits|entityPendingCredits)\b/);
    });

    it("resolves the owner from its JSON:API type as well as its label", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockResolvedValue([TEST_IDS.contentId]);

      await repository.markOwnerPendingCredits({ id: TEST_IDS.contentId, nodeType: "documents" });

      expect(mockQuery.query).toContain("MATCH (content:Document {id: $searchValue})");
    });

    it("returns false when the scoping admits no owner (another company, or deleted)", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.writeScalars.mockResolvedValue([]);

      await expect(repository.markOwnerPendingCredits({ id: TEST_IDS.contentId, nodeType: "Document" })).resolves.toBe(
        false,
      );
    });

    it("writes nothing and returns false for an unregistered content type", async () => {
      await expect(
        repository.markOwnerPendingCredits({ id: TEST_IDS.contentId, nodeType: "NotARegisteredLabel" }),
      ).resolves.toBe(false);
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(neo4jService.writeScalars).not.toHaveBeenCalled();
    });
  });

  describe("releaseFinalisationRun", () => {
    it("removes only the named token, only before a worker started the run", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.releaseFinalisationRun({ id: TEST_IDS.contentId, nodeType: "Article", runToken: "token-1" });

      const cypher = mockQuery.query;
      expect(mockQuery.queryParams).toEqual(
        expect.objectContaining({ searchValue: TEST_IDS.contentId, runToken: "token-1" }),
      );
      expect(cypher.indexOf("SET content.finalisationRunLock = datetime()")).toBeLessThan(
        cypher.indexOf("WHERE content.finalisationRunToken = $runToken"),
      );
      expect(cypher).toContain("content.finalisationRunStartedAt IS NULL");
      expect(cypher).toContain("REMOVE content.finalisationRunToken");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("clearFinalisationRun", () => {
    it("removes the run token so the next claim can win", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.clearFinalisationRun({ id: TEST_IDS.contentId, nodeType: "Article" });

      expect(mockQuery.query).toContain("MATCH (content:Article {id: $searchValue})");
      expect(mockQuery.query).toContain("REMOVE content.finalisationRunToken");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("getChunksInProgress", () => {
    it("should get chunks with pending or in-progress status", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_CHUNK]);

      const result = await repository.getChunksInProgress({
        id: TEST_IDS.contentId,
        nodeType: "Content",
      });

      expect(mockQuery.queryParams.searchValue).toBe(TEST_IDS.contentId);
      expect(mockQuery.queryParams.aiStatus).toEqual([AiStatus.InProgress, AiStatus.Pending]);
      expect(mockQuery.query).toContain("(content:Content {id: $searchValue})");
      expect(mockQuery.query).toContain("WHERE chunk.aiStatus IN $aiStatus");
      expect(result).toEqual([MOCK_CHUNK]);
    });
  });

  // Pipeline guards only ever asked "is anything still pending?" — hydrating every
  // chunk (embeddings included) to answer that is what made the guard quadratic.
  describe("countChunksInProgress", () => {
    // `readScalars` hands `map` a row whose driver Integers are already numbers.
    const scalarRows = (rows: Record<string, unknown>[]) =>
      neo4jService.readScalars.mockImplementation(async (params: { map: (row: Record<string, unknown>) => unknown }) =>
        rows.map((row) => params.map(row)),
      );

    it("issues a count() query filtered to pending/in-progress chunks, through readScalars", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      scalarRows([{ count: 7 }]);

      const result = await repository.countChunksInProgress({
        id: TEST_IDS.contentId,
        nodeType: "Content",
      });

      expect(mockQuery.queryParams.searchValue).toBe(TEST_IDS.contentId);
      expect(mockQuery.queryParams.aiStatus).toEqual([AiStatus.InProgress, AiStatus.Pending]);

      const [{ query: cypher, queryParams }] = neo4jService.readScalars.mock.calls[0];
      expect(queryParams).toBe(mockQuery.queryParams);
      expect(cypher).toContain("MATCH (content:Content {id: $searchValue})");
      expect(cypher).toContain("[:HAS_CHUNK]->(chunk:Chunk)");
      expect(cypher).toContain("WHERE chunk.aiStatus IN $aiStatus");
      expect(cypher).toContain("count(chunk) AS count");
      // Never hydrates entities, and never reads raw records.
      expect(neo4jService.readMany).not.toHaveBeenCalled();
      expect(neo4jService.read).not.toHaveBeenCalled();

      expect(result).toBe(7);
    });

    it("returns 0 when the query yields no rows", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      scalarRows([]);

      const result = await repository.countChunksInProgress({
        id: TEST_IDS.contentId,
        nodeType: "Content",
      });

      expect(result).toBe(0);
    });
  });

  // Heap guard: a whole document's vectors held at once is what pushed the worker
  // past its heap, so the batch is embedded and written in fixed slices.
  describe("enrichContentAndEmbedBatch", () => {
    const makeItems = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        chunkId: `chunk-${index}`,
        enrichedContent: `content-${index}`,
      }));

    it("does nothing when there are no items", async () => {
      await repository.enrichContentAndEmbedBatch([]);

      expect(embedderService.vectoriseTextBatch).not.toHaveBeenCalled();
      expect(neo4jService.writeOne).not.toHaveBeenCalled();
    });

    it("embeds and writes in slices of 50, preserving input order", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      neo4jService.writeOne.mockResolvedValue(undefined);
      const items = makeItems(130);

      await repository.enrichContentAndEmbedBatch(items, {
        relationshipId: "doc-1",
        relationshipType: "Document",
      });

      // 50 / 50 / 30
      expect(embedderService.vectoriseTextBatch).toHaveBeenCalledTimes(3);
      expect(embedderService.vectoriseTextBatch.mock.calls.map((call: any[]) => call[0].length)).toEqual([50, 50, 30]);
      expect(neo4jService.writeOne).toHaveBeenCalledTimes(3);

      const writtenRows = neo4jService.writeOne.mock.calls.flatMap(
        (call: any[]) => call[0].queryParams.rows as { chunkId: string; vector: unknown; propagatedDates: unknown }[],
      );
      expect(writtenRows).toHaveLength(130);
      expect(writtenRows.map((row) => row.chunkId)).toEqual(items.map((item) => item.chunkId));
      // Each row keeps the vector produced for its own text (no cross-slice offset bug).
      expect(writtenRows[0].vector).toEqual(["vector:content-0"]);
      expect(writtenRows[49].vector).toEqual(["vector:content-49"]);
      expect(writtenRows[50].vector).toEqual(["vector:content-50"]);
      expect(writtenRows[129].vector).toEqual(["vector:content-129"]);
      expect(writtenRows[0].propagatedDates).toBeNull();
    });

    it("forwards the attribution on every slice (one usage record per slice)", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.enrichContentAndEmbedBatch(makeItems(130), {
        relationshipId: "doc-1",
        relationshipType: "Document",
      });

      for (const call of embedderService.vectoriseTextBatch.mock.calls as any[][]) {
        expect(call[1]).toEqual({ relationshipId: "doc-1", relationshipType: "Document" });
      }
    });

    it("writes propagated dates when present", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.enrichContentAndEmbedBatch([
        { chunkId: "chunk-a", enrichedContent: "content-a", propagatedDates: '[{"date":"2024-03-01"}]' },
      ]);

      const [query] = neo4jService.writeOne.mock.calls[0] as any[];
      expect(query.queryParams.rows).toEqual([
        {
          chunkId: "chunk-a",
          enrichedContent: "content-a",
          vector: ["vector:content-a"],
          propagatedDates: '[{"date":"2024-03-01"}]',
        },
      ]);
      expect(query.query).toContain("SET chunk.content = row.enrichedContent");
      expect(query.query).toContain("chunk.embedding = row.vector");
    });
  });

  describe("createNextRelationship", () => {
    it("should create NEXT relationship between chunks", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createNextRelationship({
        chunkId: TEST_IDS.chunkId,
        nextChunkId: TEST_IDS.nextChunkId,
      });

      expect(mockQuery.queryParams).toMatchObject({
        chunkId: TEST_IDS.chunkId,
        nextChunkId: TEST_IDS.nextChunkId,
      });
      expect(mockQuery.query).toContain("MERGE (chunk)-[:NEXT]->(next)");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("deleteChunks", () => {
    it("should delete chunks by IDs", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const chunkIds = [TEST_IDS.chunkId, TEST_IDS.nextChunkId];
      await repository.deleteChunks({ chunkIds });

      expect(mockQuery.queryParams.chunkIds).toEqual(chunkIds);
      expect(mockQuery.query).toContain("WHERE chunk.id IN $chunkIds");
      expect(mockQuery.query).toContain("DETACH DELETE chunk");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });

    it("should handle empty array", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteChunks({ chunkIds: [] });

      expect(mockQuery.queryParams.chunkIds).toEqual([]);
      expect(neo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("deleteDisconnectedChunks", () => {
    it("should delete orphan chunks", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteDisconnectedChunks();

      expect(mockQuery.query).toContain("MATCH (chunk:Chunk)");
      expect(mockQuery.query).toContain("WHERE NOT (chunk)<-[:HAS_CHUNK]-()");
      expect(mockQuery.query).toContain("DETACH DELETE chunk");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("deleteChunksByNodeType", () => {
    it("should delete chunks by node type and ID", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteChunksByNodeType({
        id: TEST_IDS.contentId,
        nodeType: "Content",
      });

      expect(mockQuery.queryParams.searchValue).toBe(TEST_IDS.contentId);
      expect(mockQuery.query).toContain("(nodeType:Content {id: $searchValue})");
      expect(mockQuery.query).toContain("[:HAS_CHUNK]->(chunk:Chunk)");
      expect(mockQuery.query).toContain("DETACH DELETE chunk");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("findChunkByContentIdAndType", () => {
    it("should find chunks by content ID and type", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_CHUNK]);

      const result = await repository.findChunkByContentIdAndType({
        id: TEST_IDS.contentId,
        type: "Content",
      });

      expect(mockQuery.queryParams).toEqual({ companyId: TEST_IDS.companyId, searchValue: TEST_IDS.contentId });
      expect(mockQuery.query).toContain("(node:Content {id: $searchValue})");
      expect(mockQuery.query).toContain("[:HAS_CHUNK]->(chunk:Chunk)");
      expect(neo4jService.readMany).toHaveBeenCalledWith(mockQuery);
      expect(result).toEqual([MOCK_CHUNK]);
    });

    it("should use fetchAll option", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findChunkByContentIdAndType({
        id: TEST_IDS.contentId,
        type: "Glossary",
      });

      expect(neo4jService.initQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          fetchAll: true,
        }),
      );
    });
  });

  describe("Edge Cases", () => {
    it("should preserve exact UUID values", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_CHUNK);

      const exactId = "123e4567-e89b-12d3-a456-426614174000";
      await repository.findChunkById({ chunkId: exactId });

      expect(mockQuery.queryParams.chunkId).toBe(exactId);
    });

    it("should handle very long content", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const longContent = "a".repeat(10000);
      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        content: longContent,
        position: 0,
      });

      expect(mockQuery.queryParams.content).toBe(longContent);
    });

    it("should handle special characters in content", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const specialContent = "Content with 'quotes' and \"double quotes\" & special <chars>";
      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        content: specialContent,
        position: 0,
      });

      expect(mockQuery.queryParams.content).toBe(specialContent);
    });
  });

  describe("Service Integration", () => {
    it("should use ClsService to get userId", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      // An empty scope short-circuits before the vector/lexical reads.
      queueScalarRows([{ scopedCount: 0 }]);

      await repository.findPotentialChunks({
        question: "test",
        dataLimits: {},
      });

      expect(clsService.get).toHaveBeenCalledWith("userId");
    });

    it("should use EmbedderService for vectorization", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Content",
        content: "Test content",
        position: 0,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({
        text: "Test content",
        attribution: { relationshipId: TEST_IDS.contentId, relationshipType: "Content" },
      });
    });
  });

  // Embedding cost attribution (Task 8). `relationshipType` MUST be the Neo4j
  // LABEL — a TokenUsage record's USED_FOR edge is matched on the label, so a
  // JSON:API type passed verbatim writes a record that is billed against nothing.
  describe("embedding cost attribution", () => {
    beforeEach(() => {
      modelRegistry.register({ nodeName: "tutorial", labelName: "Tutorial", type: "tutorials" } as never);
    });

    it("attributes a chunk embedding to the chunk's owning entity", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: "tutorial-1",
        nodeType: "Tutorial",
        content: "x",
        position: 0,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith(
        expect.objectContaining({
          attribution: expect.objectContaining({ relationshipId: "tutorial-1", relationshipType: "Tutorial" }),
        }),
      );
    });

    it("translates a JSON:API nodeType into its Neo4j label", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: "tutorial-1",
        nodeType: "tutorials",
        content: "x",
        position: 0,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith(
        expect.objectContaining({
          attribution: expect.objectContaining({ relationshipId: "tutorial-1", relationshipType: "Tutorial" }),
        }),
      );
    });

    it("forwards the caller's attribution on a query-time embedding", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      neo4jService.readScalars.mockResolvedValue([]);

      await repository.findPotentialChunks({
        question: "test question",
        dataLimits: {},
        attribution: { relationshipId: "project-1", relationshipType: "Project" },
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({
        text: "test question",
        attribution: { relationshipId: "project-1", relationshipType: "Project" },
      });
    });

    it("records NOTHING for an empty batch — zero tokens must write no row", async () => {
      await repository.enrichContentAndEmbedBatch([], { relationshipId: "tutorial-1", relationshipType: "Tutorial" });

      expect(embedderService.vectoriseTextBatch).not.toHaveBeenCalled();
      expect(neo4jService.writeOne).not.toHaveBeenCalled();
    });

    it("records ONE attributed batch for the parent entity's chunks", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.enrichContentAndEmbedBatch(
        [
          { chunkId: "c1", enrichedContent: "a" },
          { chunkId: "c2", enrichedContent: "b" },
        ],
        { relationshipId: "tutorial-1", relationshipType: "Tutorial" },
      );

      expect(embedderService.vectoriseTextBatch).toHaveBeenCalledTimes(1);
      expect(embedderService.vectoriseTextBatch).toHaveBeenCalledWith(["a", "b"], {
        relationshipId: "tutorial-1",
        relationshipType: "Tutorial",
      });
    });
  });

  // Both the vector and the lexical branch of hybrid retrieval are filtered to
  // the id-set built by the scope query, so confining that query confines the
  // whole search.
  // A content node is matched by a caller-given label and id. The label is read from the registry
  // (the only part of these queries that cannot be a parameter) and the node is scoped by its own
  // descriptor through `buildDescriptorMatch`: the repository writes no company predicate.
  describe("content node descriptor scoping and label validation", () => {
    const EXEMPT = "/*rbac:exempt chunk pipeline content read, scoped by its descriptor*/ true";
    const flat = (cypher: string) => cypher.replace(/\s+/g, " ");
    // What `buildDescriptorMatch` emits for a company-scoped descriptor, and for a global one.
    const companyMatch = (alias: string, label: string, carried: string, search = " {id: $searchValue}") =>
      `MATCH (${alias}:${label}${search}) WHERE ($companyId IS NULL OR EXISTS { MATCH (${alias})-[:BELONGS_TO]-(company) }) AND ${EXEMPT} WITH ${carried}`;
    const globalMatch = (alias: string, label: string, search = " {id: $searchValue}") =>
      `MATCH (${alias}:${label}${search}) WHERE ${EXEMPT} WITH ${alias}`;

    const companyQuery = () => ({
      query: "",
      queryParams: { companyId: TEST_IDS.companyId } as Record<string, unknown>,
    });

    // Every method that matches a content node: its alias, and whether it matches one node by id.
    const contentMethods = (nodeType: string) =>
      [
        ["findParentName", "n", () => repository.findParentName({ id: TEST_IDS.contentId, nodeType })],
        ["findChunks", "content", () => repository.findChunks({ id: TEST_IDS.contentId, nodeType })],
        [
          "createChunk",
          "nodeType",
          () =>
            repository.createChunk({
              id: TEST_IDS.chunkId,
              nodeId: TEST_IDS.contentId,
              nodeType,
              content: "x",
              position: 0,
            }),
        ],
        ["markChunksCompleted", "nodeType", () => repository.markChunksCompleted({ id: TEST_IDS.contentId, nodeType })],
        [
          "countChunksInProgress",
          "content",
          () => repository.countChunksInProgress({ id: TEST_IDS.contentId, nodeType }),
        ],
        [
          "claimContentFinalisation",
          "nodeType",
          () => repository.claimContentFinalisation({ id: TEST_IDS.contentId, nodeType }),
        ],
        [
          "clearFinalisationClaim",
          "nodeType",
          () => repository.clearFinalisationClaim({ id: TEST_IDS.contentId, nodeType }),
        ],
        [
          "claimFinalisationRun",
          "content",
          () => repository.claimFinalisationRun({ id: TEST_IDS.contentId, nodeType, runToken: "t-1" }),
        ],
        [
          "releaseFinalisationRun",
          "content",
          () => repository.releaseFinalisationRun({ id: TEST_IDS.contentId, nodeType, runToken: "t-1" }),
        ],
        [
          "clearFinalisationRun",
          "content",
          () => repository.clearFinalisationRun({ id: TEST_IDS.contentId, nodeType }),
        ],
        [
          "closeFinalisationRun",
          "content",
          () =>
            repository.closeFinalisationRun({
              id: TEST_IDS.contentId,
              nodeType,
              runToken: "t-1",
              untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
            }),
        ],
        [
          "markOwnerPendingCredits",
          "content",
          () => repository.markOwnerPendingCredits({ id: TEST_IDS.contentId, nodeType }),
        ],
        ["getChunksInProgress", "content", () => repository.getChunksInProgress({ id: TEST_IDS.contentId, nodeType })],
        [
          "deleteChunksByNodeType",
          "nodeType",
          () => repository.deleteChunksByNodeType({ id: TEST_IDS.contentId, nodeType }),
        ],
        [
          "findChunkByContentIdAndType",
          "node",
          () => repository.findChunkByContentIdAndType({ id: TEST_IDS.contentId, type: nodeType }),
        ],
      ] as const;

    beforeEach(() => {
      neo4jService.writeScalars.mockResolvedValue([]);
    });

    describe.each(contentMethods("Document"))("%s", (_name, alias, run) => {
      it("matches company content inside the CLS company, through the descriptor", async () => {
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await run();

        expect(flat(mockQuery.query)).toContain(companyMatch(alias, "Document", `${alias}, company`));
        expect(mockQuery.queryParams).toEqual(
          expect.objectContaining({ companyId: TEST_IDS.companyId, searchValue: TEST_IDS.contentId }),
        );
      });

      it("carries the current user the seed bound", async () => {
        const mockQuery = companyQuery();
        mockQuery.queryParams.currentUserId = TEST_IDS.userId;
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await run();

        expect(flat(mockQuery.query)).toContain(companyMatch(alias, "Document", `${alias}, company, currentUser`));
      });

      // With no company bound, the descriptor's `$companyId IS NULL` branch would admit the
      // node of every company: a pipeline match of company content refuses to build.
      it("refuses company content when no company is in context, before it queries", async () => {
        const mockQuery = noCompanyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await expect(run()).rejects.toThrow("ChunkRepository: documents needs a company in context");

        expect(mockQuery.query).not.toContain("MATCH");
        expect(neo4jService.read).not.toHaveBeenCalled();
        expect(neo4jService.readMany).not.toHaveBeenCalled();
        expect(neo4jService.readScalars).not.toHaveBeenCalled();
        expect(neo4jService.writeOne).not.toHaveBeenCalled();
        expect(neo4jService.writeScalars).not.toHaveBeenCalled();
      });

      it("matches global content when no company is in context", async () => {
        const mockQuery = noCompanyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        const [, , runGlobal] = contentMethods("Guide").find(([name]) => name === _name) ?? [];
        if (!runGlobal) throw new Error(`no global run for ${_name}`);
        await runGlobal();

        expect(flat(mockQuery.query)).toContain(globalMatch(alias, "Guide"));
      });

      it("matches global content with an admin company in context, with no company predicate", async () => {
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        const [, , runGlobal] = contentMethods("Guide").find(([name]) => name === _name) ?? [];
        if (!runGlobal) throw new Error(`no global run for ${_name}`);
        await runGlobal();

        expect(flat(mockQuery.query)).toContain(globalMatch(alias, "Guide"));
        expect(mockQuery.query).not.toContain("BELONGS_TO");
        expect(mockQuery.query).not.toContain("(company)");
      });

      it("refuses company content on a database that binds no request context", async () => {
        neo4jService.initQuery.mockReturnValue(companyQuery());
        Object.defineProperty(neo4jService, "bindsRequestContext", { value: false, configurable: true });
        try {
          await expect(run()).rejects.toThrow("documents needs the request's company");
        } finally {
          Object.defineProperty(neo4jService, "bindsRequestContext", { value: undefined, configurable: true });
        }
      });
    });

    it("findStaleFinalisationRuns sweeps company content of the CLS company only", async () => {
      const mockQuery = companyQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.findStaleFinalisationRuns({
        nodeType: "Document",
        tokenStaleBefore: "2026-11-28T11:45:00.000Z",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });

      expect(flat(mockQuery.query)).toContain(
        `${companyMatch("content", "Document", "content, company", "")} WHERE content.aiStatus IN $openStatus`,
      );
    });

    it("findStaleFinalisationRuns skips global content: each company's sweep selects only company content", async () => {
      neo4jService.initQuery.mockReturnValue(companyQuery());

      await expect(
        repository.findStaleFinalisationRuns({
          nodeType: "Guide",
          tokenStaleBefore: "2026-11-28T11:45:00.000Z",
          untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
        }),
      ).resolves.toEqual([]);
      expect(neo4jService.readScalars).not.toHaveBeenCalled();
    });

    it("matches global content on a database that binds no request context", async () => {
      const mockQuery = companyQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      Object.defineProperty(neo4jService, "bindsRequestContext", { value: false, configurable: true });
      try {
        await repository.getChunksInProgress({ id: TEST_IDS.contentId, nodeType: "Guide" });
      } finally {
        Object.defineProperty(neo4jService, "bindsRequestContext", { value: undefined, configurable: true });
      }

      expect(flat(mockQuery.query)).toContain(globalMatch("content", "Guide"));
    });

    it("claimContentFinalisation scopes the node before it takes the write lock", async () => {
      const mockQuery = companyQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.claimContentFinalisation({ id: TEST_IDS.contentId, nodeType: "Document" });

      const [{ query: cypher }] = neo4jService.writeScalars.mock.calls[0];
      const scoped = flat(cypher).indexOf(companyMatch("nodeType", "Document", "nodeType, company"));
      expect(scoped).toBeGreaterThan(-1);
      expect(scoped).toBeLessThan(flat(cypher).indexOf("SET nodeType.finalisationClaimedAt"));
    });

    it("createChunk no longer matches the content's company itself", async () => {
      const mockQuery = companyQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.createChunk({
        id: TEST_IDS.chunkId,
        nodeId: TEST_IDS.contentId,
        nodeType: "Document",
        content: "x",
        position: 0,
      });

      expect(mockQuery.query).not.toContain("OPTIONAL MATCH");
    });

    it("findChunkByContentIdAndType binds no nodeType parameter", async () => {
      const mockQuery = companyQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.findChunkByContentIdAndType({ id: TEST_IDS.contentId, type: "Document" });

      expect(mockQuery.queryParams).toEqual({ companyId: TEST_IDS.companyId, searchValue: TEST_IDS.contentId });
    });

    it("puts the registered label in the query, not the caller's string", async () => {
      const mockQuery = companyQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);

      await repository.getChunksInProgress({ id: TEST_IDS.contentId, nodeType: "documents" });

      expect(mockQuery.query).toContain("(content:Document {id: $searchValue})");
      expect(mockQuery.query).not.toContain("documents");
    });

    it("refuses an injected label before it queries", async () => {
      await expect(
        repository.getChunksInProgress({ id: TEST_IDS.contentId, nodeType: "Document) DETACH DELETE (x" }),
      ).rejects.toThrow('"Document) DETACH DELETE (x" is not a registered content type');

      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(neo4jService.readMany).not.toHaveBeenCalled();
    });

    it("refuses a registered model whose label has no descriptor to scope it by", async () => {
      modelRegistry.register({
        type: "bares",
        endpoint: "bares",
        nodeName: "bare",
        labelName: "Bare",
        entity: {},
        mapper: () => ({}),
      });

      await expect(repository.getChunksInProgress({ id: TEST_IDS.contentId, nodeType: "Bare" })).rejects.toThrow(
        '"Bare" has no entity descriptor to scope it by',
      );
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
    });

    it.each([
      ["findParentName", () => repository.findParentName({ id: "x", nodeType: "Unknown" })],
      ["findChunks", () => repository.findChunks({ id: "x", nodeType: "Unknown" })],
      [
        "createChunk",
        () => repository.createChunk({ id: "c", nodeId: "x", nodeType: "Unknown", content: "x", position: 0 }),
      ],
      ["markChunksCompleted", () => repository.markChunksCompleted({ id: "x", nodeType: "Unknown" })],
      ["countChunksInProgress", () => repository.countChunksInProgress({ id: "x", nodeType: "Unknown" })],
      ["claimContentFinalisation", () => repository.claimContentFinalisation({ id: "x", nodeType: "Unknown" })],
      ["clearFinalisationClaim", () => repository.clearFinalisationClaim({ id: "x", nodeType: "Unknown" })],
      ["claimFinalisationRun", () => repository.claimFinalisationRun({ id: "x", nodeType: "Unknown", runToken: "t" })],
      [
        "releaseFinalisationRun",
        () => repository.releaseFinalisationRun({ id: "x", nodeType: "Unknown", runToken: "t" }),
      ],
      ["clearFinalisationRun", () => repository.clearFinalisationRun({ id: "x", nodeType: "Unknown" })],
      [
        "findStaleFinalisationRuns",
        () =>
          repository.findStaleFinalisationRuns({
            nodeType: "Unknown",
            tokenStaleBefore: "2026-11-28T11:45:00.000Z",
            untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
          }),
      ],
      [
        "closeFinalisationRun",
        () =>
          repository.closeFinalisationRun({
            id: "x",
            nodeType: "Unknown",
            runToken: null,
            untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
          }),
      ],
      ["deleteChunksByNodeType", () => repository.deleteChunksByNodeType({ id: "x", nodeType: "Unknown" })],
      ["findChunkByContentIdAndType", () => repository.findChunkByContentIdAndType({ id: "x", type: "Unknown" })],
    ])("%s refuses an unregistered label", async (_name, run) => {
      await expect(run()).rejects.toThrow('"Unknown" is not a registered content type');
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(embedderService.vectoriseText).not.toHaveBeenCalled();
    });
  });
  describe("scalar reads and writes", () => {
    // `readScalars` / `writeScalars` hand `map` a row of plain values; these run the real mapper.
    const mapRows =
      (rows: Record<string, unknown>[]) => async (params: { map: (row: Record<string, unknown>) => unknown }) =>
        rows.map((row) => params.map(row));

    it("findParentName reads the name through readScalars", async () => {
      neo4jService.readScalars.mockImplementation(mapRows([{ name: "Quarterly report" }]));

      await expect(repository.findParentName({ id: TEST_IDS.contentId, nodeType: "Document" })).resolves.toBe(
        "Quarterly report",
      );
      expect(neo4jService.read).not.toHaveBeenCalled();
      expect(neo4jService.readScalars.mock.calls[0][0].query).toContain(
        "RETURN coalesce(n.name, n.title, n.subject, n.number) AS name",
      );
    });

    it.each([
      ["a blank name", [{ name: "   " }]],
      ["a null name", [{ name: null }]],
      ["no row", []],
    ])("findParentName returns undefined for %s", async (_case, rows) => {
      neo4jService.readScalars.mockImplementation(mapRows(rows));

      await expect(repository.findParentName({ id: TEST_IDS.contentId, nodeType: "Document" })).resolves.toBe(
        undefined,
      );
    });

    it("findParentName gives a numeric name back as text", async () => {
      neo4jService.readScalars.mockImplementation(mapRows([{ name: 1042 }]));

      await expect(repository.findParentName({ id: TEST_IDS.contentId, nodeType: "Document" })).resolves.toBe("1042");
    });

    it("claimContentFinalisation claims through writeScalars and reports a won claim", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeScalars.mockImplementation(mapRows([{ id: TEST_IDS.contentId }]));

      await expect(repository.claimContentFinalisation({ id: TEST_IDS.contentId, nodeType: "Document" })).resolves.toBe(
        true,
      );
      expect(neo4jService.executeInTransaction).not.toHaveBeenCalled();
      const [{ query: cypher, queryParams }] = neo4jService.writeScalars.mock.calls[0];
      expect(queryParams).toBe(mockQuery.queryParams);
      // The no-op SET takes the write lock before the claim is checked.
      expect(cypher.indexOf("SET nodeType.finalisationClaimedAt = nodeType.finalisationClaimedAt")).toBeLessThan(
        cypher.indexOf("WHERE nodeType.finalisationClaimedAt IS NULL"),
      );
      expect(cypher).toContain("RETURN nodeType.id AS id");
    });

    it("claimContentFinalisation reports a lost claim when no row comes back", async () => {
      neo4jService.writeScalars.mockImplementation(mapRows([]));

      await expect(repository.claimContentFinalisation({ id: TEST_IDS.contentId, nodeType: "Document" })).resolves.toBe(
        false,
      );
    });

    it.each([
      ["claimContentFinalisation", () => repository.claimContentFinalisation({ id: "n-1", nodeType: "Document" })],
      [
        "claimFinalisationRun",
        () => repository.claimFinalisationRun({ id: "n-1", nodeType: "Document", runToken: "t-1" }),
      ],
      [
        "closeFinalisationRun",
        () =>
          repository.closeFinalisationRun({
            id: "n-1",
            nodeType: "Document",
            runToken: "t-1",
            untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
          }),
      ],
      ["markOwnerPendingCredits", () => repository.markOwnerPendingCredits({ id: "n-1", nodeType: "Document" })],
    ])("%s maps the returned id to text", async (_name, run) => {
      let mapped: unknown[] = [];
      neo4jService.writeScalars.mockImplementation(
        async (params: { map: (row: Record<string, unknown>) => unknown }) => {
          mapped = [params.map({ id: 42 })];
          return mapped;
        },
      );

      await expect(run()).resolves.toBe(true);
      expect(mapped).toEqual(["42"]);
    });
  });

  describe("finalisation sweep without a company in CLS", () => {
    beforeEach(() => {
      clsService.get.mockImplementation((key: string) => (key === "userId" ? TEST_IDS.userId : null));
    });

    it("findStaleFinalisationRuns selects nothing and runs no query", async () => {
      await expect(
        repository.findStaleFinalisationRuns({
          nodeType: "Document",
          tokenStaleBefore: "2026-11-28T11:45:00.000Z",
          untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
        }),
      ).resolves.toEqual([]);
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(neo4jService.readScalars).not.toHaveBeenCalled();
    });

    it("closeFinalisationRun closes nothing and runs no query", async () => {
      await expect(
        repository.closeFinalisationRun({
          id: "n-1",
          nodeType: "Document",
          runToken: "t-1",
          untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
        }),
      ).resolves.toBe(false);
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(neo4jService.writeScalars).not.toHaveBeenCalled();
    });

    it("still refuses an unregistered label", async () => {
      await expect(
        repository.closeFinalisationRun({
          id: "n-1",
          nodeType: "Unknown",
          runToken: null,
          untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
        }),
      ).rejects.toThrow('"Unknown" is not a registered content type');
    });
  });

  describe("owner candidates", () => {
    // A described, registered type with no `aiStatus` (e.g. a DiscussionReply): never chunked.
    const ReplyDescriptor = defineEntity<{ name: string }>()({
      type: "replies",
      endpoint: "replies",
      nodeName: "reply",
      labelName: "Reply",
      fields: { name: { type: "string" as const } },
      relationships: {},
    });

    beforeEach(() => {
      modelRegistry.register(ReplyDescriptor.model);
    });

    it.each(["Document", "documents", "Guide"])("admits %s, whose descriptor declares aiStatus", (nodeType) => {
      expect(repository.isOwnerCandidate(nodeType)).toBe(true);
    });

    it.each(["Reply", "replies", "Unknown"])("does not admit %s", (nodeType) => {
      expect(repository.isOwnerCandidate(nodeType)).toBe(false);
    });

    it("createChunk refuses a type that cannot own chunks, before it embeds or writes", async () => {
      await expect(
        repository.createChunk({
          id: TEST_IDS.chunkId,
          nodeId: TEST_IDS.contentId,
          nodeType: "Reply",
          content: "x",
          position: 0,
        }),
      ).rejects.toThrow('"Reply" cannot own chunks: its descriptor declares no aiStatus field');
      expect(embedderService.vectoriseText).not.toHaveBeenCalled();
      expect(neo4jService.initQuery).not.toHaveBeenCalled();
      expect(neo4jService.writeOne).not.toHaveBeenCalled();
    });
  });

  describe("scope isolation", () => {
    it("confines the hybrid id-set to the run's scope root", async () => {
      neo4jService.initQuery.mockImplementation(() => createMockQuery());
      queueScalarRows([{ scopedCount: 1 }], [], []);
      neo4jService.readMany.mockResolvedValue([]);
      agentScopeFilter.build.mockReturnValue({
        cypher: "WHERE (data:Child)",
        params: { agentScopeId: "root-1" },
        applied: true,
      } as any);

      await repository.findPotentialChunks({ question: "q", dataLimits: {} });

      expect(agentScopeFilter.build).toHaveBeenCalledWith({ alias: "data", dataLimits: {} });
      const [scopeQuery, scopeParams] = scalarCall(0);
      expect(scopeQuery).toContain("WHERE (data:Child)");
      expect(scopeParams.agentScopeId).toBe("root-1");
    });

    // The ids reaching findChunkById come from an LLM choosing among the chunks
    // it was shown — a soft constraint, so the root is re-checked here.
    it("re-checks the scope root on a chunk fetched by id", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_CHUNK);
      agentScopeFilter.predicate.mockReturnValue({
        cypher: "(data:Child)",
        params: { agentScopeId: "root-1" },
      } as any);

      await repository.findChunkById({ chunkId: "c1", dataLimits: {} });

      expect(mockQuery.query).toContain("EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(data) WHERE (data:Child) }");
      expect((mockQuery.queryParams as any).agentScopeId).toBe("root-1");
    });

    describe("company gate on the by-id reads", () => {
      const flat = (cypher: string) => cypher.replace(/\s+/g, " ");
      const companyQuery = () => ({
        query: "",
        queryParams: { companyId: TEST_IDS.companyId } as Record<string, unknown>,
      });
      const descriptorOf = (label: string) => {
        const descriptor = CONTENT_DESCRIPTORS.find((candidate) => candidate.model.labelName === label);
        if (!descriptor) throw new Error(`no test descriptor for ${label}`);
        return descriptor;
      };
      // A model registered with no descriptor: nothing says how to scope it.
      const undescribedModel = { ...descriptorOf("Document").model, type: "unregistereds", labelName: "Unregistered" };
      // The registry the gate builds its candidates from: Document (company content), Guide (global
      // content), Chunk itself and a model with no descriptor.
      const useRegistry = (models: DataModelInterface<any>[]) =>
        vi.spyOn(modelRegistry, "getAllModels").mockReturnValue(models);
      const defaultRegistry = () =>
        useRegistry([
          descriptorOf("Guide").model,
          ChunkDescriptor.model,
          descriptorOf("Document").model,
          undescribedModel,
        ]);

      const RULE = (label: string) => `/*rbac:${label}*/ RULE(chunkOwner, read, related)`;
      const documentScope = (carried: string) =>
        `(NOT chunkOwner:Document OR EXISTS { MATCH (chunkOwner:Document) WHERE ($companyId IS NULL OR EXISTS { MATCH (chunkOwner)-[:BELONGS_TO]-(company) }) AND ${RULE("Document")} WITH ${carried} RETURN chunkOwner })`;
      const guideScope = `(NOT chunkOwner:Guide OR EXISTS { MATCH (chunkOwner:Guide) WHERE ${RULE("Guide")} WITH chunkOwner RETURN chunkOwner })`;
      const ownerGate = (carried: string) =>
        `EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(chunkOwner) WHERE (chunkOwner:Document OR chunkOwner:Guide) AND ${documentScope(carried)} AND ${guideScope} }`;

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it("reads nothing from the database to find the owners' labels", async () => {
        defaultRegistry();
        neo4jService.initQuery.mockReturnValue(companyQuery());

        await repository.findChunksByIds({ chunkIds: ["c1", "c2"] });
        await repository.findChunkById({ chunkId: "c1" });

        expect(neo4jService.readScalars).not.toHaveBeenCalled();
        expect(neo4jService.read).not.toHaveBeenCalled();
      });

      it("findChunkById scopes the owner through every described label of the registry", async () => {
        defaultRegistry();
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(flat(mockQuery.query)).toContain(`WHERE ${ownerGate("chunkOwner, company")}`);
      });

      it("findChunksByIds scopes the owners the same way", async () => {
        defaultRegistry();
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunksByIds({ chunkIds: ["c1", "c2"] });

        expect(flat(mockQuery.query)).toContain(`WHERE chunk.id IN $chunkIds AND ${ownerGate("chunkOwner, company")}`);
      });

      it("keeps every content label the specs chunk under as a candidate owner (sorted, Chunk excluded)", async () => {
        useRegistry([
          ...[...CONTENT_DESCRIPTORS].reverse().map((descriptor) => descriptor.model),
          ChunkDescriptor.model,
        ]);
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(flat(mockQuery.query)).toContain(
          "WHERE (chunkOwner:Article OR chunkOwner:Content OR chunkOwner:Document OR chunkOwner:Glossary OR chunkOwner:Guide OR chunkOwner:Tutorial) AND",
        );
        expect(mockQuery.query).not.toContain("chunkOwner:Chunk");
      });

      it("applies each owner label's read rule as a related label, never the pipeline exemption", async () => {
        defaultRegistry();
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(securityService.recordAccess).toHaveBeenCalledWith({
          label: "Document",
          alias: "chunkOwner",
          action: "read",
          related: true,
        });
        expect(securityService.recordAccess).toHaveBeenCalledWith({
          label: "Guide",
          alias: "chunkOwner",
          action: "read",
          related: true,
        });
        expect(mockQuery.query).not.toContain("rbac:exempt");
      });

      it("admits a global-content owner with an admin company in context, with no company predicate", async () => {
        useRegistry([descriptorOf("Guide").model]);
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(flat(mockQuery.query)).toContain(
          `EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(chunkOwner) WHERE (chunkOwner:Guide) AND ${guideScope} }`,
        );
        expect(mockQuery.query).not.toContain("BELONGS_TO");
      });

      it("skips described labels that declare no aiStatus: the pipeline never chunks them", async () => {
        const plain = defineEntity<{ name: string }>()({
          type: "plains",
          endpoint: "plains",
          nodeName: "plain",
          labelName: "Plain",
          fields: { name: { type: "string" as const } },
          relationships: {},
        });
        useRegistry([plain.model, descriptorOf("Document").model]);
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(flat(mockQuery.query)).toContain("WHERE (chunkOwner:Document) AND");
        expect(mockQuery.query).not.toContain("Plain");
      });

      it("skips models with no descriptor", async () => {
        defaultRegistry();
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(mockQuery.query).not.toContain("Unregistered");
      });

      it("refuses every chunk when no registered label is described", async () => {
        useRegistry([undescribedModel, ChunkDescriptor.model]);
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunksByIds({ chunkIds: ["c1"] });

        expect(flat(mockQuery.query)).toContain("WHERE chunk.id IN $chunkIds AND false");
      });

      it("combines the company gate with the scope gate (both must hold)", async () => {
        defaultRegistry();
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);
        agentScopeFilter.predicate.mockReturnValue({
          cypher: "(data:Child)",
          params: { agentScopeId: "root-1" },
        } as any);

        await repository.findChunkById({ chunkId: "c1", dataLimits: {} });

        expect(flat(mockQuery.query)).toContain(
          `WHERE EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(data) WHERE (data:Child) } AND ${ownerGate("chunkOwner, company")}`,
        );
      });

      it("leaves company-content owners open when no company is in context (internal job)", async () => {
        defaultRegistry();
        const mockQuery = noCompanyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);

        await repository.findChunkById({ chunkId: "c1" });

        expect(flat(mockQuery.query)).toContain(ownerGate("chunkOwner"));
      });

      it("refuses company-content owners on a database that binds no request context, and still admits global ones", async () => {
        defaultRegistry();
        const mockQuery = companyQuery();
        neo4jService.initQuery.mockReturnValue(mockQuery);
        Object.defineProperty(neo4jService, "bindsRequestContext", { value: false, configurable: true });
        try {
          await repository.findChunkById({ chunkId: "c1" });
        } finally {
          Object.defineProperty(neo4jService, "bindsRequestContext", { value: undefined, configurable: true });
        }

        expect(flat(mockQuery.query)).toContain(
          `EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(chunkOwner) WHERE (chunkOwner:Guide) AND ${guideScope} AND NOT chunkOwner:Document }`,
        );
      });
    });

    it("does not gate a by-id fetch on the scope root in an unscoped run", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_CHUNK);

      await repository.findChunkById({ chunkId: "c1" });

      expect(mockQuery.query).not.toContain("(chunk)<-[:HAS_CHUNK]-(data)");
      expect(mockQuery.query).toContain("MATCH (chunk:Chunk {id: $chunkId})");
    });
  });
});

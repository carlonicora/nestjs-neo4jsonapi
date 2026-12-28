import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { KeyConceptRepository } from "../keyconcept.repository";
import { Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { ModelService } from "../../../../core/llm/services/model.service";
import { EmbedderService } from "../../../../core/llm/services/embedder.service";
import { AI_SOURCE_QUERY } from "../../../../common/repositories/ai-source-query.provider";
import { KeyConcept } from "../../entities/key.concept.entity";
import { AgentScopeFilterService } from "../../../../common/repositories/agent-scope.filter";

// Test IDs
const TEST_IDS = {
  companyId: "550e8400-e29b-41d4-a716-446655440000",
  userId: "660e8400-e29b-41d4-a716-446655440001",
  keyConceptId1: "770e8400-e29b-41d4-a716-446655440002",
  keyConceptId2: "880e8400-e29b-41d4-a716-446655440003",
  atomicFactId: "990e8400-e29b-41d4-a716-446655440004",
  chunkId: "aa0e8400-e29b-41d4-a716-446655440005",
};

// Mock embedding vector
const MOCK_EMBEDDING = [0.1, 0.2, 0.3, 0.4, 0.5];

// Mock factories
const createMockNeo4jService = () => ({
  writeOne: vi.fn(),
  readOne: vi.fn(),
  readMany: vi.fn(),
  initQuery: vi.fn(),
  executeInTransaction: vi.fn(),
});

const createMockModelService = () => ({
  getEmbedderDimensions: vi.fn().mockReturnValue(1536),
});

const createMockEmbedderService = () => ({
  vectoriseText: vi.fn().mockResolvedValue(MOCK_EMBEDDING),
  vectoriseTextBatch: vi.fn().mockResolvedValue([MOCK_EMBEDDING, MOCK_EMBEDDING]),
});

const createMockSecurityService = () => ({
  userHasAccess: vi.fn(({ validator }: { validator: () => string }) => validator()),
  isCurrentUserCompanyAdmin: vi.fn().mockReturnValue(true),
});

const createMockClsService = () => ({
  has: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
});

const createMockAgentScopeFilter = () => ({
  current: vi.fn(() => undefined as any),
  build: vi.fn(() => ({ cypher: "", params: {}, applied: false })),
  predicate: vi.fn(() => null as any),
  scopePredicate: vi.fn(() => null as any),
  readRuleConjuncts: vi.fn(() => [] as string[]),
});

/**
 * Constructs a standalone `KeyConceptRepository` (matching the constructor at
 * HEAD) without going through Nest's `TestingModule`. Used by tests that need
 * a fresh, isolated set of mocks per call rather than the shared `beforeEach`
 * instance above.
 */
const buildKeyConceptRepositoryUnderTest = () => {
  const neo4j = createMockNeo4jService();
  neo4j.initQuery.mockImplementation(() => ({ query: "", queryParams: {} }));
  neo4j.readMany.mockResolvedValue([]);

  const model = createMockModelService();
  const embedder = createMockEmbedderService();
  const security = createMockSecurityService();
  const cls = createMockClsService();
  cls.get.mockImplementation((key: string) => {
    if (key === "companyId") return TEST_IDS.companyId;
    if (key === "userId") return TEST_IDS.userId;
    return null;
  });
  const aiSourceQuery = {
    build: () => ({ cypher: "MATCH (data)-[:BELONGS_TO]->(company) WITH data", params: {} }),
  };
  const agentScope = createMockAgentScopeFilter();

  const repository = new KeyConceptRepository(
    neo4j as any,
    embedder as any,
    model as any,
    security as any,
    cls as any,
    aiSourceQuery as any,
    agentScope as any,
  );

  return { repository, neo4j, embedder, model, security, cls, aiSourceQuery, agentScope };
};

describe("KeyConceptRepository", () => {
  let repository: KeyConceptRepository;
  let agentScopeFilter: ReturnType<typeof createMockAgentScopeFilter>;
  let neo4jService: ReturnType<typeof createMockNeo4jService>;
  let modelService: ReturnType<typeof createMockModelService>;
  let embedderService: ReturnType<typeof createMockEmbedderService>;
  let securityService: ReturnType<typeof createMockSecurityService>;
  let clsService: ReturnType<typeof createMockClsService>;

  const createMockQuery = () => ({
    query: "",
    queryParams: {} as Record<string, unknown>,
  });

  const MOCK_KEY_CONCEPT: KeyConcept = {
    id: TEST_IDS.keyConceptId1,
    value: "Test Concept",
    description: "A test key concept",
    embedding: MOCK_EMBEDDING,
    createdAt: new Date("2025-01-01T00:00:00Z"),
    updatedAt: new Date("2025-01-01T00:00:00Z"),
  } as KeyConcept;

  beforeEach(async () => {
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

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: AgentScopeFilterService, useValue: agentScopeFilter },
        KeyConceptRepository,
        { provide: Neo4jService, useValue: neo4jService },
        { provide: ModelService, useValue: modelService },
        { provide: EmbedderService, useValue: embedderService },
        { provide: SecurityService, useValue: securityService },
        { provide: ClsService, useValue: clsService },
        {
          provide: AI_SOURCE_QUERY,
          useValue: { build: () => ({ cypher: "MATCH (data)-[:BELONGS_TO]->(company) WITH data", params: {} }) },
        },
      ],
    }).compile();

    repository = module.get<KeyConceptRepository>(KeyConceptRepository);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("onModuleInit", () => {
    it("should create unique constraint on id field", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query:
          "CREATE CONSTRAINT keyconcept_id IF NOT EXISTS FOR (keyconcept:KeyConcept) REQUIRE keyconcept.id IS UNIQUE",
      });
    });

    it("should create unique constraint on value field", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query:
          "CREATE CONSTRAINT keyconcept_value IF NOT EXISTS FOR (keyconcept:KeyConcept) REQUIRE keyconcept.value IS UNIQUE",
      });
    });

    it("should create vector index with embedder dimensions", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(modelService.getEmbedderDimensions).toHaveBeenCalled();
      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: expect.stringContaining("CREATE VECTOR INDEX keyconcepts IF NOT EXISTS"),
      });
    });

    it("should create all three constraints/indexes", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledTimes(3);
    });

    it("should handle errors", async () => {
      const error = new Error("Constraint creation failed");
      neo4jService.writeOne.mockRejectedValue(error);

      await expect(repository.onModuleInit()).rejects.toThrow("Constraint creation failed");
    });
  });

  describe("findPotentialKeyConcepts", () => {
    it("should find potential key concepts using vector search", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_KEY_CONCEPT]);

      const result = await repository.findPotentialKeyConcepts({
        question: "test question",
        dataLimits: {},
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({ text: "test question" });
      expect(mockQuery.queryParams.queryEmbedding).toEqual(MOCK_EMBEDDING);
      expect(mockQuery.query).toContain("db.index.vector.queryNodes");
      expect(neo4jService.readMany).toHaveBeenCalledWith(mockQuery);
      expect(result).toEqual([MOCK_KEY_CONCEPT]);
    });

    it("should return empty array when no key concepts found", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findPotentialKeyConcepts({
        question: "nonexistent topic",
        dataLimits: {},
      });

      expect(result).toEqual([]);
    });

    it("should handle embedding errors", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      embedderService.vectoriseText.mockRejectedValue(new Error("Embedding failed"));

      await expect(
        repository.findPotentialKeyConcepts({
          question: "test",
          dataLimits: {},
        }),
      ).rejects.toThrow("Embedding failed");
    });

    it("over-fetches well beyond the previous hardcoded 1000", async () => {
      const { repository, neo4j } = buildKeyConceptRepositoryUnderTest();
      await repository.findPotentialKeyConcepts({ question: "q", dataLimits: {} });

      const cypher = String(neo4j.readMany.mock.calls.at(-1)![0].query);
      expect(cypher).not.toMatch(/queryNodes\('keyconcepts',\s*1000\s*,/);
      expect(cypher).toMatch(/toInteger\(\$overFetch\)/);
    });

    it("does not embed the question when one is supplied", async () => {
      const { repository, embedder } = buildKeyConceptRepositoryUnderTest();
      await repository.findPotentialKeyConcepts({
        question: "q",
        dataLimits: {},
        queryEmbedding: [0.1, 0.2],
      });
      expect(embedder.vectoriseText).not.toHaveBeenCalled();
    });
  });

  describe("findKeyConceptByValue", () => {
    it("should find key concept by value", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_KEY_CONCEPT);

      const result = await repository.findKeyConceptByValue({ keyConceptValue: "Test Concept" });

      expect(mockQuery.queryParams.keyConceptValue).toBe("Test Concept");
      expect(mockQuery.query).toContain("value: $keyConceptValue");
      expect(neo4jService.readOne).toHaveBeenCalledWith(mockQuery);
      expect(result).toEqual(MOCK_KEY_CONCEPT);
    });

    it("should return null when key concept not found", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findKeyConceptByValue({ keyConceptValue: "nonexistent" });

      expect(result).toBeNull();
    });
  });

  describe("findKeyConceptsByValues", () => {
    it("should find key concepts by values", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_KEY_CONCEPT]);

      const result = await repository.findKeyConceptsByValues({
        keyConceptValues: ["Concept 1", "Concept 2"],
      });

      expect(mockQuery.queryParams.keyConceptValues).toEqual(["Concept 1", "Concept 2"]);
      expect(mockQuery.query).toContain("keyconcept.value IN $keyConceptValues");
      expect(mockQuery.query).toContain("keyconcept.embedding IS NOT NULL");
      expect(result).toEqual([MOCK_KEY_CONCEPT]);
    });

    it("should return empty array when no matching concepts found", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findKeyConceptsByValues({
        keyConceptValues: ["nonexistent"],
      });

      expect(result).toEqual([]);
    });
  });

  describe("createKeyConcept", () => {
    it("should create new key concept with embedding when it does not exist", async () => {
      const mockCheckQuery = createMockQuery();
      const mockCreateQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(mockCheckQuery).mockReturnValueOnce(mockCreateQuery);
      neo4jService.readMany.mockResolvedValue([]);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createKeyConcept({
        keyConceptValue: "New Concept",
        atomicFactId: TEST_IDS.atomicFactId,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({ text: "New Concept" });
      expect(mockCreateQuery.queryParams.keyConceptValue).toBe("New Concept");
      expect(mockCreateQuery.queryParams.atomicFactId).toBe(TEST_IDS.atomicFactId);
      expect(mockCreateQuery.queryParams.vector).toEqual(MOCK_EMBEDDING);
      expect(mockCreateQuery.query).toContain("MERGE (keyconcept: KeyConcept");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockCreateQuery);
    });

    it("should not create embedding when key concept already exists", async () => {
      const mockCheckQuery = createMockQuery();
      const mockCreateQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(mockCheckQuery).mockReturnValueOnce(mockCreateQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_KEY_CONCEPT]);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createKeyConcept({
        keyConceptValue: "Existing Concept",
        atomicFactId: TEST_IDS.atomicFactId,
      });

      expect(embedderService.vectoriseText).not.toHaveBeenCalled();
      expect(mockCreateQuery.queryParams.vector).toBeNull();
    });
  });

  describe("createKeyConceptRelation", () => {
    it("should create relationship between atomic fact and key concept", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createKeyConceptRelation({
        keyConceptValue: "Test Concept",
        atomicFactId: TEST_IDS.atomicFactId,
      });

      expect(mockQuery.queryParams.keyConceptValue).toBe("Test Concept");
      expect(mockQuery.queryParams.atomicFactId).toBe(TEST_IDS.atomicFactId);
      expect(mockQuery.query).toContain("MERGE (atomicfact)-[:HAS_KEY_CONCEPT]->(keyconcept)");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("createOrphanKeyConcepts", () => {
    it("should create orphan key concepts with embeddings", async () => {
      neo4jService.executeInTransaction.mockResolvedValue(undefined);

      await repository.createOrphanKeyConcepts({
        keyConceptValues: ["Concept 1", "Concept 2"],
      });

      // `attribution` is the additive-optional positional arg 2 — undefined here means
      // the embedder records no usage (opt-in cost attribution).
      expect(embedderService.vectoriseTextBatch).toHaveBeenCalledWith(["Concept 1", "Concept 2"], undefined);
      expect(neo4jService.executeInTransaction).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            query: expect.stringContaining("MERGE (keyconcept: KeyConcept"),
            params: expect.objectContaining({
              keyConceptId: "Concept 1",
            }),
          }),
        ]),
      );
    });
  });

  // Embedding cost attribution (Task 8). Attribution is opt-in and threaded down
  // from `ChunkService.generateGraph` — the entity whose ingestion caused the
  // spend. `relationshipType` is always the Neo4j LABEL.
  describe("embedding cost attribution", () => {
    const ATTRIBUTION = { relationshipId: "article-1", relationshipType: "Article" };

    it("bills one orphan-key-concept batch to the entity being ingested", async () => {
      neo4jService.executeInTransaction.mockResolvedValue(undefined);

      await repository.createOrphanKeyConcepts({
        keyConceptValues: ["Concept 1", "Concept 2"],
        attribution: ATTRIBUTION,
      });

      expect(embedderService.vectoriseTextBatch).toHaveBeenCalledTimes(1);
      expect(embedderService.vectoriseTextBatch).toHaveBeenCalledWith(["Concept 1", "Concept 2"], ATTRIBUTION);
    });

    it("records NOTHING for an empty batch — zero tokens must write no row", async () => {
      // An operation that records zero tokens records nothing. `persistUsage` has
      // no zero-token guard, so without the repository's early return an attributed
      // empty batch would write a 0-token/0-cost TokenUsage row. This is routine:
      // `ChunkService.generateGraph` calls this unconditionally, and a chunk with no
      // key concepts (or the empty fallback analysis) supplies an empty array.
      await repository.createOrphanKeyConcepts({ keyConceptValues: [], attribution: ATTRIBUTION });

      expect(embedderService.vectoriseTextBatch).not.toHaveBeenCalled();
      expect(neo4jService.executeInTransaction).not.toHaveBeenCalled();
    });

    it("bills a new key concept's embedding to the entity being ingested", async () => {
      neo4jService.initQuery.mockReturnValueOnce(createMockQuery()).mockReturnValueOnce(createMockQuery());
      neo4jService.readMany.mockResolvedValue([]);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createKeyConcept({
        keyConceptValue: "New Concept",
        atomicFactId: TEST_IDS.atomicFactId,
        attribution: ATTRIBUTION,
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({
        text: "New Concept",
        attribution: ATTRIBUTION,
      });
    });

    it("forwards the caller's attribution on a query-time embedding", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findPotentialKeyConcepts({
        question: "test question",
        dataLimits: {},
        attribution: { relationshipId: "project-1", relationshipType: "Project" },
      });

      expect(embedderService.vectoriseText).toHaveBeenCalledWith({
        text: "test question",
        attribution: { relationshipId: "project-1", relationshipType: "Project" },
      });
    });
  });

  describe("updateKeyConceptDescriptions", () => {
    it("should update descriptions for key concepts", async () => {
      neo4jService.executeInTransaction.mockResolvedValue(undefined);

      await repository.updateKeyConceptDescriptions({
        descriptions: [
          { keyConcept: "Concept 1", description: "Description 1" },
          { keyConcept: "Concept 2", description: "Description 2" },
        ],
      });

      expect(neo4jService.executeInTransaction).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            params: expect.objectContaining({
              keyConceptValue: "Concept 1",
              description: "Description 1",
            }),
          }),
        ]),
      );
    });

    it("should do nothing when descriptions array is empty", async () => {
      await repository.updateKeyConceptDescriptions({ descriptions: [] });

      expect(neo4jService.executeInTransaction).not.toHaveBeenCalled();
    });
  });

  describe("deleteDisconnectedKeyConcepts", () => {
    it("should delete disconnected key concepts and orphan relationships", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteDisconnectedKeyConcepts();

      // Should be called twice: once for key concepts, once for relationships
      expect(neo4jService.writeOne).toHaveBeenCalledTimes(2);
    });

    it("should include proper deletion queries", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteDisconnectedKeyConcepts();

      expect(mockQuery.query).toContain("DETACH DELETE keyconcept");
    });
  });

  describe("createOrUpdateKeyConceptRelationships", () => {
    const relationships = [{ keyConcept1: "alpha", keyConcept2: "beta", relationship: "RELATED_TO" }];

    it("scopes the relationship to the company when companyId is provided", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createOrUpdateKeyConceptRelationships({
        companyId: TEST_IDS.companyId,
        chunkId: TEST_IDS.chunkId,
        relationships,
      });

      expect(mockQuery.queryParams).toMatchObject({ companyId: TEST_IDS.companyId });
      expect(mockQuery.query).toContain("MATCH (company:Company {id: $companyId})");
      expect(mockQuery.query).toContain("MERGE (rel)-[:BELONGS_TO]->(company)");
    });

    it("creates a global relationship (no BELONGS_TO) when companyId is omitted (HowTo case)", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createOrUpdateKeyConceptRelationships({
        chunkId: TEST_IDS.chunkId,
        relationships,
      });

      expect(mockQuery.queryParams).not.toHaveProperty("companyId");
      expect(mockQuery.query).not.toContain("BELONGS_TO");
      expect(mockQuery.query).not.toContain("Company");
      expect(mockQuery.query).toContain("MERGE (rel:KeyConceptRelationship");
      expect(mockQuery.query).toContain("MERGE (rel)-[:RELATES_TO]->(keyConcept1)");
      expect(mockQuery.query).toContain("MERGE (rel)-[:OCCURS_IN]->(chunk)");
    });
  });

  describe("resizeKeyConceptRelationshipsWeightOnChunkDeletion", () => {
    it("should decrease weight and cleanup relationships", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.resizeKeyConceptRelationshipsWeightOnChunkDeletion({
        chunkId: TEST_IDS.chunkId,
      });

      expect(mockQuery.queryParams.chunkId).toBe(TEST_IDS.chunkId);
      expect(mockQuery.query).toContain("SET rel.weight = rel.weight - 1");
      expect(mockQuery.query).toContain("DELETE occursIn");
      expect(mockQuery.query).toContain("DETACH DELETE rel");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  // Hardened neighbour traversal (Task 6): the company gate lives on the
  // KeyConceptRelationship BELONGS_TO edge (not on an unlinked aiSourceQuery data
  // match), which is the cross-company leak fix. SECURITY: must not regress to the
  // vector-based version.
  describe("findNeighboursByKeyConcepts", () => {
    it("gates neighbours on the relationship-level company BELONGS_TO edge", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([MOCK_KEY_CONCEPT]);

      const result = await repository.findNeighboursByKeyConcepts({
        keyConcepts: ["Concept 1", "Concept 2"],
        dataLimits: {},
      });

      expect(mockQuery.queryParams.keyConcepts).toEqual(["Concept 1", "Concept 2"]);
      expect(mockQuery.query).toContain("KeyConceptRelationship");
      expect(mockQuery.query).toContain(":RELATES_TO");
      // The relationship-level, parameterized company gate.
      expect(mockQuery.query).toContain("(keyConceptRelationship)-[:BELONGS_TO]->(:Company {id: $companyId})");
      expect(result).toEqual([MOCK_KEY_CONCEPT]);
    });

    it("binds $isCompanyIndependent=false for company-scoped retrieval", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findNeighboursByKeyConcepts({
        keyConcepts: ["Concept 1"],
        dataLimits: {},
      });

      expect(mockQuery.query).toContain("$isCompanyIndependent");
      expect(mockQuery.queryParams.isCompanyIndependent).toBe(false);
    });

    it("binds $isCompanyIndependent=true for HowTo (company-independent) retrieval", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findNeighboursByKeyConcepts({
        keyConcepts: ["Concept 1"],
        dataLimits: { howToMode: true },
      });

      expect(mockQuery.queryParams.isCompanyIndependent).toBe(true);
    });
  });

  describe("Edge Cases", () => {
    it("should preserve exact UUID values", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const exactId = "123e4567-e89b-12d3-a456-426614174000";
      await repository.createKeyConceptRelation({
        keyConceptValue: "Test",
        atomicFactId: exactId,
      });

      expect(mockQuery.queryParams.atomicFactId).toBe(exactId);
    });

    it("should handle special characters in key concept values", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const specialValue = "Concept with 'quotes' and \"double quotes\"";
      await repository.findKeyConceptByValue({ keyConceptValue: specialValue });

      expect(mockQuery.queryParams.keyConceptValue).toBe(specialValue);
    });
  });
});

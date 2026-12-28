import { vi, describe, it, expect, beforeEach, afterEach, MockedObject } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { getQueueToken } from "@nestjs/bullmq";
import { QueueId } from "../../../../config/enums/queue.id";
import { ModuleRef } from "@nestjs/core";
import { ClsService } from "nestjs-cls";
import { Document } from "@langchain/core/documents";
import { ChunkService } from "../chunk.service";
import { ChunkRepository } from "../../repositories/chunk.repository";
import { AtomicFactService } from "../../../atomicfact/services/atomicfact.service";
import { KeyConceptService } from "../../../keyconcept/services/keyconcept.service";
import { KeyConceptRepository } from "../../../keyconcept/repositories/keyconcept.repository";
import { GraphCreatorService } from "../../../../agents/graph.creator/services/graph.creator.service";
import { JsonApiService } from "../../../../core/jsonapi/services/jsonapi.service";
import { AppLoggingService } from "../../../../core/logging/services/logging.service";
import { TracingService } from "../../../../core/tracing/services/tracing.service";
import { AiStatus } from "../../../../common/enums/ai.status";
import { contentReadRuleRegistry } from "../../../../common/registries/content-read-rule.registry";
import { modelRegistry } from "../../../../common/registries/registry";
import { ChunkAnalysisInterface } from "../../../../common/interfaces/agents/graph.creator.interface";
import { Chunk } from "../../entities/chunk.entity";

// Mock crypto
vi.mock("crypto", async () => {
  const actual = await vi.importActual("crypto");
  let uuidCounter = 0;
  return {
    ...actual,
    randomUUID: () => `mock-uuid-${++uuidCounter}`,
  };
});

describe("ChunkService", () => {
  let service: ChunkService;
  let logger: MockedObject<AppLoggingService>;
  let tracer: MockedObject<TracingService>;
  let clsService: MockedObject<ClsService>;
  let jsonApiService: MockedObject<JsonApiService>;
  let chunkRepository: MockedObject<ChunkRepository>;
  let atomicFactService: MockedObject<AtomicFactService>;
  let keyConceptService: MockedObject<KeyConceptService>;
  let graphCreatorService: MockedObject<GraphCreatorService>;
  let keyConceptRepository: MockedObject<KeyConceptRepository>;
  let moduleRef: MockedObject<ModuleRef>;
  let mockQueue: any;

  const TEST_IDS = {
    chunkId: "550e8400-e29b-41d4-a716-446655440000",
    contentId: "660e8400-e29b-41d4-a716-446655440001",
    companyId: "770e8400-e29b-41d4-a716-446655440002",
    userId: "880e8400-e29b-41d4-a716-446655440003",
  };

  const createMockLogger = () => ({
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    logWithContext: vi.fn(),
    errorWithContext: vi.fn(),
    setRequestContext: vi.fn(),
    getRequestContext: vi.fn(),
    clearRequestContext: vi.fn(),
    createChildLogger: vi.fn(),
    logHttpRequest: vi.fn(),
    logHttpError: vi.fn(),
    logBusinessEvent: vi.fn(),
    logSecurityEvent: vi.fn(),
  });

  const createMockTracer = () => ({
    startSpan: vi.fn(),
    endSpan: vi.fn(),
    addSpanEvent: vi.fn(),
    addSpanAttribute: vi.fn(),
    getActiveSpan: vi.fn(),
    getCurrentContext: vi.fn(),
  });

  const createMockClsService = () => ({
    get: vi.fn(),
    set: vi.fn(),
    run: vi.fn(),
  });

  const createMockJsonApiService = () => ({
    buildSingle: vi.fn(),
    buildList: vi.fn(),
    buildError: vi.fn(),
  });

  const createMockChunkRepository = () => ({
    findChunkById: vi.fn(),
    findChunks: vi.fn(),
    getChunksInProgress: vi.fn(),
    findChunkByContentIdAndType: vi.fn(),
    findStaleFinalisationRuns: vi.fn().mockResolvedValue([]),
    closeFinalisationRun: vi.fn().mockResolvedValue(true),
    findParentName: vi.fn(),
    createChunk: vi.fn(),
    deleteChunksByNodeType: vi.fn(),
    updateStatus: vi.fn(),
    markOwnerPendingCredits: vi.fn().mockResolvedValue(true),
    updateDates: vi.fn(),
    enrichContentAndEmbedBatch: vi.fn(),
    clearFinalisationClaim: vi.fn(),
    claimContentFinalisation: vi.fn(),
    claimFinalisationRun: vi.fn().mockResolvedValue(true),
    releaseFinalisationRun: vi.fn(),
    clearFinalisationRun: vi.fn(),
    isOwnerCandidate: vi.fn().mockReturnValue(true),
  });

  const createMockAtomicFactService = () => ({
    createAtomicFact: vi.fn(),
    deleteDisconnectedAtomicFacts: vi.fn(),
  });

  const createMockKeyConceptService = () => ({
    addKeyConceptRelationships: vi.fn(),
    resizeKeyConceptRelationshipsWeightOnChunkDeletion: vi.fn(),
    deleteDisconnectedKeyConcepts: vi.fn(),
  });

  const createMockGraphCreatorService = () => ({
    generateGraph: vi.fn(),
  });

  const createMockKeyConceptRepository = () => ({
    createOrphanKeyConcepts: vi.fn(),
    updateKeyConceptDescriptions: vi.fn(),
  });

  const createMockConfigService = () => ({
    get: vi.fn((key: string) =>
      key === "contentTypes"
        ? { types: ["Content", "Unfinalised"] }
        : {
            process: { content: "process-content", unknown: "process-unknown" },
            notifications: {},
          },
    ),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });

    mockQueue = {
      add: vi.fn(),
      getJob: vi.fn().mockResolvedValue(undefined),
    };

    const mockModuleRef = {
      get: vi.fn().mockReturnValue(mockQueue),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ChunkService,
        { provide: AppLoggingService, useValue: createMockLogger() },
        { provide: TracingService, useValue: createMockTracer() },
        { provide: ClsService, useValue: createMockClsService() },
        { provide: JsonApiService, useValue: createMockJsonApiService() },
        { provide: ChunkRepository, useValue: createMockChunkRepository() },
        { provide: AtomicFactService, useValue: createMockAtomicFactService() },
        { provide: KeyConceptService, useValue: createMockKeyConceptService() },
        { provide: GraphCreatorService, useValue: createMockGraphCreatorService() },
        { provide: KeyConceptRepository, useValue: createMockKeyConceptRepository() },
        { provide: ModuleRef, useValue: mockModuleRef },
        { provide: ConfigService, useValue: createMockConfigService() },
      ],
    }).compile();

    service = module.get<ChunkService>(ChunkService);
    logger = module.get(AppLoggingService) as MockedObject<AppLoggingService>;
    tracer = module.get(TracingService) as MockedObject<TracingService>;
    clsService = module.get(ClsService) as MockedObject<ClsService>;
    jsonApiService = module.get(JsonApiService) as MockedObject<JsonApiService>;
    chunkRepository = module.get(ChunkRepository) as MockedObject<ChunkRepository>;
    atomicFactService = module.get(AtomicFactService) as MockedObject<AtomicFactService>;
    keyConceptService = module.get(KeyConceptService) as MockedObject<KeyConceptService>;
    graphCreatorService = module.get(GraphCreatorService) as MockedObject<GraphCreatorService>;
    keyConceptRepository = module.get(KeyConceptRepository) as MockedObject<KeyConceptRepository>;
    moduleRef = module.get(ModuleRef) as MockedObject<ModuleRef>;
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  describe("constructor", () => {
    it("should create the service", () => {
      expect(service).toBeDefined();
    });
  });

  // Config: contentTypes ["Content", "Unfinalised"]; only "Content" has a finalisation job.
  describe("onApplicationBootstrap", () => {
    it("starts when every configured content type with a finalisation job can own chunks", () => {
      expect(() => service.onApplicationBootstrap()).not.toThrow();
      expect(chunkRepository.isOwnerCandidate).toHaveBeenCalledWith("Content");
    });

    it("refuses to start, naming the type, when one cannot own chunks", () => {
      chunkRepository.isOwnerCandidate.mockReturnValue(false);

      expect(() => service.onApplicationBootstrap()).toThrow(
        "content type(s) Content in contentTypes.types have a finalisation job but cannot own chunks",
      );
    });

    // An app may list DiscussionReply (no aiStatus, never chunked) for content reads: it has no job.
    it("does not check a listed type the pipeline never finalises", () => {
      chunkRepository.isOwnerCandidate.mockImplementation((type: string) => type === "Content");

      expect(() => service.onApplicationBootstrap()).not.toThrow();
      expect(chunkRepository.isOwnerCandidate).not.toHaveBeenCalledWith("Unfinalised");
    });
  });

  describe("failChunk", () => {
    it("marks the chunk failed, so it no longer holds its content's finalisation back", async () => {
      await service.failChunk({ chunkId: TEST_IDS.chunkId });

      expect(chunkRepository.updateStatus).toHaveBeenCalledExactlyOnceWith({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.Failed,
      });
    });
  });

  describe("deferChunkForCredits", () => {
    const params = { chunkId: TEST_IDS.chunkId, contentId: "content-1", contentType: "Document" };

    it("marks the chunk pending_credits, then rolls the deferral up to its owner", async () => {
      await service.deferChunkForCredits(params);

      expect(chunkRepository.updateStatus).toHaveBeenCalledWith({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.PendingCredits,
      });
      expect(chunkRepository.markOwnerPendingCredits).toHaveBeenCalledWith({ id: "content-1", nodeType: "Document" });
      expect(chunkRepository.updateStatus.mock.invocationCallOrder[0]).toBeLessThan(
        chunkRepository.markOwnerPendingCredits.mock.invocationCallOrder[0],
      );
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("keeps the chunk-level marker and logs when no owner was marked", async () => {
      chunkRepository.markOwnerPendingCredits.mockResolvedValueOnce(false);

      await service.deferChunkForCredits(params);

      expect(chunkRepository.updateStatus).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no owner "Document" content-1 marked'));
    });
  });

  describe("findById", () => {
    it("should find a chunk by ID and return JSON:API response", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      const mockJsonApiResponse = { data: { type: "chunks", id: TEST_IDS.chunkId } };
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      jsonApiService.buildSingle.mockResolvedValue(mockJsonApiResponse);

      // Act
      const result = await service.findById({ chunkId: TEST_IDS.chunkId });

      // Assert
      expect(chunkRepository.findChunkById).toHaveBeenCalledWith({ chunkId: TEST_IDS.chunkId });
      expect(jsonApiService.buildSingle).toHaveBeenCalled();
      expect(result).toBe(mockJsonApiResponse);
    });

    it("should propagate errors from repository", async () => {
      // Arrange
      chunkRepository.findChunkById.mockRejectedValue(new Error("Not found"));

      // Act & Assert
      await expect(service.findById({ chunkId: TEST_IDS.chunkId })).rejects.toThrow("Not found");
    });
  });

  describe("createChunks", () => {
    it("should create chunks from documents", async () => {
      // Arrange
      const documents: Document[] = [
        { pageContent: "Content 1", metadata: {}, id: undefined },
        { pageContent: "Content 2", metadata: {}, id: undefined },
      ];
      const expectedChunks = [
        { id: "chunk-1", content: "Content 1" },
        { id: "chunk-2", content: "Content 2" },
      ] as Chunk[];
      chunkRepository.createChunk.mockResolvedValue(undefined);
      chunkRepository.findChunks.mockResolvedValue(expectedChunks);

      // Act
      const result = await service.createChunks({
        id: TEST_IDS.contentId,
        nodeType: "content",
        data: documents,
      });

      // Assert
      expect(chunkRepository.createChunk).toHaveBeenCalledTimes(2);
      expect(chunkRepository.findChunks).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });
      expect(result).toBe(expectedChunks);
      expect(chunkRepository.clearFinalisationRun).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });
      expect(chunkRepository.clearFinalisationRun.mock.invocationCallOrder[0]).toBeLessThan(
        chunkRepository.createChunk.mock.invocationCallOrder[0],
      );
    });

    // The create path returns whatever findChunks hydrates, and findChunks is lean by
    // design (no embedding vectors) — see the repository spec's mapper-compat proof.
    it("returns the lean chunks from findChunks (no embeddings on the create path)", async () => {
      // Arrange
      const documents: Document[] = [{ pageContent: "Content 1", metadata: {}, id: undefined }];
      const leanChunks = [{ id: "chunk-1", content: "Content 1", heading: "H", position: 0, dates: [] }] as Chunk[];
      chunkRepository.createChunk.mockResolvedValue(undefined);
      chunkRepository.findChunks.mockResolvedValue(leanChunks);

      // Act
      const result = await service.createChunks({
        id: TEST_IDS.contentId,
        nodeType: "content",
        data: documents,
      });

      // Assert
      expect(result).toBe(leanChunks);
      expect(result.every((chunk) => (chunk as { embedding?: number[] }).embedding === undefined)).toBe(true);
    });

    it("should link chunks sequentially with previousChunkId", async () => {
      // Arrange
      const documents: Document[] = [
        { pageContent: "Content 1", metadata: {}, id: undefined },
        { pageContent: "Content 2", metadata: {}, id: undefined },
        { pageContent: "Content 3", metadata: {}, id: undefined },
      ];
      chunkRepository.createChunk.mockResolvedValue(undefined);
      chunkRepository.findChunks.mockResolvedValue([]);

      // Act
      await service.createChunks({
        id: TEST_IDS.contentId,
        nodeType: "content",
        data: documents,
      });

      // Assert
      const calls = chunkRepository.createChunk.mock.calls;
      expect(calls[0][0].previousChunkId).toBeUndefined(); // First chunk has no previous
      expect(calls[0][0].position).toBe(0);
      expect(calls[1][0].previousChunkId).toBeDefined(); // Second chunk links to first
      expect(calls[1][0].position).toBe(1);
      expect(calls[2][0].previousChunkId).toBeDefined(); // Third chunk links to second
      expect(calls[2][0].position).toBe(2);
    });

    it("should handle empty document array", async () => {
      // Arrange
      chunkRepository.findChunks.mockResolvedValue([]);

      // Act
      const result = await service.createChunks({
        id: TEST_IDS.contentId,
        nodeType: "content",
        data: [],
      });

      // Assert
      expect(chunkRepository.createChunk).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });
  });

  describe("findChunks", () => {
    it("delegates to the repository", async () => {
      const chunks = [{ id: "chunk-1" }] as Chunk[];
      chunkRepository.findChunks.mockResolvedValue(chunks);

      const result = await service.findChunks({ id: TEST_IDS.contentId, nodeType: "Article" });

      expect(chunkRepository.findChunks).toHaveBeenCalledWith({ id: TEST_IDS.contentId, nodeType: "Article" });
      expect(result).toBe(chunks);
    });
  });

  describe("getChunksInProgress", () => {
    it("delegates to the repository", async () => {
      const chunks = [{ id: "chunk-1" }] as Chunk[];
      chunkRepository.getChunksInProgress.mockResolvedValue(chunks);

      const result = await service.getChunksInProgress({ id: TEST_IDS.contentId, nodeType: "Article" });

      expect(chunkRepository.getChunksInProgress).toHaveBeenCalledWith({ id: TEST_IDS.contentId, nodeType: "Article" });
      expect(result).toBe(chunks);
    });
  });

  describe("findChunkByContentIdAndType", () => {
    it("delegates to the repository and returns its chunks", async () => {
      const chunks = [{ id: TEST_IDS.chunkId }] as unknown as Chunk[];
      chunkRepository.findChunkByContentIdAndType.mockResolvedValue(chunks);

      const result = await service.findChunkByContentIdAndType({ id: TEST_IDS.contentId, type: "Document" });

      expect(chunkRepository.findChunkByContentIdAndType).toHaveBeenCalledTimes(1);
      expect(chunkRepository.findChunkByContentIdAndType).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        type: "Document",
      });
      expect(result).toBe(chunks);
    });

    it("propagates a repository failure", async () => {
      chunkRepository.findChunkByContentIdAndType.mockRejectedValue(new Error("read failed"));

      await expect(service.findChunkByContentIdAndType({ id: TEST_IDS.contentId, type: "Document" })).rejects.toThrow(
        "read failed",
      );
    });
  });

  describe("claimContentFinalisation", () => {
    it.each([true, false])("delegates to the repository and returns its outcome (%s)", async (claimed) => {
      chunkRepository.claimContentFinalisation.mockResolvedValue(claimed);

      const result = await service.claimContentFinalisation({ id: TEST_IDS.contentId, nodeType: "Document" });

      expect(chunkRepository.claimContentFinalisation).toHaveBeenCalledTimes(1);
      expect(chunkRepository.claimContentFinalisation).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "Document",
      });
      expect(result).toBe(claimed);
    });

    it("propagates a repository failure", async () => {
      chunkRepository.claimContentFinalisation.mockRejectedValue(new Error("lock failed"));

      await expect(service.claimContentFinalisation({ id: TEST_IDS.contentId, nodeType: "Document" })).rejects.toThrow(
        "lock failed",
      );
    });
  });

  describe("clearFinalisationClaim", () => {
    it("delegates to the repository", async () => {
      chunkRepository.clearFinalisationClaim.mockResolvedValue(undefined);

      await service.clearFinalisationClaim({ id: TEST_IDS.contentId, nodeType: "Memo" });

      expect(chunkRepository.clearFinalisationClaim).toHaveBeenCalledTimes(1);
      expect(chunkRepository.clearFinalisationClaim).toHaveBeenCalledWith({ id: TEST_IDS.contentId, nodeType: "Memo" });
    });

    it("propagates a repository failure", async () => {
      chunkRepository.clearFinalisationClaim.mockRejectedValue(new Error("write failed"));

      await expect(service.clearFinalisationClaim({ id: TEST_IDS.contentId, nodeType: "Memo" })).rejects.toThrow(
        "write failed",
      );
    });
  });

  describe("deleteChunks", () => {
    it("should delete chunks and cleanup related data", async () => {
      // Arrange
      const mockChunks = [{ id: "chunk-1" }, { id: "chunk-2" }] as Chunk[];
      chunkRepository.findChunks.mockResolvedValue(mockChunks);
      keyConceptService.resizeKeyConceptRelationshipsWeightOnChunkDeletion.mockResolvedValue(undefined);
      chunkRepository.deleteChunksByNodeType.mockResolvedValue(undefined);
      atomicFactService.deleteDisconnectedAtomicFacts.mockResolvedValue(undefined);

      // Act
      await service.deleteChunks({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });

      // Assert
      expect(chunkRepository.findChunks).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });
      expect(keyConceptService.resizeKeyConceptRelationshipsWeightOnChunkDeletion).toHaveBeenCalledTimes(2);
      expect(chunkRepository.deleteChunksByNodeType).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });
      expect(atomicFactService.deleteDisconnectedAtomicFacts).toHaveBeenCalled();
    });

    it("should handle no chunks to delete", async () => {
      // Arrange
      chunkRepository.findChunks.mockResolvedValue([]);
      chunkRepository.deleteChunksByNodeType.mockResolvedValue(undefined);
      atomicFactService.deleteDisconnectedAtomicFacts.mockResolvedValue(undefined);

      // Act
      await service.deleteChunks({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });

      // Assert
      expect(keyConceptService.resizeKeyConceptRelationshipsWeightOnChunkDeletion).not.toHaveBeenCalled();
      expect(chunkRepository.deleteChunksByNodeType).toHaveBeenCalled();
      expect(atomicFactService.deleteDisconnectedAtomicFacts).toHaveBeenCalled();
    });
  });

  describe("generateGraph", () => {
    const mockChunkAnalysis: ChunkAnalysisInterface = {
      atomicFacts: [
        { content: "Fact 1", keyConcepts: ["concept1", "concept2"] },
        { content: "Fact 2", keyConcepts: ["concept2", "concept3"] },
      ],
      keyConceptsRelationships: [{ keyConcept1: "concept1", keyConcept2: "concept2", relationship: "relates to" }],
      keyConceptDescriptions: [{ keyConcept: "concept1", description: "Description 1" }],
      dates: [],
      tokens: { input: 100, output: 50 },
    };

    it("should generate graph for a chunk", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      chunkRepository.updateStatus.mockResolvedValue(undefined);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      keyConceptRepository.createOrphanKeyConcepts.mockResolvedValue(undefined);
      keyConceptRepository.updateKeyConceptDescriptions.mockResolvedValue(undefined);
      atomicFactService.createAtomicFact.mockResolvedValue(undefined);
      keyConceptService.addKeyConceptRelationships.mockResolvedValue(undefined);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      mockQueue.add.mockResolvedValue(undefined);

      // Act
      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
      });

      // Assert
      expect(tracer.startSpan).toHaveBeenCalledWith("Graph Creation", expect.anything());
      expect(chunkRepository.findChunkById).toHaveBeenCalledWith({ chunkId: TEST_IDS.chunkId });
      expect(chunkRepository.updateStatus).toHaveBeenCalledWith({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.InProgress,
      });
      expect(graphCreatorService.generateGraph).toHaveBeenCalledWith({
        content: "Test content",
        relationshipId: TEST_IDS.contentId,
        relationshipType: "content",
      });
      expect(atomicFactService.createAtomicFact).toHaveBeenCalledTimes(2);
      expect(chunkRepository.updateStatus).toHaveBeenCalledWith({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.Completed,
      });
      expect(tracer.endSpan).toHaveBeenCalled();
    });

    // Cost attribution: the orphan key-concept embeddings are billed against the
    // content being analysed, not left unattributed.
    it("attributes the orphan key-concept embeddings to the analysed content", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      chunkRepository.updateStatus.mockResolvedValue(undefined);
      chunkRepository.updateDates.mockResolvedValue(undefined);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      keyConceptRepository.createOrphanKeyConcepts.mockResolvedValue(undefined);
      keyConceptRepository.updateKeyConceptDescriptions.mockResolvedValue(undefined);
      atomicFactService.createAtomicFact.mockResolvedValue(undefined);
      keyConceptService.addKeyConceptRelationships.mockResolvedValue(undefined);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      mockQueue.add.mockResolvedValue(undefined);

      // Act
      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
      });

      // Assert
      expect(keyConceptRepository.createOrphanKeyConcepts).toHaveBeenCalledWith(
        expect.objectContaining({
          attribution: { relationshipId: TEST_IDS.contentId, relationshipType: "content" },
        }),
      );
    });

    it("should retry on graph generation failure and return empty fallback", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      chunkRepository.updateStatus.mockResolvedValue(undefined);
      graphCreatorService.generateGraph.mockRejectedValue(new Error("LLM error"));
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      mockQueue.add.mockResolvedValue(undefined);

      // Act — start the call, then drain the backoff sleeps on the fake clock
      // (awaiting first would wait out ~7-10s of real backoff).
      const pending = service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
      });
      await vi.runAllTimersAsync();
      await pending;

      // Assert - should have tried 4 times (initial + 3 retries)
      expect(graphCreatorService.generateGraph).toHaveBeenCalledTimes(4);
      expect(logger.warn).toHaveBeenCalled();
      expect(chunkRepository.updateStatus).toHaveBeenCalledWith({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.Completed,
      });
    });

    it("should handle null chunk analysis", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      chunkRepository.updateStatus.mockResolvedValue(undefined);
      graphCreatorService.generateGraph.mockResolvedValue(null);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      mockQueue.add.mockResolvedValue(undefined);

      // Act
      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
      });

      // Assert
      expect(logger.warn).toHaveBeenCalledWith(
        "Chunk analysis returned null - content was rejected by graph creator",
        "ChunkService",
        expect.anything(),
      );
      expect(atomicFactService.createAtomicFact).not.toHaveBeenCalled();
    });

    it("should queue next job after completion", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      chunkRepository.updateStatus.mockResolvedValue(undefined);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      keyConceptRepository.createOrphanKeyConcepts.mockResolvedValue(undefined);
      keyConceptRepository.updateKeyConceptDescriptions.mockResolvedValue(undefined);
      atomicFactService.createAtomicFact.mockResolvedValue(undefined);
      keyConceptService.addKeyConceptRelationships.mockResolvedValue(undefined);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      mockQueue.add.mockResolvedValue(undefined);

      // Act
      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
      });

      // Assert
      // No jobId, deliberately — a stable one makes BullMQ drop every add after the first,
      // including the last chunk's, which is the one that actually finalises the content.
      // Duplicate enqueues are rejected by ChunkRepository.claimFinalisationRun instead.
      expect(mockQueue.add).toHaveBeenCalledWith(
        "process-content",
        {
          id: TEST_IDS.contentId,
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          runToken: expect.any(String),
        },
        { jobId: expect.any(String) },
      );
    });

    // The GraphCreator now emits a `dates` array (default `[]`). generateGraph
    // persists it on the chunk via updateDates — preserved when present, `[]` when
    // the analysis omits it. (Tests the in-scope manifestation of the GraphCreator
    // `dates` default/preserved contract — see hand-off note.)
    describe("extracted dates persistence", () => {
      const baseAnalysis = {
        atomicFacts: [{ content: "Fact", keyConcepts: ["concept1"] }],
        keyConceptsRelationships: [],
        keyConceptDescriptions: [],
        tokens: { input: 1, output: 1 },
      };

      const arrange = (analysis: any) => {
        const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
        chunkRepository.findChunkById.mockResolvedValue(mockChunk);
        chunkRepository.updateStatus.mockResolvedValue(undefined);
        chunkRepository.updateDates.mockResolvedValue(undefined);
        graphCreatorService.generateGraph.mockResolvedValue(analysis);
        keyConceptRepository.createOrphanKeyConcepts.mockResolvedValue(undefined);
        keyConceptRepository.updateKeyConceptDescriptions.mockResolvedValue(undefined);
        atomicFactService.createAtomicFact.mockResolvedValue(undefined);
        keyConceptService.addKeyConceptRelationships.mockResolvedValue(undefined);
        clsService.get.mockReturnValue(TEST_IDS.companyId);
        mockQueue.add.mockResolvedValue(undefined);
      };

      it("persists the extracted dates when the analysis carries them", async () => {
        const dates = [
          { date: "2024-01-01", description: "contract signed" },
          { date: "2024-06-30", description: "delivery" },
        ];
        arrange({ ...baseAnalysis, dates });

        await service.generateGraph({
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          chunkId: TEST_IDS.chunkId,
          id: TEST_IDS.contentId,
          type: "content",
        });

        expect(chunkRepository.updateDates).toHaveBeenCalledWith({
          chunkId: TEST_IDS.chunkId,
          dates: JSON.stringify(dates),
        });
      });

      it("defaults to an empty dates array when the analysis omits dates", async () => {
        arrange({ ...baseAnalysis }); // no `dates` key

        await service.generateGraph({
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          chunkId: TEST_IDS.chunkId,
          id: TEST_IDS.contentId,
          type: "content",
        });

        expect(chunkRepository.updateDates).toHaveBeenCalledWith({
          chunkId: TEST_IDS.chunkId,
          dates: JSON.stringify([]),
        });
      });
    });

    describe("labels excluded from communities", () => {
      beforeEach(() =>
        contentReadRuleRegistry.register({
          label: "PrivateNote",
          predicate: () => "true",
          excludeFromCommunities: true,
        }),
      );
      afterEach(() => contentReadRuleRegistry.clear());

      /** Runs `generateGraph` for a chunk of `type` with the analysis above. */
      const generate = async (type: string) => {
        const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
        chunkRepository.findChunkById.mockResolvedValue(mockChunk);
        chunkRepository.updateStatus.mockResolvedValue(undefined);
        graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
        keyConceptRepository.createOrphanKeyConcepts.mockResolvedValue(undefined);
        keyConceptRepository.updateKeyConceptDescriptions.mockResolvedValue(undefined);
        atomicFactService.createAtomicFact.mockResolvedValue(undefined);
        keyConceptService.addKeyConceptRelationships.mockResolvedValue(undefined);
        clsService.get.mockReturnValue(TEST_IDS.companyId);
        await service.generateGraph({
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          chunkId: TEST_IDS.chunkId,
          id: TEST_IDS.contentId,
          type,
          finalise: false,
        });
      };

      it("an excluded label writes no shared description but keeps its own graph", async () => {
        await generate("PrivateNote");

        expect(keyConceptRepository.updateKeyConceptDescriptions).not.toHaveBeenCalled();
        expect(keyConceptRepository.createOrphanKeyConcepts).toHaveBeenCalledTimes(1);
        expect(atomicFactService.createAtomicFact).toHaveBeenCalledTimes(2);
        expect(keyConceptService.addKeyConceptRelationships).toHaveBeenCalledTimes(1);
      });

      it("recognises the excluded label from its JSON:API type", async () => {
        modelRegistry.register({
          type: "private-notes",
          endpoint: "private-notes",
          nodeName: "privateNote",
          labelName: "PrivateNote",
          entity: undefined,
          mapper: undefined,
        } as any);

        await generate("private-notes");

        expect(atomicFactService.createAtomicFact).toHaveBeenCalledTimes(2);
        expect(keyConceptRepository.updateKeyConceptDescriptions).not.toHaveBeenCalled();
      });

      it("any other label writes its descriptions", async () => {
        await generate("content");

        expect(keyConceptRepository.updateKeyConceptDescriptions).toHaveBeenCalledWith({
          descriptions: mockChunkAnalysis.keyConceptDescriptions,
        });
      });
    });

    it("generateGraph enqueues finalisation through enqueueContentFinalisation", async () => {
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      const finalise = vi.spyOn(service, "enqueueContentFinalisation");

      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
      });

      expect(finalise).toHaveBeenCalledTimes(1);
      expect(finalise).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        type: "content",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });
      expect(mockQueue.add).toHaveBeenCalledWith(
        "process-content",
        {
          id: TEST_IDS.contentId,
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          runToken: expect.any(String),
        },
        { jobId: expect.any(String) },
      );
    });

    it("re-arms the finalisation run once the chunk is InProgress, and forwards the language", async () => {
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      const finalise = vi.spyOn(service, "enqueueContentFinalisation");

      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
        language: "fr",
      });

      expect(chunkRepository.clearFinalisationRun).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "content",
      });
      const inProgressOrder = chunkRepository.updateStatus.mock.invocationCallOrder[0];
      expect(chunkRepository.updateStatus.mock.calls[0][0]).toEqual({
        id: TEST_IDS.chunkId,
        aiStatus: AiStatus.InProgress,
      });
      expect(inProgressOrder).toBeLessThan(chunkRepository.clearFinalisationRun.mock.invocationCallOrder[0]);
      expect(finalise).toHaveBeenCalledWith(expect.objectContaining({ language: "fr" }));
    });

    it("generateGraph with finalise false graphs the chunk and queues no finalisation", async () => {
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      const finalise = vi.spyOn(service, "enqueueContentFinalisation");

      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: TEST_IDS.contentId,
        type: "content",
        finalise: false,
      });

      expect(chunkRepository.updateStatus).toHaveBeenCalledWith({ id: TEST_IDS.chunkId, aiStatus: AiStatus.Completed });
      expect(finalise).not.toHaveBeenCalled();
      expect(chunkRepository.clearFinalisationRun).not.toHaveBeenCalled();
      expect(mockQueue.add).not.toHaveBeenCalled();
    });

    it("should throw error when queue is not found", async () => {
      // Arrange
      const mockChunk = { id: TEST_IDS.chunkId, content: "Test content" } as Chunk;
      chunkRepository.findChunkById.mockResolvedValue(mockChunk);
      chunkRepository.updateStatus.mockResolvedValue(undefined);
      graphCreatorService.generateGraph.mockResolvedValue(mockChunkAnalysis);
      keyConceptRepository.createOrphanKeyConcepts.mockResolvedValue(undefined);
      keyConceptRepository.updateKeyConceptDescriptions.mockResolvedValue(undefined);
      atomicFactService.createAtomicFact.mockResolvedValue(undefined);
      keyConceptService.addKeyConceptRelationships.mockResolvedValue(undefined);
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      moduleRef.get.mockReturnValue(null);

      // Act & Assert
      await expect(
        service.generateGraph({
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          chunkId: TEST_IDS.chunkId,
          id: TEST_IDS.contentId,
          type: "unknown",
        }),
      ).rejects.toThrow(/No queue found for type unknown/);
    });
  });

  describe("enqueueContentFinalisation", () => {
    it("queues the content type's process job on that type's queue, with the run token as jobId", async () => {
      await service.enqueueContentFinalisation({
        id: TEST_IDS.contentId,
        type: "content",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });

      expect(moduleRef.get).toHaveBeenCalledWith(getQueueToken("content"), { strict: false });
      expect(mockQueue.add).toHaveBeenCalledWith(
        "process-content",
        {
          id: TEST_IDS.contentId,
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          runToken: expect.any(String),
        },
        { jobId: expect.any(String) },
      );
    });

    it("claims the run before adding the job, and the job carries the run token and the language", async () => {
      await service.enqueueContentFinalisation({
        id: TEST_IDS.contentId,
        type: "content",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        language: "fr",
      });

      const [claim] = chunkRepository.claimFinalisationRun.mock.calls[0];
      expect(claim).toEqual({ id: TEST_IDS.contentId, nodeType: "content", runToken: expect.any(String) });
      expect(mockQueue.add).toHaveBeenCalledWith(
        "process-content",
        {
          id: TEST_IDS.contentId,
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
          language: "fr",
          runToken: claim.runToken,
        },
        { jobId: claim.runToken },
      );
      expect(chunkRepository.claimFinalisationRun.mock.invocationCallOrder[0]).toBeLessThan(
        mockQueue.add.mock.invocationCallOrder[0],
      );
    });

    it("adds no job when the claim is lost (chunks still pending, or a run already holds the node)", async () => {
      chunkRepository.claimFinalisationRun.mockResolvedValue(false);

      await service.enqueueContentFinalisation({
        id: TEST_IDS.contentId,
        type: "content",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });

      expect(mockQueue.add).not.toHaveBeenCalled();
      expect(chunkRepository.releaseFinalisationRun).not.toHaveBeenCalled();
    });

    it("gives the claim back and rethrows when the job cannot be added", async () => {
      mockQueue.add.mockRejectedValue(new Error("redis down"));

      await expect(
        service.enqueueContentFinalisation({
          id: TEST_IDS.contentId,
          type: "content",
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
        }),
      ).rejects.toThrow("redis down");

      const [claim] = chunkRepository.claimFinalisationRun.mock.calls[0];
      expect(chunkRepository.releaseFinalisationRun).toHaveBeenCalledWith({
        id: TEST_IDS.contentId,
        nodeType: "content",
        runToken: claim.runToken,
      });
    });

    it("throws when no job name is registered for the content type", async () => {
      await expect(
        service.enqueueContentFinalisation({
          id: TEST_IDS.contentId,
          type: "Missing",
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
        }),
      ).rejects.toThrow(/No job name registered for content type "Missing"/);
      expect(mockQueue.add).not.toHaveBeenCalled();
      expect(chunkRepository.claimFinalisationRun).not.toHaveBeenCalled();
    });
  });

  describe("sweepStaleFinalisationRuns", () => {
    const NOW = new Date("2026-11-28T12:00:00.000Z");

    it("selects stale runs only for content types with a finalisation job, with both thresholds", async () => {
      await service.sweepStaleFinalisationRuns({ now: NOW });

      expect(chunkRepository.findStaleFinalisationRuns).toHaveBeenCalledTimes(1);
      expect(chunkRepository.findStaleFinalisationRuns).toHaveBeenCalledWith({
        nodeType: "Content",
        tokenStaleBefore: "2026-11-28T11:45:00.000Z",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });
    });

    it("closes a run whose job is gone from the queue", async () => {
      chunkRepository.findStaleFinalisationRuns.mockResolvedValue([{ id: "n-1", runToken: "t-1" }]);

      await expect(service.sweepStaleFinalisationRuns({ now: NOW })).resolves.toEqual({ closed: 1 });

      expect(mockQueue.getJob).toHaveBeenCalledWith("t-1");
      expect(chunkRepository.closeFinalisationRun).toHaveBeenCalledWith({
        id: "n-1",
        nodeType: "Content",
        runToken: "t-1",
        untokenedStaleBefore: "2026-11-28T10:00:00.000Z",
      });
    });

    it("closes a run whose job ended failed or completed without closing it", async () => {
      chunkRepository.findStaleFinalisationRuns.mockResolvedValue([
        { id: "n-1", runToken: "t-1" },
        { id: "n-2", runToken: "t-2" },
      ]);
      mockQueue.getJob
        .mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue("failed") })
        .mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue("completed") });

      await expect(service.sweepStaleFinalisationRuns({ now: NOW })).resolves.toEqual({ closed: 2 });
    });

    it.each(["waiting", "active", "delayed", "prioritized", "waiting-children"])(
      "leaves a run whose job is still %s",
      async (state) => {
        chunkRepository.findStaleFinalisationRuns.mockResolvedValue([{ id: "n-1", runToken: "t-1" }]);
        mockQueue.getJob.mockResolvedValue({ getState: vi.fn().mockResolvedValue(state) });

        await expect(service.sweepStaleFinalisationRuns({ now: NOW })).resolves.toEqual({ closed: 0 });
        expect(chunkRepository.closeFinalisationRun).not.toHaveBeenCalled();
      },
    );

    it("closes open content with no run token without asking the queue", async () => {
      chunkRepository.findStaleFinalisationRuns.mockResolvedValue([{ id: "n-1", runToken: null }]);

      await expect(service.sweepStaleFinalisationRuns({ now: NOW })).resolves.toEqual({ closed: 1 });

      expect(mockQueue.getJob).not.toHaveBeenCalled();
      expect(chunkRepository.closeFinalisationRun).toHaveBeenCalledWith(
        expect.objectContaining({ id: "n-1", runToken: null }),
      );
    });

    it("does not count a run the close re-check left alone", async () => {
      chunkRepository.findStaleFinalisationRuns.mockResolvedValue([{ id: "n-1", runToken: null }]);
      chunkRepository.closeFinalisationRun.mockResolvedValue(false);

      await expect(service.sweepStaleFinalisationRuns({ now: NOW })).resolves.toEqual({ closed: 0 });
    });

    it("logs one node's failure and still closes the next", async () => {
      chunkRepository.findStaleFinalisationRuns.mockResolvedValue([
        { id: "n-1", runToken: null },
        { id: "n-2", runToken: null },
      ]);
      chunkRepository.closeFinalisationRun.mockRejectedValueOnce(new Error("lock timeout"));

      await expect(service.sweepStaleFinalisationRuns({ now: NOW })).resolves.toEqual({ closed: 1 });
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Content n-1 failed: lock timeout"));
    });
  });

  describe("enqueueChunkProcessing", () => {
    it("adds one process_chunk job per chunk id on the chunk queue", async () => {
      await service.enqueueChunkProcessing({
        chunkIds: ["ch-1", "ch-2"],
        id: TEST_IDS.contentId,
        type: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });

      expect(moduleRef.get).toHaveBeenCalledWith(getQueueToken(QueueId.CHUNK), { strict: false });
      expect(mockQueue.add).toHaveBeenCalledTimes(2);
      expect(mockQueue.add).toHaveBeenNthCalledWith(1, "process_chunk", {
        chunkId: "ch-1",
        contentId: TEST_IDS.contentId,
        contentType: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });
      expect(mockQueue.add).toHaveBeenNthCalledWith(2, "process_chunk", {
        chunkId: "ch-2",
        contentId: TEST_IDS.contentId,
        contentType: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });
    });

    it("carries finalise: false in each job when asked", async () => {
      await service.enqueueChunkProcessing({
        chunkIds: ["ch-1"],
        id: TEST_IDS.contentId,
        type: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        finalise: false,
      });

      expect(mockQueue.add).toHaveBeenCalledWith("process_chunk", {
        chunkId: "ch-1",
        contentId: TEST_IDS.contentId,
        contentType: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        finalise: false,
      });
    });

    it("carries the content language in each job when given", async () => {
      await service.enqueueChunkProcessing({
        chunkIds: ["ch-1"],
        id: TEST_IDS.contentId,
        type: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        language: "es",
      });

      expect(mockQueue.add).toHaveBeenCalledWith("process_chunk", expect.objectContaining({ language: "es" }));
    });

    it("adds nothing for an empty list", async () => {
      await service.enqueueChunkProcessing({
        chunkIds: [],
        id: TEST_IDS.contentId,
        type: "ScopedItem",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });
      expect(mockQueue.add).not.toHaveBeenCalled();
    });
  });

  // chunkQueues.queueByContentType: an app may name the queue of a content type
  // instead of relying on the lower-cased label.
  describe("selectQueue with chunkQueues.queueByContentType", () => {
    let mappedService: ChunkService;
    let mappedModuleRef: { get: ReturnType<typeof vi.fn> };
    let mappedQueue: { add: ReturnType<typeof vi.fn>; getJob: ReturnType<typeof vi.fn> };
    let mappedChunkRepository: ReturnType<typeof createMockChunkRepository>;

    beforeEach(async () => {
      mappedQueue = { add: vi.fn(), getJob: vi.fn().mockResolvedValue(undefined) };
      mappedModuleRef = { get: vi.fn().mockReturnValue(mappedQueue) };
      mappedChunkRepository = createMockChunkRepository();

      const mappedConfigService = {
        get: vi.fn((key: string) => {
          if (key === "contentTypes") return { types: ["Email"] };
          if (key === "chunkQueues") return { queueIds: [], queueByContentType: { Email: "email-content" } };
          return {
            process: { Email: "process_email", content: "process-content" },
            notifications: {},
          };
        }),
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          ChunkService,
          { provide: AppLoggingService, useValue: createMockLogger() },
          { provide: TracingService, useValue: createMockTracer() },
          { provide: ClsService, useValue: createMockClsService() },
          { provide: JsonApiService, useValue: createMockJsonApiService() },
          { provide: ChunkRepository, useValue: mappedChunkRepository },
          { provide: AtomicFactService, useValue: createMockAtomicFactService() },
          { provide: KeyConceptService, useValue: createMockKeyConceptService() },
          { provide: GraphCreatorService, useValue: createMockGraphCreatorService() },
          { provide: KeyConceptRepository, useValue: createMockKeyConceptRepository() },
          { provide: ModuleRef, useValue: mappedModuleRef },
          { provide: ConfigService, useValue: mappedConfigService },
        ],
      }).compile();

      mappedService = module.get<ChunkService>(ChunkService);
    });

    it("selectQueue uses the mapped queue id for a mapped content type", async () => {
      await mappedService.enqueueContentFinalisation({
        id: TEST_IDS.contentId,
        type: "Email",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });

      expect(mappedModuleRef.get).toHaveBeenCalledWith(getQueueToken("email-content"), { strict: false });
      expect(mappedModuleRef.get).not.toHaveBeenCalledWith(getQueueToken("email"), { strict: false });
      expect(mappedQueue.add).toHaveBeenCalledWith("process_email", expect.any(Object), {
        jobId: expect.any(String),
      });
    });

    it("selectQueue falls back to the lower-cased label for an unmapped type", async () => {
      await mappedService.enqueueContentFinalisation({
        id: TEST_IDS.contentId,
        type: "content",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });

      expect(mappedModuleRef.get).toHaveBeenCalledWith(getQueueToken("content"), { strict: false });
    });

    it("the finalisation sweep looks a mapped type up in its mapped queue", async () => {
      mappedChunkRepository.findStaleFinalisationRuns.mockResolvedValue([{ id: "n-1", runToken: "t-1" }]);

      await expect(
        mappedService.sweepStaleFinalisationRuns({ now: new Date("2026-11-28T12:00:00.000Z") }),
      ).resolves.toEqual({ closed: 1 });

      expect(mappedModuleRef.get).toHaveBeenCalledWith(getQueueToken("email-content"), { strict: false });
      expect(mappedQueue.getJob).toHaveBeenCalledWith("t-1");
    });

    it("the chunk queue lookup is unchanged when the map has no chunk entry", async () => {
      await mappedService.enqueueChunkProcessing({
        chunkIds: ["ch-1"],
        id: TEST_IDS.contentId,
        type: "Email",
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
      });

      expect(mappedModuleRef.get).toHaveBeenCalledWith(getQueueToken(QueueId.CHUNK), { strict: false });
    });

    it("names the map in the error when a mapped queue is not registered", async () => {
      mappedModuleRef.get.mockReturnValue(null);

      await expect(
        mappedService.enqueueContentFinalisation({
          id: TEST_IDS.contentId,
          type: "Email",
          companyId: TEST_IDS.companyId,
          userId: TEST_IDS.userId,
        }),
      ).rejects.toThrow(/Ensure queue "email-content" is registered.*chunkQueues\.queueByContentType/);
    });
  });

  // Cost attribution: the batched re-embedding of a document's chunks is billed
  // against the parent node (id/nodeType), so the upload path is fully measured.
  describe("propagateAndEmbedDates", () => {
    it("attributes the batched embedding to the parent node", async () => {
      // Arrange
      chunkRepository.findChunks.mockResolvedValue([
        { id: "chunk-1", content: "First chunk", dates: [] },
        { id: "chunk-2", content: "Second chunk", dates: [] },
      ] as Chunk[]);
      chunkRepository.findParentName.mockResolvedValue("Atto di citazione");
      chunkRepository.enrichContentAndEmbedBatch.mockResolvedValue(undefined);

      // Act
      await service.propagateAndEmbedDates({ id: "doc-1", nodeType: "Document" });

      // Assert
      expect(chunkRepository.enrichContentAndEmbedBatch).toHaveBeenCalledWith(
        expect.arrayContaining([expect.objectContaining({ chunkId: "chunk-1" })]),
        { relationshipId: "doc-1", relationshipType: "Document" },
      );
    });
  });

  // Embedding cost attribution (Task 8). Ingestion embeddings are billed to the
  // entity being ingested; `relationshipType` is always the Neo4j LABEL, which
  // is what a TokenUsage record's USED_FOR edge is matched on.
  describe("embedding cost attribution", () => {
    beforeEach(() => {
      modelRegistry.register({ nodeName: "content", labelName: "Content", type: "contents" } as never);
      modelRegistry.register({ nodeName: "tutorial", labelName: "Tutorial", type: "tutorials" } as never);
    });

    it("bills key-concept embeddings to the entity being ingested", async () => {
      chunkRepository.findChunkById.mockResolvedValue({ id: TEST_IDS.chunkId, content: "Test content" } as Chunk);
      graphCreatorService.generateGraph.mockResolvedValue({
        atomicFacts: [{ content: "Fact 1", keyConcepts: ["concept1"] }],
        keyConceptsRelationships: [],
        keyConceptDescriptions: [],
        dates: [],
        tokens: { input: 0, output: 0 },
      });
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      mockQueue.add.mockResolvedValue(undefined);

      await service.generateGraph({
        companyId: TEST_IDS.companyId,
        userId: TEST_IDS.userId,
        chunkId: TEST_IDS.chunkId,
        id: "content-1",
        // The job registry documents `type` as the Neo4j label (PascalCase);
        // "Content" is the only label the mocked jobNames config registers.
        type: "Content",
      });

      const attribution = { relationshipId: "content-1", relationshipType: "Content" };
      expect(keyConceptRepository.createOrphanKeyConcepts).toHaveBeenCalledWith(
        expect.objectContaining({ attribution }),
      );
      expect(atomicFactService.createAtomicFact).toHaveBeenCalledWith(expect.objectContaining({ attribution }));
    });

    it("bills the whole re-embed batch to the document's parent entity", async () => {
      chunkRepository.findChunks.mockResolvedValue([
        { id: "c1", content: "one", dates: [] },
        { id: "c2", content: "two", dates: [] },
      ] as Chunk[]);
      chunkRepository.findParentName.mockResolvedValue("Bartender");

      await service.propagateAndEmbedDates({ id: "tutorial-1", nodeType: "Tutorial" });

      expect(chunkRepository.enrichContentAndEmbedBatch).toHaveBeenCalledTimes(1);
      expect(chunkRepository.enrichContentAndEmbedBatch).toHaveBeenCalledWith(expect.any(Array), {
        relationshipId: "tutorial-1",
        relationshipType: "Tutorial",
      });
    });
  });
});

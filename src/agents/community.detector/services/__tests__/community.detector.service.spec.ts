import { vi, describe, it, expect, beforeEach, afterEach, Mocked, MockedObject } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { CommunityDetectorService } from "../community.detector.service";
import { Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { AppLoggingService } from "../../../../core/logging/services/logging.service";
import { CommunityRepository } from "../../../../foundations/community/repositories/community.repository";
import { ClsService } from "nestjs-cls";
import { CommunityScopeFilterInterface } from "../../../../common/tokens";
import { contentReadRuleRegistry } from "../../../../common/registries/content-read-rule.registry";
import { ScopePredicateSource } from "../../../../common/repositories/scope-predicate.source";
import { GraphCatalogService } from "../../../graph/services/graph.catalog.service";
import { CommunityLayerService } from "../../../../foundations/community/services/community-layer.service";

// NOTE: CommunitySummariserService import REMOVED - no longer a dependency

describe("CommunityDetectorService", () => {
  let service: CommunityDetectorService;
  let neo4jService: MockedObject<Neo4jService>;
  let logger: MockedObject<AppLoggingService>;
  let communityRepository: MockedObject<CommunityRepository>;
  let layer: Mocked<CommunityLayerService>;

  const TEST_IDS = {
    companyId: "550e8400-e29b-41d4-a716-446655440000",
    communityId: "660e8400-e29b-41d4-a716-446655440001",
    keyConceptId: "770e8400-e29b-41d4-a716-446655440002",
    contentId: "880e8400-e29b-41d4-a716-446655440003",
  };

  const createMockNeo4jService = () => ({
    initQuery: vi.fn().mockReturnValue({ query: "", queryParams: {} }),
    read: vi.fn(),
    writeOne: vi.fn(),
    readOne: vi.fn(),
    readMany: vi.fn(),
    readScalars: vi.fn(),
  });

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

  const createMockCommunityRepository = () => ({
    deleteAllCommunities: vi.fn(),
    createCommunity: vi.fn(),
    updateCommunityMembers: vi.fn(),
    setParentCommunity: vi.fn(),
    markAsStale: vi.fn(),
    findCommunitiesByKeyConcept: vi.fn(),
    findOrphanKeyConceptsForContent: vi.fn(),
    findCommunitiesByRelatedKeyConcepts: vi.fn(),
    addMemberToCommunity: vi.fn(),
    findById: vi.fn(),
    countByLevel: vi.fn(),
    deleteCommunitiesForScope: vi.fn(),
    findLayerRootIds: vi.fn().mockResolvedValue([]),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    const mockNeo4jService = createMockNeo4jService();
    const mockLogger = createMockLogger();
    const mockCommunityRepository = createMockCommunityRepository();
    layer = {
      current: vi.fn().mockReturnValue(undefined),
      ready: vi.fn(async () => layer.current()),
    } as unknown as Mocked<CommunityLayerService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityDetectorService,
        { provide: Neo4jService, useValue: mockNeo4jService },
        { provide: AppLoggingService, useValue: mockLogger },
        { provide: CommunityRepository, useValue: mockCommunityRepository },
        { provide: ClsService, useValue: { get: vi.fn().mockReturnValue(TEST_IDS.companyId) } },
        { provide: CommunityLayerService, useValue: layer },
      ],
    }).compile();

    service = module.get<CommunityDetectorService>(CommunityDetectorService);
    neo4jService = module.get(Neo4jService) as MockedObject<Neo4jService>;
    logger = module.get(AppLoggingService) as MockedObject<AppLoggingService>;
    communityRepository = module.get(CommunityRepository) as MockedObject<CommunityRepository>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("assignKeyConceptsToCommunities", () => {
    it("should assign orphan KeyConcepts to communities with highest affinity", async () => {
      const orphanIds = ["kc1", "kc2"];
      const relatedCommunities1 = [
        { communityId: TEST_IDS.communityId, totalWeight: 5.0, memberCount: 10, relationshipCount: 3 },
      ];
      const relatedCommunities2 = [{ communityId: "comm2", totalWeight: 3.0, memberCount: 8, relationshipCount: 2 }];

      communityRepository.findOrphanKeyConceptsForContent.mockResolvedValue(orphanIds);
      communityRepository.findCommunitiesByRelatedKeyConcepts
        .mockResolvedValueOnce(relatedCommunities1)
        .mockResolvedValueOnce(relatedCommunities2);
      communityRepository.addMemberToCommunity.mockResolvedValue(undefined);
      communityRepository.markAsStale.mockResolvedValue(undefined);

      await service.assignKeyConceptsToCommunities(TEST_IDS.contentId, "Content");

      expect(communityRepository.addMemberToCommunity).toHaveBeenCalledWith(TEST_IDS.communityId, "kc1");
      expect(communityRepository.addMemberToCommunity).toHaveBeenCalledWith("comm2", "kc2");
      expect(communityRepository.markAsStale).toHaveBeenCalledWith([TEST_IDS.communityId, "comm2"]);
    });

    it("should not assign KeyConcepts with no related communities", async () => {
      const orphanIds = ["kc1"];
      communityRepository.findOrphanKeyConceptsForContent.mockResolvedValue(orphanIds);
      communityRepository.findCommunitiesByRelatedKeyConcepts.mockResolvedValue([]);

      await service.assignKeyConceptsToCommunities(TEST_IDS.contentId, "Content");

      expect(communityRepository.addMemberToCommunity).not.toHaveBeenCalled();
      expect(communityRepository.markAsStale).not.toHaveBeenCalled();
    });

    it("should call markAsStale once with unique affected community IDs", async () => {
      const orphanIds = ["kc1", "kc2"];
      const relatedCommunities = [
        { communityId: TEST_IDS.communityId, totalWeight: 5.0, memberCount: 10, relationshipCount: 3 },
      ];

      communityRepository.findOrphanKeyConceptsForContent.mockResolvedValue(orphanIds);
      communityRepository.findCommunitiesByRelatedKeyConcepts.mockResolvedValue(relatedCommunities);
      communityRepository.addMemberToCommunity.mockResolvedValue(undefined);
      communityRepository.markAsStale.mockResolvedValue(undefined);

      await service.assignKeyConceptsToCommunities(TEST_IDS.contentId, "Content");

      expect(communityRepository.markAsStale).toHaveBeenCalledTimes(1);
      expect(communityRepository.markAsStale).toHaveBeenCalledWith([TEST_IDS.communityId]);
    });
  });

  describe("detectAndAssignCommunities", () => {
    it("should call detectCommunities() when countByLevel returns empty array (no communities)", async () => {
      communityRepository.countByLevel.mockResolvedValue([]);
      neo4jService.read.mockResolvedValue({ records: [] });

      await service.detectAndAssignCommunities(TEST_IDS.contentId, "Article");

      expect(communityRepository.deleteAllCommunities).toHaveBeenCalled();
      expect(communityRepository.findOrphanKeyConceptsForContent).not.toHaveBeenCalled();
    });

    it("should call assignKeyConceptsToCommunities() when communities exist", async () => {
      communityRepository.countByLevel.mockResolvedValue([{ level: 0, count: 5 }]);
      communityRepository.findOrphanKeyConceptsForContent.mockResolvedValue([]);

      await service.detectAndAssignCommunities(TEST_IDS.contentId, "Article");

      expect(communityRepository.findOrphanKeyConceptsForContent).toHaveBeenCalledWith(TEST_IDS.contentId, "Article");
      expect(communityRepository.deleteAllCommunities).not.toHaveBeenCalled();
    });
  });
  describe("scope filter (COMMUNITY_SCOPE_FILTER seam)", () => {
    const ROOT_A = { id: "root-a", type: "scope-roots", label: "ScopeRoot" };
    const ROOT_B = { id: "root-b", type: "scope-roots", label: "ScopeRoot" };

    let filter: { canGroup: ReturnType<typeof vi.fn> };
    let filtered: CommunityDetectorService;
    let detectAtLevel: ReturnType<typeof vi.spyOn>;

    const catalog = {
      getAllEntities: vi.fn(() => [
        {
          type: "scope-roots",
          labelName: "ScopeRoot",
          scope: { path: [], rootType: "scope-roots", rootLabel: "ScopeRoot" },
        },
      ]),
    } as unknown as GraphCatalogService;
    const scopePredicates = {
      build: vi.fn(() => ({ cypher: "data.id = $agentScopeId", params: { agentScopeId: "x" } })),
    } as unknown as ScopePredicateSource;
    const cls = { get: vi.fn().mockReturnValue(TEST_IDS.companyId) } as unknown as ClsService;

    beforeEach(() => {
      layer.current.mockReturnValue({ type: "scope-roots", labelName: "ScopeRoot", nodeName: "scopeRoot" });
      // Accepts ROOT_A and the company-wide partition; rejects every other root.
      filter = {
        canGroup: vi.fn(async (params: { scope?: { id: string } }) => !params.scope || params.scope.id === ROOT_A.id),
      };
      filtered = new CommunityDetectorService(
        neo4jService as unknown as Neo4jService,
        logger as unknown as AppLoggingService,
        communityRepository as unknown as CommunityRepository,
        cls,
        layer,
        catalog,
        scopePredicates,
        filter as unknown as CommunityScopeFilterInterface,
      );
      neo4jService.read.mockImplementation(async (query: string) => {
        if (query.includes("gds.version")) return { records: [{ get: () => "2.0" }] };
        if (query.includes("count(DISTINCT kc)")) return { records: [{ get: () => 5 }] };
        return { records: [] };
      });
      communityRepository.findLayerRootIds.mockResolvedValue([ROOT_A.id, ROOT_B.id]);
      detectAtLevel = vi.spyOn(filtered as any, "detectCommunitiesAtLevel").mockResolvedValue([]);
    });

    it("detectCommunities skips scope roots the filter rejects", async () => {
      await filtered.detectCommunities();

      expect(filter.canGroup).toHaveBeenCalledWith({
        companyId: TEST_IDS.companyId,
        scope: { id: ROOT_B.id, type: ROOT_B.type },
      });
      expect(detectAtLevel).toHaveBeenCalledTimes(1);
      expect(detectAtLevel).toHaveBeenCalledWith(1.0, 0, ROOT_A);
      // A rejected root keeps its communities: filtering a root out never deletes graph data.
      expect(communityRepository.deleteAllCommunities).not.toHaveBeenCalled();
      expect(communityRepository.deleteCommunitiesForScope).toHaveBeenCalledTimes(1);
      expect(communityRepository.deleteCommunitiesForScope).toHaveBeenCalledWith({ scope: ROOT_A });
    });

    it("detectCommunities does not fall back to company-wide when every root is rejected", async () => {
      filter.canGroup.mockResolvedValue(false);

      await filtered.detectCommunities();

      expect(detectAtLevel).not.toHaveBeenCalled();
      expect(communityRepository.deleteAllCommunities).not.toHaveBeenCalled();
    });

    describe("with no scope roots at all", () => {
      let unpartitioned: CommunityDetectorService;
      let detectAtLevelUnpartitioned: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        layer.current.mockReturnValue(undefined);
        // No catalog: no scope roots, so detection uses the company-wide partition.
        unpartitioned = new CommunityDetectorService(
          neo4jService as unknown as Neo4jService,
          logger as unknown as AppLoggingService,
          communityRepository as unknown as CommunityRepository,
          cls,
          layer,
          undefined,
          undefined,
          filter as unknown as CommunityScopeFilterInterface,
        );
        detectAtLevelUnpartitioned = vi.spyOn(unpartitioned as any, "detectCommunitiesAtLevel").mockResolvedValue([]);
      });

      it("runs the company-wide partition when the filter accepts the company", async () => {
        await unpartitioned.detectCommunities();

        expect(filter.canGroup).toHaveBeenCalledWith({ companyId: TEST_IDS.companyId });
        expect(communityRepository.deleteAllCommunities).toHaveBeenCalledTimes(1);
        expect(detectAtLevelUnpartitioned).toHaveBeenCalledWith(1.0, 0, undefined);
      });

      it("does nothing when the filter rejects the company", async () => {
        filter.canGroup.mockResolvedValue(false);

        await unpartitioned.detectCommunities();

        expect(communityRepository.deleteAllCommunities).not.toHaveBeenCalled();
        expect(detectAtLevelUnpartitioned).not.toHaveBeenCalled();
      });
    });

    it("detectAndAssignCommunities does nothing for content whose scope root the filter rejects", async () => {
      vi.spyOn(filtered as any, "resolveScopeRootForContent").mockResolvedValue(ROOT_B);
      communityRepository.countByLevel.mockResolvedValue([]);

      await filtered.detectAndAssignCommunities(TEST_IDS.contentId, "ScopedItem");

      expect(communityRepository.countByLevel).not.toHaveBeenCalled();
      expect(communityRepository.findOrphanKeyConceptsForContent).not.toHaveBeenCalled();
      expect(detectAtLevel).not.toHaveBeenCalled();
    });

    it("detectAndAssignCommunities follows the company for content with no scope root", async () => {
      vi.spyOn(filtered as any, "resolveScopeRootForContent").mockResolvedValue(undefined);
      filter.canGroup.mockResolvedValue(false);

      await filtered.detectAndAssignCommunities(TEST_IDS.contentId, "Note");

      expect(filter.canGroup).toHaveBeenCalledWith({ companyId: TEST_IDS.companyId });
      expect(communityRepository.countByLevel).not.toHaveBeenCalled();
    });

    it("detectAndAssignCommunities proceeds for content under an accepted root", async () => {
      vi.spyOn(filtered as any, "resolveScopeRootForContent").mockResolvedValue(ROOT_A);
      communityRepository.countByLevel.mockResolvedValue([{ level: 0, count: 2 }]);
      communityRepository.findOrphanKeyConceptsForContent.mockResolvedValue([]);

      await filtered.detectAndAssignCommunities(TEST_IDS.contentId, "ScopedItem");

      expect(communityRepository.findOrphanKeyConceptsForContent).toHaveBeenCalledWith(
        TEST_IDS.contentId,
        "ScopedItem",
      );
    });

    it("detectCommunitiesForScope deletes and rebuilds only that partition", async () => {
      await filtered.detectCommunitiesForScope({ scope: ROOT_B });

      expect(communityRepository.deleteCommunitiesForScope).toHaveBeenCalledTimes(1);
      expect(communityRepository.deleteCommunitiesForScope).toHaveBeenCalledWith({ scope: ROOT_B });
      expect(communityRepository.deleteAllCommunities).not.toHaveBeenCalled();
      expect(detectAtLevel).toHaveBeenCalledTimes(1);
      expect(detectAtLevel).toHaveBeenCalledWith(1.0, 0, ROOT_B);
    });
  });
  describe("community layer (CommunityLayerService)", () => {
    const PROJECT_LAYER = { type: "projects", labelName: "Project", nodeName: "project" };
    const catalog = {
      getAllEntities: vi.fn(() => [
        { type: "projects", labelName: "Project", scope: { path: [], rootType: "projects", rootLabel: "Project" } },
        {
          type: "proceedings",
          labelName: "Proceeding",
          scope: { path: [], rootType: "proceedings", rootLabel: "Proceeding" },
        },
        {
          type: "contacts",
          labelName: "Contact",
          scope: {
            rootType: "projects",
            rootLabel: "Project",
            path: [
              {
                key: "",
                dtoKey: "",
                cypherLabel: "PARTY_TO",
                cypherDirection: "out",
                targetLabel: "Project",
                targetType: "projects",
                inline: true,
              },
            ],
            alternativePaths: [
              [
                {
                  key: "",
                  dtoKey: "",
                  cypherLabel: "MEMBER_CONTACT",
                  cypherDirection: "in",
                  targetLabel: "Membership",
                  targetType: "memberships",
                  inline: true,
                },
                {
                  key: "project",
                  dtoKey: "project",
                  cypherLabel: "MEMBER_OF",
                  cypherDirection: "out",
                  targetLabel: "Project",
                  targetType: "projects",
                },
              ],
            ],
          },
        },
      ]),
    } as unknown as GraphCatalogService;
    const scopePredicates = {
      build: vi.fn(() => ({ cypher: "data.id = $agentScopeId", params: { agentScopeId: "x" } })),
    } as unknown as ScopePredicateSource;
    const cls = { get: vi.fn().mockReturnValue(TEST_IDS.companyId) } as unknown as ClsService;

    let layered: CommunityDetectorService;

    beforeEach(() => {
      layered = new CommunityDetectorService(
        neo4jService as unknown as Neo4jService,
        logger as unknown as AppLoggingService,
        communityRepository as unknown as CommunityRepository,
        cls,
        layer,
        catalog,
        scopePredicates,
      );
      neo4jService.read.mockImplementation(async (query: string) => {
        if (query.includes("gds.version")) return { records: [{ get: () => "2.0" }] };
        if (query.includes("count(DISTINCT kc)")) return { records: [{ get: () => 5 }] };
        return { records: [] };
      });
      communityRepository.findLayerRootIds.mockResolvedValue(["proj-1"]);
    });

    it("detects one company-wide partition on the company layer", async () => {
      layer.current.mockReturnValue(undefined);
      vi.spyOn(layered as any, "projectGraph").mockResolvedValue(true);
      vi.spyOn(layered as any, "runLouvain").mockResolvedValue(
        new Map([
          ["kc1", 0],
          ["kc2", 0],
          ["kc3", 0],
        ]),
      );
      communityRepository.createCommunity.mockResolvedValue({ id: TEST_IDS.communityId } as any);

      await layered.detectCommunities();

      expect(communityRepository.findLayerRootIds).not.toHaveBeenCalled();
      expect(communityRepository.createCommunity).toHaveBeenCalledTimes(1);
      expect(communityRepository.createCommunity).toHaveBeenCalledWith(
        expect.objectContaining({ scopeRoot: undefined }),
      );
      expect(communityRepository.deleteCommunitiesForScope).not.toHaveBeenCalled();
    });

    it("detects one partition per root of the layer type only", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);
      const detectAtLevel = vi.spyOn(layered as any, "detectCommunitiesAtLevel").mockResolvedValue([]);

      await layered.detectCommunities();

      expect(communityRepository.findLayerRootIds).toHaveBeenCalledTimes(1);
      expect(detectAtLevel).toHaveBeenCalledTimes(1);
      expect(detectAtLevel).toHaveBeenCalledWith(1.0, 0, { id: "proj-1", type: "projects", label: "Project" });
    });

    it("falls back to a company-wide partition when the layer has no roots", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);
      neo4jService.read.mockImplementation(async (query: string) => {
        if (query.includes("gds.version")) return { records: [{ get: () => "2.0" }] };
        if (query.includes("count(DISTINCT kc)")) return { records: [{ get: () => 5 }] };
        return { records: [] };
      });
      communityRepository.findLayerRootIds.mockResolvedValue([]);
      const detectAtLevel = vi.spyOn(layered as any, "detectCommunitiesAtLevel").mockResolvedValue([]);

      await layered.detectCommunities();

      expect(detectAtLevel).toHaveBeenCalledTimes(1);
      expect(detectAtLevel).toHaveBeenCalledWith(1.0, 0, undefined);
    });

    it("assigns content to no root on the company layer", async () => {
      layer.current.mockReturnValue(undefined);

      const root = await (layered as any).resolveScopeRootForContent("proj-1", "Project");

      expect(root).toBeUndefined();
      expect(neo4jService.read).not.toHaveBeenCalled();
      expect(neo4jService.readScalars).not.toHaveBeenCalled();
    });

    it("assigns content to no root when its chain ends at a type other than the layer", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);

      const root = await (layered as any).resolveScopeRootForContent("proc-1", "Proceeding");

      expect(root).toBeUndefined();
    });

    it("assigns content to its root when the chain ends at the layer type", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);

      const root = await (layered as any).resolveScopeRootForContent("proj-1", "Project");

      expect(root).toEqual({ id: "proj-1", type: "projects", label: "Project" });
    });

    it("resolves the root through a later path when the first finds none", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);
      neo4jService.readScalars.mockImplementation(async (params: { query: string }) =>
        params.query.includes("MEMBER_CONTACT") ? ["proj-1"] : [],
      );

      const root = await (layered as any).resolveScopeRootForContent("contact-1", "Contact");

      expect(root).toEqual({ id: "proj-1", type: "projects", label: "Project" });
      expect(neo4jService.readScalars).toHaveBeenCalledTimes(2);
      expect(neo4jService.readScalars).toHaveBeenCalledWith(
        expect.objectContaining({ queryParams: { contentId: "contact-1" } }),
      );
    });

    it("stops at the first path that finds a root", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);
      neo4jService.readScalars.mockResolvedValue(["proj-1"]);

      const root = await (layered as any).resolveScopeRootForContent("contact-1", "Contact");

      expect(root).toEqual({ id: "proj-1", type: "projects", label: "Project" });
      expect(neo4jService.readScalars).toHaveBeenCalledTimes(1);
    });

    it("assigns content to no root when no path finds one", async () => {
      layer.current.mockReturnValue(PROJECT_LAYER);
      neo4jService.readScalars.mockResolvedValue([]);

      const root = await (layered as any).resolveScopeRootForContent("contact-1", "Contact");

      expect(root).toBeUndefined();
      expect(neo4jService.readScalars).toHaveBeenCalledTimes(2);
    });
  });

  /** A detector whose scope predicate for any root is `cypher`. */
  const withScopeSource = (cypher: string, scopeFilter?: CommunityScopeFilterInterface): CommunityDetectorService =>
    new CommunityDetectorService(
      neo4jService as unknown as Neo4jService,
      logger as unknown as AppLoggingService,
      communityRepository as unknown as CommunityRepository,
      { get: vi.fn().mockReturnValue(TEST_IDS.companyId) } as unknown as ClsService,
      layer,
      undefined,
      { build: () => ({ cypher, params: { agentScopeId: "x" } }) } as unknown as ScopePredicateSource,
      scopeFilter,
    );
  const SCOPE_ROOT = { id: "x", type: "scope-roots", label: "ScopeRoot" };

  // Whole texts, byte for byte: an application that registers no read rule keeps sending exactly these.
  describe("queries with no label excluded from communities", () => {
    beforeEach(() => neo4jService.read.mockResolvedValue({ records: [] }));

    it("countKeyConceptsForCompany is unchanged", async () => {
      await (service as any).countKeyConceptsForCompany();
      expect(neo4jService.read.mock.calls[0][0]).toBe(`
      MATCH (company)<-[:BELONGS_TO]-(data)-[:HAS_CHUNK]->()-[:HAS_ATOMIC_FACT]->()-[:HAS_KEY_CONCEPT]->(kc:KeyConcept)
      
      RETURN count(DISTINCT kc) AS count
    `);
    });

    it("projectGraph is unchanged for the whole company", async () => {
      await (service as any).projectGraph("g");
      expect(neo4jService.read.mock.calls[0][0]).toBe(`
      CALL gds.graph.project.cypher(
        $graphName,
        'MATCH (company:Company {id: $companyId})<-[:BELONGS_TO]-(data)-[:HAS_CHUNK]->()-[:HAS_ATOMIC_FACT]->()-[:HAS_KEY_CONCEPT]->(kc:KeyConcept)
         
         RETURN DISTINCT id(kc) AS id',
        'MATCH (kc1:KeyConcept)<-[:RELATES_TO]-(rel:KeyConceptRelationship)-[:RELATES_TO]->(kc2:KeyConcept)
         MATCH (rel)-[:BELONGS_TO]->(company:Company {id: $companyId})
         
         RETURN id(kc1) AS source, id(kc2) AS target, coalesce(rel.weight, 1.0) AS weight',
        { parameters: { companyId: $companyId }, validateRelationships: false }
      )
      YIELD graphName, nodeCount, relationshipCount
      RETURN graphName, nodeCount, relationshipCount
    `);
    });

    it("projectGraph is unchanged for a scope root", async () => {
      await (withScopeSource("data.id = $agentScopeId") as any).projectGraph("g", SCOPE_ROOT);
      expect(neo4jService.read.mock.calls[0][0]).toBe(`
      CALL gds.graph.project.cypher(
        $graphName,
        'MATCH (company:Company {id: $companyId})<-[:BELONGS_TO]-(data)-[:HAS_CHUNK]->()-[:HAS_ATOMIC_FACT]->()-[:HAS_KEY_CONCEPT]->(kc:KeyConcept)
         WHERE data.id = $agentScopeId
         RETURN DISTINCT id(kc) AS id',
        'MATCH (kc1:KeyConcept)<-[:RELATES_TO]-(rel:KeyConceptRelationship)-[:RELATES_TO]->(kc2:KeyConcept)
         MATCH (rel)-[:BELONGS_TO]->(company:Company {id: $companyId})
         WHERE EXISTS { MATCH (rel)-[:OCCURS_IN]->(:Chunk)<-[:HAS_CHUNK]-(data) WHERE data.id = $agentScopeId }
         RETURN id(kc1) AS source, id(kc2) AS target, coalesce(rel.weight, 1.0) AS weight',
        { parameters: { companyId: $companyId, agentScopeId: $agentScopeId }, validateRelationships: false }
      )
      YIELD graphName, nodeCount, relationshipCount
      RETURN graphName, nodeCount, relationshipCount
    `);
    });
  });

  describe("labels excluded from communities", () => {
    beforeEach(() =>
      contentReadRuleRegistry.register({ label: "PrivateNote", predicate: () => "true", excludeFromCommunities: true }),
    );
    afterEach(() => contentReadRuleRegistry.clear());
    beforeEach(() => neo4jService.read.mockResolvedValue({ records: [] }));

    const raw = (call = 0) => neo4jService.read.mock.calls[call][0] as string;
    const text = (call = 0) => raw(call).replace(/\s+/g, " ");

    it("counts only key concepts of included content", async () => {
      await (service as any).countKeyConceptsForCompany();
      expect(text()).toContain("->(kc:KeyConcept) WHERE NOT data:PrivateNote RETURN");

      neo4jService.initQuery.mockReturnValue({ query: "", queryParams: {} } as any);
      await (withScopeSource("data.id = $agentScopeId") as any).countKeyConceptsForCompany(SCOPE_ROOT);
      expect(text(1)).toContain("WHERE (data.id = $agentScopeId) AND NOT data:PrivateNote");
    });

    it("projects no node and no relationship that rests only on excluded content", async () => {
      await (service as any).projectGraph("g");
      expect(text()).toContain("WHERE NOT data:PrivateNote RETURN DISTINCT id(kc) AS id");
      expect(text()).toContain(
        "OR EXISTS { MATCH (rel)-[:OCCURS_IN]->(:Chunk)<-[:HAS_CHUNK]-(data)-[:BELONGS_TO]->(company) " +
          "WHERE NOT data:PrivateNote }) RETURN id(kc1)",
      );
    });

    it("a relationship with no chunk is still projected", async () => {
      await (service as any).projectGraph("g");
      expect(text()).toContain("WHERE (NOT EXISTS { MATCH (rel)-[:OCCURS_IN]->(:Chunk) } OR EXISTS {");
    });

    it("keeps the scope root and the exclusion together", async () => {
      await (withScopeSource("data.id = $agentScopeId") as any).projectGraph("g", SCOPE_ROOT);
      const [, nodeQuery, , relQuery] = text().split("'");
      for (const inner of [nodeQuery, relQuery])
        expect(inner).toContain("(data.id = $agentScopeId) AND NOT data:PrivateNote");
      expect(text()).not.toContain("NOT EXISTS");
    });

    it("keeps the projection inside its single-quoted literals", async () => {
      await (withScopeSource("data.id =\n $agentScopeId") as any).projectGraph("g", SCOPE_ROOT);
      expect(raw().split("'")).toHaveLength(5);
      expect(raw()).toContain("(data.id = $agentScopeId)");
    });

    it("detectAndAssignCommunities and assignKeyConceptsToCommunities do nothing for an excluded label", async () => {
      const canGroup = vi.fn(async () => true);
      const filtered = withScopeSource("true", { canGroup } as unknown as CommunityScopeFilterInterface);

      for (const detector of [service, filtered]) {
        await detector.detectAndAssignCommunities(TEST_IDS.contentId, "PrivateNote");
        await detector.assignKeyConceptsToCommunities(TEST_IDS.contentId, "PrivateNote");
      }

      expect(communityRepository.countByLevel).not.toHaveBeenCalled();
      expect(communityRepository.deleteAllCommunities).not.toHaveBeenCalled();
      expect(communityRepository.findOrphanKeyConceptsForContent).not.toHaveBeenCalled();
      expect(canGroup).not.toHaveBeenCalled();
    });

    it("another label is detected as before", async () => {
      communityRepository.countByLevel.mockResolvedValue([{ level: 0, count: 1 }]);
      communityRepository.findOrphanKeyConceptsForContent.mockResolvedValue([]);

      await service.detectAndAssignCommunities(TEST_IDS.contentId, "Article");

      expect(communityRepository.countByLevel).toHaveBeenCalledTimes(1);
    });
  });
});

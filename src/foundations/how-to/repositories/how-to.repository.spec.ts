import { vi, describe, it, expect, beforeEach, afterEach, Mocked } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { HttpException } from "@nestjs/common";
import { HowToRepository } from "./how-to.repository";
import { HowToDescriptor } from "../entities/how-to";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { AiStatus } from "../../../common/enums/ai.status";

describe("HowToRepository", () => {
  let repository: HowToRepository;
  let neo4jService: Mocked<Neo4jService>;
  let _securityService: Mocked<SecurityService>;
  let clsService: Mocked<ClsService>;

  const TEST_IDS = {
    howToId: "howto000-0001-4000-a000-0000000000001",
    companyId: "company0-0001-4000-a000-0000000000001",
    userId: "user0000-0001-4000-a000-0000000000001",
  };

  const MOCK_HOWTO = {
    id: TEST_IDS.howToId,
    name: "test-name",
    description: "test-description",
    pages: "test-pages",
    abstract: "test-abstract",
    tldr: "test-tldr",
    aiStatus: "test-aiStatus",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };

  beforeEach(async () => {
    const mockNeo4jService = {
      initQuery: vi.fn().mockReturnValue({
        query: "",
        queryParams: {},
      }),
      read: vi.fn(),
      readOne: vi.fn(),
      readMany: vi.fn(),
      writeOne: vi.fn(),
      validateExistingNodes: vi.fn(),
    };

    const mockSecurityService = {
      recordAccess: ({ label }: { label: string }) => `/*rbac:${label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: vi.fn().mockImplementation(({ validator }) => validator?.() ?? ""),
    };

    const mockClsService = {
      get: vi.fn(),
      set: vi.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HowToRepository,
        {
          provide: Neo4jService,
          useValue: mockNeo4jService,
        },
        {
          provide: SecurityService,
          useValue: mockSecurityService,
        },
        {
          provide: ClsService,
          useValue: mockClsService,
        },
      ],
    }).compile();

    repository = module.get<HowToRepository>(HowToRepository);
    neo4jService = module.get<Neo4jService>(Neo4jService) as Mocked<Neo4jService>;
    _securityService = module.get<SecurityService>(SecurityService) as Mocked<SecurityService>;
    clsService = module.get<ClsService>(ClsService) as Mocked<ClsService>;

    // Default CLS context
    clsService.get.mockImplementation((key: string) => {
      if (key === "userId") return TEST_IDS.userId;
      if (key === "companyId") return TEST_IDS.companyId;
      return undefined;
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("onModuleInit", () => {
    it("should create constraints and indexes", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);
      neo4jService.read.mockResolvedValue({ records: [] });

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("find", () => {
    it("should find all howTo entities", async () => {
      neo4jService.readMany.mockResolvedValue([MOCK_HOWTO]);

      const result = await repository.find({});

      expect(neo4jService.initQuery).toHaveBeenCalled();
      expect(neo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual([MOCK_HOWTO]);
    });

    it("should pass search term to query", async () => {
      neo4jService.readMany.mockResolvedValue([]);

      await repository.find({ term: "search-term" });

      expect(neo4jService.initQuery).toHaveBeenCalled();
      expect(neo4jService.readMany).toHaveBeenCalled();
    });

    it("should return empty array when no entities found", async () => {
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.find({});

      expect(result).toEqual([]);
    });
  });

  describe("findById", () => {
    it("should find howTo entity by ID", async () => {
      neo4jService.readOne.mockResolvedValue(MOCK_HOWTO);

      const result = await repository.findById({ id: TEST_IDS.howToId });

      expect(neo4jService.initQuery).toHaveBeenCalled();
      expect(neo4jService.readOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_HOWTO);
    });

    it("should return null when entity not found", async () => {
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findById({ id: "non-existent-id" });

      expect(result).toBeNull();
    });

    it("should throw Forbidden when entity exists but user has no access", async () => {
      neo4jService.readOne.mockResolvedValueOnce(null).mockResolvedValueOnce(MOCK_HOWTO);

      await expect(repository.findById({ id: TEST_IDS.howToId })).rejects.toThrow(HttpException);
    });
  });

  describe("create", () => {
    it("should create a new howTo entity", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);
      neo4jService.validateExistingNodes.mockResolvedValue(undefined);

      await repository.create({
        id: TEST_IDS.howToId,
      });

      expect(neo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("updateStatus", () => {
    it("should update the AI status of a howTo", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateStatus({
        id: TEST_IDS.howToId,
        aiStatus: AiStatus.Completed,
      });

      expect(neo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("delete", () => {
    it("should delete an existing howTo entity", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.delete({ id: TEST_IDS.howToId });

      expect(neo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("findPublished", () => {
    it("returns published howTos and excludes drafts in the query", async () => {
      const queryObj = { query: "", queryParams: {} as any };
      neo4jService.initQuery.mockReturnValue(queryObj);
      neo4jService.readMany.mockResolvedValue([MOCK_HOWTO]);

      const result = await repository.findPublished({});

      expect(queryObj.query).toContain("draft");
      expect(queryObj.query).toContain("ORDER BY");
      expect(result).toEqual([MOCK_HOWTO]);
    });

    it("filters by howToType when provided", async () => {
      const queryObj = { query: "", queryParams: {} as any };
      neo4jService.initQuery.mockReturnValue(queryObj);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findPublished({ howToType: "tutorial" });

      expect(queryObj.queryParams.howToType).toBe("tutorial");
      expect(queryObj.query).toContain("howToType");
    });
  });

  describe("findPublishedByTypeAndSlug", () => {
    it("looks up by type + slug and returns a single howTo", async () => {
      const queryObj = { query: "", queryParams: {} as any };
      neo4jService.initQuery.mockReturnValue(queryObj);
      neo4jService.readOne.mockResolvedValue(MOCK_HOWTO);

      const result = await repository.findPublishedByTypeAndSlug({ howToType: "how-to", slug: "add-an-article" });

      expect(queryObj.queryParams.howToType).toBe("how-to");
      expect(queryObj.queryParams.slug).toBe("add-an-article");
      expect(result).toEqual(MOCK_HOWTO);
    });
  });

  describe("findRelated", () => {
    it("traverses RELATED undirected from the given howTo id", async () => {
      const queryObj = { query: "", queryParams: {} as any };
      neo4jService.initQuery.mockReturnValue(queryObj);
      neo4jService.readMany.mockResolvedValue([MOCK_HOWTO]);

      const result = await repository.findRelated({ howToId: TEST_IDS.howToId });

      expect(queryObj.query).toContain("-[:RELATED]-");
      expect(queryObj.queryParams.howToId).toBe(TEST_IDS.howToId);
      expect(result).toEqual([MOCK_HOWTO]);
    });
  });

  describe("addRelated / removeRelated", () => {
    it("merges a RELATED edge", async () => {
      const queryObj = { query: "", queryParams: {} as any };
      neo4jService.initQuery.mockReturnValue(queryObj);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.addRelated({ howToId: TEST_IDS.howToId, relatedId: "22222222-2222-2222-2222-222222222222" });

      expect(queryObj.query).toContain("MERGE");
      expect(queryObj.query).toContain("RELATED");
      expect(neo4jService.writeOne).toHaveBeenCalled();
    });

    it("deletes a RELATED edge in either direction", async () => {
      const queryObj = { query: "", queryParams: {} as any };
      neo4jService.initQuery.mockReturnValue(queryObj);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.removeRelated({ howToId: TEST_IDS.howToId, relatedId: "22222222-2222-2222-2222-222222222222" });

      expect(queryObj.query).toContain("DELETE");
      expect(queryObj.query).toContain("-[r:RELATED]-");
      expect(neo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("findAllHowTos", () => {
    it("returns every howTo unpaginated", async () => {
      neo4jService.readMany.mockResolvedValue([MOCK_HOWTO]);
      const result = await repository.findAllHowTos();
      expect(neo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual([MOCK_HOWTO]);
    });
  });
});

import { DiscoveryService } from "@nestjs/core";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
import { AuditRepository } from "../audit.repository";
import { AbstractRepository } from "../../../../core/neo4j/abstracts/abstract.repository";
import { Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { EntityDescriptor } from "../../../../common/interfaces/entity.schema.interface";
import { auditLogMeta } from "../../entities/audit.meta";
import { userMeta } from "../../../user/entities/user.meta";

vi.mock("crypto", () => ({
  randomUUID: vi.fn(() => "mocked-uuid-12345"),
}));

const TEST_IDS = {
  companyId: "550e8400-e29b-41d4-a716-446655440000",
  userId: "660e8400-e29b-41d4-a716-446655440001",
  entityId: "880e8400-e29b-41d4-a716-446655440003",
};

const createMockNeo4jService = () => ({
  writeOne: vi.fn(),
  readOne: vi.fn(),
  readMany: vi.fn(),
  read: vi.fn(),
  readScalars: vi.fn(),
  initQuery: vi.fn(),
});

describe("AuditRepository", () => {
  let repository: AuditRepository;
  let neo4jService: ReturnType<typeof createMockNeo4jService>;
  /** What the running app provides, as DiscoveryService lists it. */
  let providers: unknown[];

  const createMockQuery = () => ({
    query: "",
    queryParams: {} as Record<string, unknown>,
  });

  beforeEach(async () => {
    neo4jService = createMockNeo4jService();
    providers = [];

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditRepository,
        { provide: Neo4jService, useValue: neo4jService },
        {
          provide: DiscoveryService,
          useValue: { getProviders: () => providers.map((instance) => ({ instance })) },
        },
      ],
    }).compile();

    repository = module.get<AuditRepository>(AuditRepository);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("deleteByEntityIds", () => {
    const seed = () => ({ query: "MATCH (company)", queryParams: { companyId: TEST_IDS.companyId } });

    it("deletes only the current company's entries about the records", async () => {
      neo4jService.initQuery.mockReturnValue(seed());

      await repository.deleteByEntityIds({ entityIds: [TEST_IDS.entityId] });

      const [{ query, queryParams }] = neo4jService.writeOne.mock.calls[0];
      expect(query).toContain(`${auditLogMeta.nodeName}.company_id = $companyId`);
      expect(query).toContain(`DETACH DELETE ${auditLogMeta.nodeName}`);
      expect(queryParams).toEqual({ companyId: TEST_IDS.companyId, entityIds: [TEST_IDS.entityId] });
    });

    it("runs inside the caller's transaction when it is given one", async () => {
      neo4jService.initQuery.mockReturnValue(seed());
      const tx = { run: vi.fn().mockResolvedValue([]) };

      await repository.deleteByEntityIds({ entityIds: [TEST_IDS.entityId], tx });

      expect(tx.run).toHaveBeenCalledTimes(1);
      expect(neo4jService.writeOne).not.toHaveBeenCalled();
    });

    it("does nothing without records", async () => {
      await repository.deleteByEntityIds({ entityIds: [] });

      expect(neo4jService.writeOne).not.toHaveBeenCalled();
    });
  });

  describe("onModuleInit", () => {
    it("should create unique constraint on id field", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: expect.stringContaining(`CREATE CONSTRAINT ${auditLogMeta.nodeName}_id IF NOT EXISTS`),
      });
    });

    it("should create entity_type + entity_id index", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: expect.stringContaining("audit_entity"),
      });
    });

    it("should create company_id + createdAt index", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: expect.stringContaining("audit_timestamp"),
      });
    });
  });

  describe("createEntry", () => {
    it("should send companyId as null (not undefined) when the user has no company", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createEntry({
        userId: TEST_IDS.userId,
        companyId: undefined as unknown as null,
        ipAddress: "",
        action: "read",
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        fieldName: null,
        oldValue: null,
        newValue: null,
      });

      expect(mockQuery.queryParams).toHaveProperty("companyId", null);
    });

    it("should create AuditLog node with all fields", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createEntry({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
        ipAddress: "192.168.1.1",
        action: "update",
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        fieldName: "status",
        oldValue: "draft",
        newValue: "sent",
      });

      expect(mockQuery.queryParams).toMatchObject({
        id: "mocked-uuid-12345",
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
        ipAddress: "192.168.1.1",
        action: "update",
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        fieldName: "status",
        oldValue: "draft",
        newValue: "sent",
      });
      expect(mockQuery.query).toContain(`CREATE (${auditLogMeta.nodeName}:${auditLogMeta.labelName}`);
      expect(mockQuery.query).toContain("action: $action");
      expect(mockQuery.query).toContain("entity_type: $entityType");
      expect(mockQuery.query).toContain("entity_id: $entityId");
      expect(mockQuery.query).toContain("field_name: $fieldName");
      expect(mockQuery.query).toContain("old_value: $oldValue");
      expect(mockQuery.query).toContain("new_value: $newValue");
      expect(mockQuery.query).toContain("ip_address: $ipAddress");
      expect(mockQuery.query).toContain("company_id: $companyId");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });

    it("should create PERFORMED relationship from User", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createEntry({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
        ipAddress: "192.168.1.1",
        action: "create",
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        fieldName: null,
        oldValue: null,
        newValue: null,
      });

      expect(mockQuery.query).toContain(`MATCH (${userMeta.nodeName}:${userMeta.labelName} {id: $userId})`);
      expect(mockQuery.query).toContain(`CREATE (${userMeta.nodeName})-[:PERFORMED]->(${auditLogMeta.nodeName})`);
    });

    it("should use OPTIONAL MATCH + FOREACH for AUDITED relationship", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createEntry({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
        ipAddress: "192.168.1.1",
        action: "delete",
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        fieldName: null,
        oldValue: '{"name":"Test"}',
        newValue: null,
      });

      expect(mockQuery.query).toContain("OPTIONAL MATCH (audited {id: $entityId})");
      expect(mockQuery.query).toContain("FOREACH");
      expect(mockQuery.query).toContain("AUDITED");
    });

    it("should handle null field values for create action", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.createEntry({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
        ipAddress: "192.168.1.1",
        action: "create",
        entityType: "Account",
        entityId: TEST_IDS.entityId,
        fieldName: null,
        oldValue: null,
        newValue: null,
      });

      expect(mockQuery.queryParams.fieldName).toBeNull();
      expect(mockQuery.queryParams.oldValue).toBeNull();
      expect(mockQuery.queryParams.newValue).toBeNull();
    });
  });

  describe("findByEntity", () => {
    it("should send companyId as null (not undefined) when absent", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findByEntity({
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        companyId: undefined as unknown as null,
      });

      expect(mockQuery.queryParams).toHaveProperty("companyId", null);
    });

    it("should query by entity_type, entity_id, and company_id", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findByEntity({
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        companyId: TEST_IDS.companyId,
      });

      expect(mockQuery.queryParams).toMatchObject({
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        companyId: TEST_IDS.companyId,
      });
      expect(mockQuery.query).toContain("entity_type: $entityType");
      expect(mockQuery.query).toContain("entity_id: $entityId");
      expect(mockQuery.query).toContain("company_id: $companyId");
      expect(mockQuery.query).toContain("ORDER BY");
      expect(mockQuery.query).toContain("DESC");
    });

    it("should support cursor pagination", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      const cursor = { cursor: 10, take: 25 };
      await repository.findByEntity({
        entityType: "Quote",
        entityId: TEST_IDS.entityId,
        companyId: TEST_IDS.companyId,
        cursor,
      });

      expect(neo4jService.initQuery).toHaveBeenCalledWith(expect.objectContaining({ cursor }));
    });
  });

  describe("findByUser", () => {
    it("should use PERFORMED relationship and AuditLog label", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findByUser({ userId: TEST_IDS.userId, companyId: TEST_IDS.companyId });

      expect(mockQuery.query).toContain(`[:PERFORMED]->(${auditLogMeta.nodeName}:${auditLogMeta.labelName} {`);
      expect(mockQuery.query).toContain("ORDER BY");
    });
  });

  describe("findByUser company", () => {
    it.each([
      ["the caller's company", TEST_IDS.companyId, TEST_IDS.companyId],
      ["null, which matches no entry, for a caller without a company", undefined as unknown as null, null],
    ])("reads only the entries of %s", async (_case, companyId, expected) => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findByUser({ userId: TEST_IDS.userId, companyId });

      expect(mockQuery.query).toMatch(/AuditLog \{\s*company_id: \$companyId\s*\}/);
      expect(mockQuery.queryParams).toEqual({ userId: TEST_IDS.userId, companyId: expected });
    });
  });

  describe("isRecordReadable", () => {
    const LABEL = "AuditedThing";
    const NARROW = "WITH auditedThing WHERE EXISTS { (auditedThing)-[:OWNED_BY]->(:User {id: $currentUserId}) }";
    const model = { type: "audited-things", endpoint: "audited-things", nodeName: "auditedThing", labelName: LABEL };
    const own = { model, isCompanyScoped: true, relationships: {} } as unknown as EntityDescriptor<any, any>;
    const projection = { ...own, isProjection: true } as unknown as EntityDescriptor<any, any>;

    class DefaultRepository extends AbstractRepository<any, any> {
      protected readonly descriptor: EntityDescriptor<any, any> = own;
      // As many app repositories do: an override that never calls super.
      async onModuleInit() {}
    }
    class NarrowRepository extends DefaultRepository {
      protected buildUserHasAccess(): string {
        return NARROW;
      }
    }
    class ProjectionRepository extends DefaultRepository {
      protected readonly descriptor = projection;
    }

    const securityService = {
      recordAccess: vi.fn(({ label, alias }: { label: string; alias: string }) => `/*rbac:${label}*/ rule(${alias})`),
      userHasAccess: ({ validator }: { validator: () => string }) => validator(),
    } as unknown as SecurityService;
    const clsService = {
      get: (key: string) => ({ companyId: TEST_IDS.companyId, userId: TEST_IDS.userId })[key],
    } as unknown as ClsService;

    const make = (Repository: typeof DefaultRepository) =>
      new Repository(neo4jService as unknown as Neo4jService, securityService, clsService);
    const isReadable = (entityType = LABEL) => repository.isRecordReadable({ entityType, entityId: TEST_IDS.entityId });
    const queries = () => neo4jService.readScalars.mock.calls.map(([params]) => params.query as string);
    /** A database where the reader is refused by the narrow rule only. */
    const refuseNarrowRule = () =>
      neo4jService.readScalars.mockImplementation(async ({ query }: { query: string }) =>
        query.includes(NARROW) ? [] : [TEST_IDS.entityId],
      );

    beforeEach(() => {
      neo4jService.initQuery.mockImplementation(() => ({
        query: "/*seed*/",
        queryParams: { companyId: TEST_IDS.companyId, currentUserId: TEST_IDS.userId },
      }));
      neo4jService.readScalars.mockResolvedValue([TEST_IDS.entityId]);
    });

    it("reads the record inside the company, under the permission rule and its repository's own rule", async () => {
      providers = [make(NarrowRepository)];

      await expect(isReadable()).resolves.toBe(true);

      const [{ query, queryParams }] = neo4jService.readScalars.mock.calls[0];
      expect(query).toContain("/*seed*/");
      expect(query).toContain("MATCH (auditedThing)-[:BELONGS_TO]-(company)");
      expect(query).toContain(NARROW);
      expect(queryParams).toMatchObject({ companyId: TEST_IDS.companyId, ids: [TEST_IDS.entityId] });
      expect(securityService.recordAccess).toHaveBeenCalledWith({
        label: LABEL,
        alias: "auditedThing",
        action: "read",
        related: true,
      });
    });

    it("is false for a reader the repository's own rule refuses", async () => {
      refuseNarrowRule();
      providers = [make(NarrowRepository)];

      await expect(isReadable()).resolves.toBe(false);
    });

    it("is true under the default rule, and false when the read finds nothing", async () => {
      providers = [make(DefaultRepository)];
      await expect(isReadable()).resolves.toBe(true);

      neo4jService.readScalars.mockResolvedValue([]);
      await expect(isReadable()).resolves.toBe(false);
    });

    it("needs every repository of the label to agree, whatever their order", async () => {
      refuseNarrowRule();

      for (const order of [
        [DefaultRepository, NarrowRepository],
        [NarrowRepository, DefaultRepository],
      ]) {
        providers = order.map(make);
        await expect(isReadable()).resolves.toBe(false);
      }
    });

    it("asks a class once, even when two modules provide it", async () => {
      providers = [make(DefaultRepository), make(DefaultRepository)];

      await expect(isReadable()).resolves.toBe(true);

      expect(queries()).toHaveLength(1);
    });

    it("is false, without a query, for a label no repository owns or only a projection reads", async () => {
      providers = [undefined, {}, make(ProjectionRepository)];

      for (const entityType of [LABEL, "Nope", ""]) await expect(isReadable(entityType)).resolves.toBe(false);

      expect(neo4jService.readScalars).not.toHaveBeenCalled();
    });
  });

  // Without the placeholder the cursor is ignored: every page would hold the whole history.
  describe.each(["findByEntity", "findByUser"] as const)("%s paging", (method) => {
    const run = (params: { cursor?: { cursor: number; take: number }; fetchAll?: boolean }) =>
      method === "findByEntity"
        ? repository.findByEntity({
            entityType: "Quote",
            entityId: TEST_IDS.entityId,
            companyId: TEST_IDS.companyId,
            ...params,
          })
        : repository.findByUser({ userId: TEST_IDS.userId, companyId: TEST_IDS.companyId, ...params });

    it("applies the cursor to the ordered entries, with a fixed order for equal dates", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([]);

      await run({ cursor: { cursor: 25, take: 26 } });

      expect(mockQuery.query).toMatch(
        /ORDER BY auditLog\.createdAt DESC, auditLog\.id ASC\s+\{CURSOR\}\s+OPTIONAL MATCH/,
      );
    });

    it("hands fetchAll to the read", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.readMany.mockResolvedValue([]);

      await run({ fetchAll: true });

      expect(neo4jService.initQuery).toHaveBeenCalledWith(expect.objectContaining({ fetchAll: true }));
    });
  });
});

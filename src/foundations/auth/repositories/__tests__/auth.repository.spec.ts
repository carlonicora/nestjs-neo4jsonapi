import { vi, describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { AuthRepository } from "../auth.repository";
import { modelRegistry } from "../../../../common/registries/registry";
import { Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { UserDescriptor } from "../../../user/entities/user";
import { Auth, AuthDescriptor } from "../../entities/auth";
import { AuthCode, AuthCodeDescriptor } from "../../entities/auth.code";
import { authMeta } from "../../entities/auth.meta";
import { authCodeMeta } from "../../entities/auth.code.meta";
import { RoleId } from "../../../../common/constants/system.roles";
import { adminModuleQuery, effectivePermissionCypher } from "../../../module/queries/feature.module.query";

// Mock crypto.randomUUID
vi.mock("crypto", () => ({
  randomUUID: vi.fn(() => "mocked-uuid-12345"),
}));

// Test IDs
const TEST_IDS = {
  companyId: "550e8400-e29b-41d4-a716-446655440000",
  userId: "660e8400-e29b-41d4-a716-446655440001",
  authId: "770e8400-e29b-41d4-a716-446655440002",
  authCodeId: "880e8400-e29b-41d4-a716-446655440003",
  roleId: "990e8400-e29b-41d4-a716-446655440004",
};

// Mock factories
const createMockNeo4jService = () => ({
  writeOne: vi.fn(),
  readOne: vi.fn(),
  readMany: vi.fn(),
  read: vi.fn(),
  readScalars: vi.fn(),
  initQuery: vi.fn(),
  executeInTransaction: vi.fn(),
});

const createMockSecurityService = () => ({
  refreshIdleSeconds: 2592000,
  refreshMaxSeconds: 31536000,
  recordAccess: vi.fn(() => "true"),
});

const CEILING = "coalesce(auth.startedAt, auth.createdAt) + duration({seconds: $maxSeconds})";
const SESSION_CEILING = "datetime($startedAt) + duration({seconds: $maxSeconds}) AS ceiling";
const SESSION_EXPIRATION =
  "expiration: CASE WHEN datetime() + duration({seconds: $idleSeconds}) < ceiling THEN datetime() + duration({seconds: $idleSeconds}) ELSE ceiling END";

const createMockClsService = () => ({
  get: vi.fn(),
  set: vi.fn(),
});

describe("AuthRepository", () => {
  let repository: AuthRepository;
  let neo4jService: ReturnType<typeof createMockNeo4jService>;
  let securityService: ReturnType<typeof createMockSecurityService>;

  // The repository resolves its serialisers from the global model registry
  // (getAuthModel / getAuthCodeModel / getUserModel), so the models must be
  // registered before any query is built — AuthModule does this at runtime.
  beforeAll(() => {
    modelRegistry.register(AuthDescriptor.model);
    modelRegistry.register(AuthCodeDescriptor.model);
    modelRegistry.register(UserDescriptor.model);
  });

  const createMockQuery = (): { query: string; queryParams: Record<string, unknown> } => ({
    query: "",
    queryParams: {},
  });

  const MOCK_USER = {
    id: TEST_IDS.userId,
    email: "test@example.com",
    firstName: "Test",
    lastName: "User",
    language: "en",
    company: {
      id: TEST_IDS.companyId,
      name: "Test Company",
    },
    role: [{ id: TEST_IDS.roleId, name: "User" }],
  };

  const MOCK_AUTH: Auth = {
    id: TEST_IDS.authId,
    type: authMeta.type,
    token: "test-token-12345",
    expiration: new Date("2025-01-15T00:00:00Z"),
    createdAt: new Date("2025-01-01T00:00:00Z"),
    updatedAt: new Date("2025-01-01T00:00:00Z"),
    user: MOCK_USER as any,
  };

  const MOCK_AUTH_CODE: AuthCode = {
    id: TEST_IDS.authCodeId,
    type: authCodeMeta.type,
    expiration: new Date("2025-01-02T00:00:00Z"),
    createdAt: new Date("2025-01-01T00:00:00Z"),
    updatedAt: new Date("2025-01-01T00:00:00Z"),
    auth: MOCK_AUTH,
  };

  beforeEach(async () => {
    neo4jService = createMockNeo4jService();
    securityService = createMockSecurityService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthRepository,
        { provide: Neo4jService, useValue: neo4jService },
        { provide: SecurityService, useValue: securityService },
        { provide: ClsService, useValue: createMockClsService() },
      ],
    }).compile();

    repository = module.get<AuthRepository>(AuthRepository);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("onModuleInit", () => {
    it("should create unique constraint on AuthCode id field", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: "CREATE CONSTRAINT authcode_id IF NOT EXISTS FOR (authcode:AuthCode) REQUIRE authcode.id IS UNIQUE",
      });
    });

    it("should create unique constraint on Auth id field", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledWith({
        query: "CREATE CONSTRAINT auth_id IF NOT EXISTS FOR (auth:Auth) REQUIRE auth.id IS UNIQUE",
      });
    });

    it("should create both constraints", async () => {
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.onModuleInit();

      expect(neo4jService.writeOne).toHaveBeenCalledTimes(2);
    });

    it("should handle constraint creation errors", async () => {
      const error = new Error("Constraint creation failed");
      neo4jService.writeOne.mockRejectedValue(error);

      await expect(repository.onModuleInit()).rejects.toThrow("Constraint creation failed");
    });
  });

  describe("setLastLogin", () => {
    it("should update user last login timestamp", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.setLastLogin({ userId: TEST_IDS.userId });

      expect(mockQuery.queryParams).toMatchObject({
        userId: TEST_IDS.userId,
      });
      expect(mockQuery.query).toContain("MATCH (user:User {id: $userId})");
      expect(mockQuery.query).toContain("SET user.lastLogin = datetime()");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });

    it("should handle database errors", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      const error = new Error("Update failed");
      neo4jService.writeOne.mockRejectedValue(error);

      await expect(repository.setLastLogin({ userId: TEST_IDS.userId })).rejects.toThrow("Update failed");
    });
  });

  describe("findByCode", () => {
    it("should find auth code successfully", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH_CODE);

      const result = await repository.findByCode({ code: TEST_IDS.authCodeId });

      expect(mockQuery.queryParams).toMatchObject({
        authCodeId: TEST_IDS.authCodeId,
      });
      expect(mockQuery.query).toContain("MATCH (authcode:AuthCode {id: $authCodeId})");
      expect(mockQuery.query).toContain("<-[:HAS_AUTH_CODE]-(authcode_auth:Auth)");
      expect(neo4jService.readOne).toHaveBeenCalledWith(mockQuery);
      expect(result).toEqual(MOCK_AUTH_CODE);
    });

    it("should return null when code not found", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findByCode({ code: "nonexistent" });

      expect(result).toBeNull();
    });
  });

  describe("consumeCode", () => {
    const records = (authId?: string) => ({
      records: authId ? [{ get: (key: string) => (key === "authId" ? authId : undefined) }] : [],
    });

    it("locks, deletes the code whatever its expiry, and returns the auth only while valid", async () => {
      neo4jService.executeInTransaction.mockResolvedValue([records(TEST_IDS.authId)]);

      await expect(repository.consumeCode({ code: TEST_IDS.authCodeId })).resolves.toBe(TEST_IDS.authId);

      const [[queries]] = neo4jService.executeInTransaction.mock.calls;
      const cypher = (queries[0].query as string).replace(/\s+/g, " ");
      expect(queries[0].params).toEqual({ authCodeId: TEST_IDS.authCodeId });
      expect(cypher).toContain("MATCH (authcode:AuthCode {id: $authCodeId})<-[:HAS_AUTH_CODE]-(authcode_auth:Auth)");
      // The SET takes the write lock before the expiry is read and the node deleted.
      expect(cypher.indexOf("SET authcode.consumedAt")).toBeLessThan(
        cypher.indexOf("authcode.expiration > datetime()"),
      );
      expect(cypher.indexOf("DETACH DELETE authcode")).toBeLessThan(cypher.indexOf("WHERE valid"));
    });

    it("returns null for an unknown, used or expired code", async () => {
      neo4jService.executeInTransaction.mockResolvedValue([records()]);

      await expect(repository.consumeCode({ code: "used" })).resolves.toBeNull();
    });
  });

  describe("findAuthById", () => {
    it("should find auth by ID with all relationships", async () => {
      const firstQuery = createMockQuery();
      const secondQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(firstQuery).mockReturnValueOnce(secondQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findAuthById({ authId: TEST_IDS.authId });

      expect(firstQuery.queryParams).toMatchObject({
        authId: TEST_IDS.authId,
      });
      expect(firstQuery.query).toContain("MATCH (auth:Auth {id: $authId})");
      expect(firstQuery.query).toContain("MATCH (auth)<-[:HAS_AUTH]-(auth_user:User)");
      expect(firstQuery.query).toContain(
        "OPTIONAL MATCH (auth_user)-[:HAS_MEMBERSHIP]->(auth_user_role_ms:Membership)",
      );
      // Alias-bound (NOT $companyId): the auth-code exchange runs unauthenticated,
      // so the membership read is pinned to the company on the same row.
      expect(firstQuery.query).toContain("(auth_user_role_ms)-[:IN_COMPANY]->(auth_user_company)");
      expect(firstQuery.query).not.toContain("(auth_user_role_ms)-[:IN_COMPANY]->(:Company {id: $companyId})");
      expect(firstQuery.query).toContain("OPTIONAL MATCH (auth_user_role_ms)-[:HAS_ROLE]->(auth_user_role:Role)");
      expect(result).toBeDefined();
    });

    it("should return null when auth not found (missing or expired)", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      await expect(repository.findAuthById({ authId: "nonexistent" })).resolves.toBeNull();
      expect(neo4jService.readMany).not.toHaveBeenCalled();
    });

    it("should only match an Auth that has not expired", async () => {
      const firstQuery = createMockQuery();
      const secondQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(firstQuery).mockReturnValueOnce(secondQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findAuthById({ authId: TEST_IDS.authId });

      expect(firstQuery.query).toMatch(/MATCH \(auth:Auth \{id: \$authId\}\)\s+WHERE auth\.expiration > datetime\(\)/);
    });
  });

  describe("deleteByCode", () => {
    it("should delete auth code", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteByCode({ code: TEST_IDS.authCodeId });

      expect(mockQuery.queryParams).toMatchObject({
        authCodeId: TEST_IDS.authCodeId,
      });
      expect(mockQuery.query).toContain("MATCH (authcode:AuthCode {id: $authCodeId})");
      expect(mockQuery.query).toContain("DETACH DELETE authcode");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("deleteByToken", () => {
    it("should delete auth by token", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteByToken({ token: "test-token" });

      expect(mockQuery.queryParams).toMatchObject({
        token: "test-token",
      });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {token: $token})");
      expect(mockQuery.query).toContain("DETACH DELETE auth");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });

    it("deletes the session by id, scoped to its user, when the token carries a session id", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteByToken({ token: "test-token", sessionId: TEST_IDS.authId, userId: TEST_IDS.userId });

      expect(mockQuery.queryParams).toMatchObject({ searchValue: TEST_IDS.authId, userId: TEST_IDS.userId });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {id: $searchValue})");
      expect(mockQuery.query).toContain("MATCH (:User {id: $userId})-[:HAS_AUTH]->(auth)");
      expect(mockQuery.query).toContain("DETACH DELETE auth");
      expect(securityService.recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: "delete" }));
      expect(mockQuery.query).not.toContain("{token: $token}");
    });
  });

  describe("createCode", () => {
    it("should create auth code successfully", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const expiration = new Date("2025-01-02T00:00:00Z");
      await repository.createCode({
        authCodeId: TEST_IDS.authCodeId,
        authId: TEST_IDS.authId,
        expiration,
      });

      expect(mockQuery.queryParams).toMatchObject({
        authCodeId: TEST_IDS.authCodeId,
        authId: TEST_IDS.authId,
        expiration: expiration.toISOString(),
      });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {id: $authId})");
      expect(mockQuery.query).toContain("CREATE (authcode:AuthCode");
      expect(mockQuery.query).toContain("id: $authCodeId");
      expect(mockQuery.query).toContain("MERGE (auth)-[:HAS_AUTH_CODE]->(authcode)");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("refreshToken", () => {
    it("should refresh auth token", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(MOCK_AUTH);

      const result = await repository.refreshToken({
        authId: TEST_IDS.authId,
        token: "new-token",
      });

      expect(mockQuery.queryParams).toMatchObject({
        authId: TEST_IDS.authId,
        token: "new-token",
      });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {id: $authId})");
      expect(mockQuery.query).toContain("SET auth.token = $token");
      expect(mockQuery.query).toContain(`WITH auth, ${CEILING} AS ceiling`);
      expect(mockQuery.query).toContain(
        "auth.expiration = CASE WHEN datetime() + duration({seconds: $idleSeconds}) < ceiling THEN datetime() + duration({seconds: $idleSeconds}) ELSE ceiling END",
      );
      expect(result).toEqual(MOCK_AUTH);
    });

    it("refuses a session past its ceiling", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(null);

      await repository.refreshToken({ authId: TEST_IDS.authId, token: "new-token" });

      expect(mockQuery.query).toContain(`WHERE auth.expiration > datetime() AND ${CEILING} > datetime()`);
    });

    it("should never extend an Auth that has already expired", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(null);

      const result = await repository.refreshToken({ authId: TEST_IDS.authId, token: "new-token" });

      // The guard sits BEFORE the SET, so an expired Auth matches nothing and is not written.
      const whereIndex = mockQuery.query.indexOf("WHERE auth.expiration > datetime()");
      expect(whereIndex).toBeGreaterThan(-1);
      expect(whereIndex).toBeLessThan(mockQuery.query.indexOf("SET auth.token"));
      expect(result).toBeNull();
    });
  });

  describe("findByRefreshToken", () => {
    it("should find auth by refresh token (authId)", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);

      const result = await repository.findByRefreshToken({ authId: TEST_IDS.authId });

      expect(mockQuery.queryParams).toMatchObject({
        authId: TEST_IDS.authId,
      });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {id: $authId})<-[:HAS_AUTH]-(auth_user:User)");
      expect(result).toEqual(MOCK_AUTH);
    });

    it("should only match an Auth whose expiration is in the future", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findByRefreshToken({ authId: TEST_IDS.authId });

      expect(mockQuery.query).toContain("WHERE auth.expiration > datetime()");
      expect(result).toBeNull();
    });

    it("never matches a session past its ceiling", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(null);

      await repository.findByRefreshToken({ authId: TEST_IDS.authId });

      expect(mockQuery.query).toContain(`WHERE auth.expiration > datetime() AND ${CEILING} > datetime()`);
      expect(mockQuery.queryParams).toMatchObject({ maxSeconds: 31536000 });
    });
  });

  describe("findValidToken", () => {
    it("should find valid token by user ID", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);

      const result = await repository.findValidToken({ userId: TEST_IDS.userId });

      expect(mockQuery.queryParams.userId).toBe(TEST_IDS.userId);
      expect(mockQuery.query).toContain("MATCH (auth:Auth {userId: $userId");
      expect(result).toEqual(MOCK_AUTH);
    });
  });

  describe("findUserById", () => {
    it("should find user by ID with roles and company", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_USER);

      const result = await repository.findUserById({ userId: TEST_IDS.userId });

      expect(mockQuery.queryParams).toMatchObject({
        userId: TEST_IDS.userId,
      });
      expect(mockQuery.query).toContain("MATCH (user:User {id: $userId})");
      expect(mockQuery.query).toContain("OPTIONAL MATCH (user)-[:HAS_MEMBERSHIP]->(user_role_ms:Membership)");
      expect(mockQuery.query).toContain("OPTIONAL MATCH (user_role_ms)-[:HAS_ROLE]->(user_role:Role)");
      expect(mockQuery.query).toContain("OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)");
      expect(result).toEqual(MOCK_USER);
    });

    it("should resolve platform memberships alongside the active company's memberships", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_USER);

      await repository.findUserById({ userId: TEST_IDS.userId });

      expect(mockQuery.query).toContain("(user_role_ms)-[:IN_COMPANY]->(:Company {id: $companyId})");
      expect(mockQuery.query).toContain("NOT (user_role_ms)-[:IN_COMPANY]->(:Company)");
    });

    it("should scope company and roles to an explicit companyId when provided", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_USER);

      await repository.findUserById({ userId: TEST_IDS.userId, companyId: TEST_IDS.companyId });

      expect(mockQuery.queryParams).toMatchObject({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
      });
      expect(mockQuery.query).toContain("OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company {id: $companyId})");
    });
  });

  describe("findByToken", () => {
    it("finds the session by token through the shared loader, with its company's modules", async () => {
      const firstQuery = createMockQuery();
      const secondQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(firstQuery).mockReturnValueOnce(secondQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findByToken({ token: "test-token" });

      expect(firstQuery.queryParams).toMatchObject({ searchValue: "test-token", userId: null });
      expect(firstQuery.query).toContain("MATCH (auth:Auth {token: $searchValue})");
      expect(firstQuery.query).toContain("MATCH (auth)<-[:HAS_AUTH]-(auth_user:User)");
      expect(firstQuery.query).toContain("WHERE $userId IS NULL OR auth_user.id = $userId");
      expect(secondQuery.queryParams).toEqual({ companyId: TEST_IDS.companyId, userId: TEST_IDS.userId });
      expect(secondQuery.query).toContain(
        "MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company:Company {id: $companyId})",
      );
      expect(neo4jService.writeOne).not.toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it("returns null when no session matches", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.readOne.mockResolvedValue(null);

      await expect(repository.findByToken({ token: "gone" })).resolves.toBeNull();
      expect(neo4jService.readMany).not.toHaveBeenCalled();
    });

    it("loads an administrator without a company through the platform membership", async () => {
      const firstQuery = createMockQuery();
      const secondQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(firstQuery).mockReturnValueOnce(secondQuery);
      neo4jService.readOne.mockResolvedValue({
        ...MOCK_AUTH,
        user: { id: TEST_IDS.userId, role: [{ id: RoleId.Administrator }], company: undefined },
      });
      neo4jService.readMany.mockResolvedValue([]);

      await repository.findByToken({ token: "test-token" });

      expect(secondQuery.queryParams).toEqual({ searchValue: TEST_IDS.userId });
      expect(secondQuery.query).toBe(adminModuleQuery);
    });

    it("gives a user without a company and without the administrator role no modules", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.readOne.mockResolvedValue({
        ...MOCK_AUTH,
        user: { id: TEST_IDS.userId, role: [{ id: TEST_IDS.roleId }], company: undefined },
      });

      const result = await repository.findByToken({ token: "test-token" });

      expect(neo4jService.readMany).not.toHaveBeenCalled();
      expect(result.user.module).toEqual([]);
    });
  });

  describe("deleteById", () => {
    it("should delete auth by ID", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteById({ authId: TEST_IDS.authId });

      expect(mockQuery.queryParams).toMatchObject({
        authId: TEST_IDS.authId,
      });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {id: $authId})");
      expect(mockQuery.query).toContain("DELETE auth");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("acceptInvitation", () => {
    it("should accept invitation and set user password", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.acceptInvitation({
        userId: TEST_IDS.userId,
        password: "new-password",
      });

      expect(mockQuery.queryParams).toMatchObject({
        userId: TEST_IDS.userId,
        password: "new-password",
      });
      expect(mockQuery.query).toContain("MATCH (user:User {id: $userId})");
      expect(mockQuery.query).toContain("SET user.password = $password");
      expect(mockQuery.query).toContain("user.isActive = true");
      expect(mockQuery.query).toContain("user.isDeleted = false");
      expect(mockQuery.query).toContain("user.code = null");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("activateAccount", () => {
    it("should activate user account", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.activateAccount({ userId: TEST_IDS.userId });

      expect(mockQuery.queryParams).toMatchObject({
        userId: TEST_IDS.userId,
      });
      expect(mockQuery.query).toContain("MATCH (user:User {id: $userId})");
      expect(mockQuery.query).toContain("SET user.isActive = true");
      expect(mockQuery.query).toContain("user.code = null");
      expect(mockQuery.query).toContain("user.codeExpiration = null");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("deleteExpiredAuths", () => {
    it("should delete expired auth tokens for user", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.deleteExpiredAuths({ userId: TEST_IDS.userId });

      expect(mockQuery.queryParams).toMatchObject({
        userId: TEST_IDS.userId,
      });
      expect(mockQuery.query).toContain("MATCH (user:User {id: $userId})");
      expect(mockQuery.query).toContain("MATCH (user)-[:HAS_AUTH]->(auth:Auth)");
      expect(mockQuery.query).toContain(`WHERE auth.expiration < datetime() OR ${CEILING} < datetime()`);
      expect(mockQuery.queryParams).toMatchObject({ maxSeconds: 31536000 });
      expect(mockQuery.query).toContain("DETACH DELETE auth");
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("createSession", () => {
    it("merges an administrator's roles per module and keeps a login row with no roles", async () => {
      neo4jService.initQuery.mockReturnValue({ query: "", queryParams: {} });
      neo4jService.writeOne.mockResolvedValue(MOCK_AUTH);
      vi.spyOn(repository, "findUserById").mockResolvedValue({
        id: TEST_IDS.userId,
        role: [{ id: RoleId.Administrator }],
        company: undefined,
      } as any);

      await repository.createSession({ authId: "a1", userId: TEST_IDS.userId, token: "t" });

      const query = neo4jService.writeOne.mock.calls[0][0].query as string;
      expect(query).toContain("collect(DISTINCT auth_user_role) AS auth_user_roles");
      expect(query).toContain(effectivePermissionCypher("readValues"));
      expect(query).toContain(
        "UNWIND CASE WHEN size(auth_user_roles) = 0 THEN [null] ELSE auth_user_roles END AS auth_user_role",
      );
      expect(query).toContain("RETURN auth, auth_user, auth_user_role, auth_user_module");
      expect(query).not.toContain("OPTIONAL MATCH (auth_user_role)-[perm:HAS_PERMISSIONS]");
    });

    it("writes the given startedAt on the administrator branch", async () => {
      neo4jService.initQuery.mockReturnValue({ query: "", queryParams: {} });
      neo4jService.writeOne.mockResolvedValue(MOCK_AUTH);
      vi.spyOn(repository, "findUserById").mockResolvedValue({
        id: TEST_IDS.userId,
        role: [{ id: RoleId.Administrator }],
        company: undefined,
      } as any);
      const startedAt = new Date("2025-01-01T10:00:00Z");

      await repository.createSession({ authId: "a1", userId: TEST_IDS.userId, token: "t", startedAt });

      const { query, queryParams } = neo4jService.writeOne.mock.calls[0][0];
      expect(query).toContain("startedAt: datetime($startedAt)");
      expect(query).toContain(SESSION_CEILING);
      expect(query).toContain(SESSION_EXPIRATION);
      expect(queryParams).toMatchObject({
        startedAt: startedAt.toISOString(),
        idleSeconds: securityService.refreshIdleSeconds,
        maxSeconds: securityService.refreshMaxSeconds,
      });
      expect(queryParams).not.toHaveProperty("expiration");
    });

    it("writes the given startedAt on the company branch", async () => {
      neo4jService.initQuery.mockImplementation(() => ({ query: "", queryParams: {} }));
      neo4jService.writeOne.mockResolvedValue(MOCK_AUTH);
      neo4jService.readMany.mockResolvedValue([]);
      vi.spyOn(repository, "findUserById").mockResolvedValue(MOCK_USER as any);
      const startedAt = new Date("2025-01-01T10:00:00Z");

      await repository.createSession({ authId: "a1", userId: TEST_IDS.userId, token: "t", startedAt });

      const { query, queryParams } = neo4jService.writeOne.mock.calls[0][0];
      expect(query).toContain("startedAt: datetime($startedAt)");
      expect(query).toContain(SESSION_CEILING);
      expect(query).toContain(SESSION_EXPIRATION);
      expect(queryParams).toMatchObject({
        startedAt: startedAt.toISOString(),
        idleSeconds: securityService.refreshIdleSeconds,
        maxSeconds: securityService.refreshMaxSeconds,
      });
      expect(queryParams).not.toHaveProperty("expiration");
    });

    it("starts the session now when no startedAt is given", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2025-03-01T12:00:00Z"));
      try {
        neo4jService.initQuery.mockImplementation(() => ({ query: "", queryParams: {} }));
        neo4jService.writeOne.mockResolvedValue(MOCK_AUTH);
        neo4jService.readMany.mockResolvedValue([]);
        vi.spyOn(repository, "findUserById").mockResolvedValue(MOCK_USER as any);

        await repository.createSession({
          authId: "a1",
          userId: TEST_IDS.userId,
          token: "t",
        });

        expect(neo4jService.writeOne.mock.calls[0][0].queryParams.startedAt).toBe("2025-03-01T12:00:00.000Z");
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("findBySessionId", () => {
    it("finds the session by id, scoped to its user, through the shared loader", async () => {
      const firstQuery = createMockQuery();
      const secondQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValueOnce(firstQuery).mockReturnValueOnce(secondQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);
      neo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findBySessionId({ sessionId: TEST_IDS.authId, userId: TEST_IDS.userId });

      expect(neo4jService.initQuery).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ serialiser: expect.anything() }),
      );
      expect(firstQuery.queryParams).toMatchObject({ searchValue: TEST_IDS.authId, userId: TEST_IDS.userId });
      expect(firstQuery.query).toContain("MATCH (auth:Auth {id: $searchValue})");
      expect(firstQuery.query).toContain("WHERE $userId IS NULL OR auth_user.id = $userId");
      expect(firstQuery.query).toContain(
        "RETURN auth, auth_user, auth_user_role, auth_user_company, auth_user_company_feature, auth_user_company_configuration",
      );
      expect(secondQuery.query).toContain(
        "MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company:Company {id: $companyId})",
      );
      expect(result).toBeDefined();
    });
  });

  describe("findLiveSessionStart", () => {
    it("reads the live session by id and user, within expiry and ceiling", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.readScalars.mockResolvedValue([{ id: TEST_IDS.authId, startedAt: "2025-01-01T10:00:00.000Z" }]);

      const result = await repository.findLiveSessionStart({
        sessionId: TEST_IDS.authId,
        token: "tok",
        userId: TEST_IDS.userId,
      });

      const { query, queryParams, map } = neo4jService.readScalars.mock.calls[0][0];
      expect(query).toContain("MATCH (auth:Auth {id: $searchValue})");
      expect(query).toContain("MATCH (auth)<-[:HAS_AUTH]-(:User {id: $userId})");
      expect(query).toContain(`WHERE auth.expiration > datetime() AND ${CEILING} > datetime()`);
      expect(query).toContain("RETURN auth.id AS id, coalesce(auth.startedAt, auth.createdAt) AS startedAt");
      expect(queryParams).toMatchObject({
        searchValue: TEST_IDS.authId,
        userId: TEST_IDS.userId,
        maxSeconds: 31536000,
      });
      expect(map({ id: "x", startedAt: "2025-01-01T10:00:00.000Z" })).toEqual({
        id: "x",
        startedAt: "2025-01-01T10:00:00.000Z",
      });
      expect(result).toEqual({ id: TEST_IDS.authId, startedAt: "2025-01-01T10:00:00.000Z" });
    });

    it("reads the live session by token and user when no session id is given", async () => {
      neo4jService.initQuery.mockReturnValue(createMockQuery());
      neo4jService.readScalars.mockResolvedValue([]);

      const result = await repository.findLiveSessionStart({ token: "tok", userId: TEST_IDS.userId });

      const { query, queryParams } = neo4jService.readScalars.mock.calls[0][0];
      expect(query).toContain("MATCH (auth:Auth {token: $searchValue})");
      expect(query).toContain("MATCH (auth)<-[:HAS_AUTH]-(:User {id: $userId})");
      expect(queryParams).toMatchObject({ searchValue: "tok", userId: TEST_IDS.userId });
      expect(result).toBeNull();
    });
  });

  describe("expireSession", () => {
    it("moves the session's expiration to now plus the given seconds, scoped to its user", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      await repository.expireSession({ authId: TEST_IDS.authId, userId: TEST_IDS.userId, seconds: 60 });

      expect(mockQuery.queryParams).toMatchObject({
        searchValue: TEST_IDS.authId,
        userId: TEST_IDS.userId,
        seconds: 60,
      });
      expect(mockQuery.query).toContain("MATCH (auth:Auth {id: $searchValue})");
      expect(mockQuery.query).toContain("MATCH (:User {id: $userId})-[:HAS_AUTH]->(auth)");
      expect(mockQuery.query).toContain("SET auth.expiration = datetime() + duration({seconds: $seconds})");
      expect(securityService.recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: "update" }));
      expect(neo4jService.writeOne).toHaveBeenCalledWith(mockQuery);
    });
  });

  describe("Edge Cases", () => {
    it("should preserve exact UUID values", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readOne.mockResolvedValue(MOCK_AUTH);

      const exactId = "123e4567-e89b-12d3-a456-426614174000";
      await repository.findByRefreshToken({ authId: exactId });

      expect(mockQuery.queryParams.authId).toBe(exactId);
    });

    it("should handle long tokens", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(undefined);

      const longToken = "a".repeat(500);
      await repository.deleteByToken({ token: longToken });

      expect(mockQuery.queryParams.token).toBe(longToken);
    });
  });

  describe("countUserCompanies", () => {
    it("should count the companies the user belongs to", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.read.mockResolvedValue({
        records: [{ get: () => ({ toNumber: () => 2 }) }],
      } as any);

      const result = await repository.countUserCompanies({ userId: TEST_IDS.userId });

      expect(result).toBe(2);
      expect(mockQuery.queryParams.userId).toBe(TEST_IDS.userId);
      expect(mockQuery.query).toContain("MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company:Company)");
      expect(mockQuery.query).toContain("count(DISTINCT company) AS total");
    });

    it("should return 0 when the user belongs to no company", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.read.mockResolvedValue({ records: [] } as any);

      const result = await repository.countUserCompanies({ userId: TEST_IDS.userId });

      expect(result).toBe(0);
    });
  });

  describe("findUserCompanies", () => {
    it("should list the companies the user belongs to, ordered by name", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.readMany.mockResolvedValue([{ id: "company-a" }, { id: "company-b" }] as any);

      const result = await repository.findUserCompanies({ userId: TEST_IDS.userId });

      expect(neo4jService.initQuery).toHaveBeenCalledWith(
        expect.objectContaining({ serialiser: expect.anything(), fetchAll: true }),
      );
      expect(mockQuery.queryParams.userId).toBe(TEST_IDS.userId);
      expect(mockQuery.query).toContain("MATCH (:User {id: $userId})-[:BELONGS_TO]->(company:Company)");
      expect(mockQuery.query).toContain("ORDER BY company.name");
      expect(result).toHaveLength(2);
    });
  });

  describe("Service Integration", () => {
    it("should use SecurityService for the idle and max windows", async () => {
      const mockQuery = createMockQuery();
      neo4jService.initQuery.mockReturnValue(mockQuery);
      neo4jService.writeOne.mockResolvedValue(MOCK_AUTH);

      await repository.refreshToken({
        authId: TEST_IDS.authId,
        token: "new-token",
      });

      expect(mockQuery.queryParams).toMatchObject({
        idleSeconds: securityService.refreshIdleSeconds,
        maxSeconds: securityService.refreshMaxSeconds,
      });
      expect(mockQuery.queryParams).not.toHaveProperty("expiration");
    });
  });
});

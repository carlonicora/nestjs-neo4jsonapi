import { vi, describe, it, expect, beforeEach, afterEach, MockedObject } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { UserCypherService } from "../user.cypher.service";
import { CypherService } from "../../../../core/neo4j/services/cypher.service";
import { SecurityService } from "../../../../core/security/services/security.service";

describe("UserCypherService", () => {
  let service: UserCypherService;
  let cypherService: MockedObject<CypherService>;
  let clsService: MockedObject<ClsService>;
  let securityService: MockedObject<SecurityService>;

  const createMockCypherService = () => ({
    buildQuery: vi.fn(),
  });

  const createMockClsService = () => ({
    get: vi.fn(),
    set: vi.fn(),
    run: vi.fn(),
  });

  beforeEach(async () => {
    vi.clearAllMocks();

    const mockCypherService = createMockCypherService();
    const mockClsService = createMockClsService();
    const mockSecurityService = {
      recordAccess: vi.fn().mockReturnValue("/*rbac:User*/ RULE"),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserCypherService,
        { provide: CypherService, useValue: mockCypherService },
        { provide: ClsService, useValue: mockClsService },
        { provide: SecurityService, useValue: mockSecurityService },
      ],
    }).compile();

    service = module.get<UserCypherService>(UserCypherService);
    cypherService = module.get(CypherService) as MockedObject<CypherService>;
    clsService = module.get(ClsService) as MockedObject<ClsService>;
    securityService = module.get(SecurityService) as MockedObject<SecurityService>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("constructor", () => {
    it("should create the service", () => {
      expect(service).toBeDefined();
    });
  });

  describe("default", () => {
    it("should generate default cypher query without search field", () => {
      const result = service.default();

      expect(result).toContain("MATCH (user:User");
      expect(result).toContain("WHERE ($companyId IS NULL");
      expect(result).toContain("OR EXISTS {");
      expect(result).toContain("MATCH (user)-[:BELONGS_TO]-(company)");
      // Should not contain search field condition when no params provided
      expect(result).not.toContain("$searchValue");
    });

    it("should generate cypher query with search field when provided", () => {
      const result = service.default({ searchField: "id" });

      expect(result).toContain("MATCH (user:User {id: $searchValue}");
      expect(result).toContain("WHERE ($companyId IS NULL");
    });

    it("should generate cypher query with email search field", () => {
      const result = service.default({ searchField: "email" });

      expect(result).toContain("MATCH (user:User {email: $searchValue}");
    });

    it("should include company relationship check", () => {
      const result = service.default();

      expect(result).toContain("EXISTS {");
      expect(result).toContain("MATCH (user)-[:BELONGS_TO]-(company)");
    });
  });

  describe("record access rule (spec 5.5)", () => {
    it("ends the WHERE with the User read rule on the user alias", () => {
      const result = service.default();

      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "user", action: "read" });
      expect(result.trim()).toMatch(/\)\s+AND \/\*rbac:User\*\/ RULE$/);
    });

    it("passes the requested action to the rule", () => {
      service.default({ action: "update" });

      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "user", action: "update" });
    });

    it("keeps the search field with an action and no search field", () => {
      expect(service.default({ searchField: "id", action: "update" })).toContain(
        "MATCH (user:User {id: $searchValue})",
      );
      expect(service.default({ action: "update" })).not.toContain("$searchValue");
    });

    it("parenthesises the company predicate so the rule applies to both branches", () => {
      const result = service.default();

      expect(result).toMatch(
        /WHERE \(\$companyId IS NULL\s+OR EXISTS \{\s*MATCH \(user\)-\[:BELONGS_TO\]-\(company\)\s*\}\)\s+AND \/\*rbac:User\*\//,
      );
    });
  });

  describe("userHasAccess", () => {
    it("should return an empty string", () => {
      const result = service.userHasAccess();

      expect(result).toBe("");
    });
  });

  describe("returnStatement", () => {
    it("should generate return statement with user node", () => {
      const result = service.returnStatement();

      expect(result).toContain("RETURN user");
    });

    it("should be trimmed and contain only RETURN user", () => {
      const result = service.returnStatement();

      expect(result.trim()).toContain("RETURN user");
    });
  });

  describe("integration scenarios", () => {
    it("should build complete query with default and return statement", () => {
      const defaultQuery = service.default({ searchField: "id" });
      const returnStatement = service.returnStatement();

      const fullQuery = defaultQuery + returnStatement;

      expect(fullQuery).toContain("MATCH (user:User {id: $searchValue}");
      expect(fullQuery).toContain("WHERE ($companyId IS NULL");
      expect(fullQuery).toContain("RETURN user");
    });

    it("should build complete query without search field", () => {
      const defaultQuery = service.default();
      const returnStatement = service.returnStatement();

      const fullQuery = defaultQuery + returnStatement;

      expect(fullQuery).toContain("MATCH (user:User");
      expect(fullQuery).not.toContain("{id: $searchValue}");
      expect(fullQuery).toContain("RETURN user");
    });
  });
});

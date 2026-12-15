import { vi, describe, it, expect, beforeEach, afterEach, type Mocked } from "vitest";

import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { CacheService } from "../../../../core/cache/services/cache.service";
import { Neo4jService } from "../../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { UserCypherService } from "../../services/user.cypher.service";
import { UserDescriptor } from "../../entities/user";
import { UserRepository } from "../user.repository";

const RULE = "/*rbac:User*/ RULE_ON_ALIAS";

describe("UserRepository RBAC record access", () => {
  let repository: UserRepository;
  let neo4j: Mocked<Neo4jService>;
  let securityService: Mocked<SecurityService>;
  let userCypherService: Mocked<UserCypherService>;
  let cacheService: Mocked<CacheService>;
  let withRecordAccess: ReturnType<typeof vi.fn>;
  let order: string[];

  const userId = "user-1";

  beforeEach(async () => {
    order = [];

    neo4j = {
      initQuery: vi.fn().mockImplementation(() => ({
        query: "SEED",
        queryParams: { companyId: "cls-company", currentUserId: "caller-1" },
      })),
      readOne: vi.fn().mockResolvedValue({ id: userId, role: [] }),
      readMany: vi.fn().mockResolvedValue([]),
      writeOne: vi.fn().mockImplementation(async () => {
        order.push("write");
      }),
    } as unknown as Mocked<Neo4jService>;

    securityService = {
      recordAccess: vi.fn().mockReturnValue(RULE),
    } as unknown as Mocked<SecurityService>;

    userCypherService = {
      default: vi.fn().mockReturnValue("DEFAULT_MATCH"),
      returnStatement: vi.fn().mockReturnValue("RETURN user"),
    } as unknown as Mocked<UserCypherService>;

    cacheService = {
      deleteUserCache: vi.fn().mockImplementation(async () => {
        order.push("cache");
      }),
    } as unknown as Mocked<CacheService>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserRepository,
        { provide: Neo4jService, useValue: neo4j },
        { provide: SecurityService, useValue: securityService },
        { provide: ClsService, useValue: { get: vi.fn(), set: vi.fn(), has: vi.fn().mockReturnValue(false) } },
        { provide: UserCypherService, useValue: userCypherService },
        { provide: CacheService, useValue: cacheService },
      ],
    }).compile();

    repository = module.get(UserRepository);

    // withRecordAccess and runWrite (AbstractRepository) are spied on so the
    // write callback runs with no transaction, independent of their internals.
    withRecordAccess = vi
      .spyOn(repository, "withRecordAccess")
      .mockImplementation(async (_params, write) => write(null)) as unknown as ReturnType<typeof vi.fn>;
    vi.spyOn(repository as any, "runWrite").mockImplementation(async (query: any) => {
      await neo4j.writeOne(query);
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const readQuery = (fn: "readOne" | "readMany" = "readMany"): { query: string; queryParams: any } =>
    (neo4j[fn] as any).mock.calls[0][0];

  describe("caller reads apply the User rule", () => {
    it("findMany without a term uses default()", async () => {
      await repository.findMany({});

      expect(userCypherService.default).toHaveBeenCalledWith();
      expect(readQuery().query).toContain("DEFAULT_MATCH");
    });

    it("findMany with a term ends the fulltext WHERE with the rule on node", async () => {
      expect(UserDescriptor.fulltextIndexName).toBeTruthy();

      await repository.findMany({ term: "anna" });

      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "node", action: "read" });
      expect(readQuery().query).toMatch(
        /WHERE \(\$companyId IS NULL\s+OR EXISTS \{\s*MATCH \(node\)-\[:BELONGS_TO\]->\(company\)\s*\}\)\s+AND \/\*rbac:User\*\/ RULE_ON_ALIAS/,
      );
    });

    it("findManyByCompany keeps $currentUserId, binds the requested company, applies the rule, and still filters isDeleted and the term", async () => {
      await repository.findManyByCompany({ companyId: "requested-company", term: "anna", isDeleted: true });

      const { query, queryParams } = readQuery();
      // No initQuery preamble: it would also require a platform administrator
      // to belong to the listed company.
      expect(query).not.toContain("SEED");
      expect(query).toMatch(/MATCH \(company:Company \{id: \$companyId\}\)\s*DEFAULT_MATCH/);
      expect(queryParams).toMatchObject({
        currentUserId: "caller-1",
        companyId: "requested-company",
        term: "anna",
        isDeleted: true,
      });
      expect(userCypherService.default).toHaveBeenCalledWith();
      expect(query).toContain("DEFAULT_MATCH");
      expect(query).toContain("AND user.isDeleted = $isDeleted");
      expect(query).toContain("AND toLower(user.name) CONTAINS toLower($term)");
      expect(query).toContain("RETURN user, user_role");
    });

    it("findInRole applies the rule on user, before the term, and keeps the role membership match", async () => {
      await repository.findInRole({ roleId: "r", term: "anna", cursor: {} as any });

      const { query } = readQuery();
      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "user", action: "read" });
      expect(query).not.toContain("/*rbac:exempt ");
      expect(query).toMatch(
        /MATCH \(user:User \{isDeleted: false\}\)-\[:BELONGS_TO\]->\(company\)\s+WHERE \/\*rbac:User\*\/ RULE_ON_ALIAS\s+AND toLower\(user\.name\) CONTAINS toLower\(\$term\)/,
      );
      expect(query).toMatch(/MATCH \(role_ms\)-\[:HAS_ROLE\]->\(role:Role \{id: \$roleId\}\)/);
    });

    it("findInRole without a term still applies the rule", async () => {
      await repository.findInRole({ roleId: "r", cursor: {} as any });

      expect(readQuery().query).toMatch(/WHERE \/\*rbac:User\*\/ RULE_ON_ALIAS/);
      expect(readQuery().query).not.toContain("toLower($term)");
    });

    it("findNotInRole ANDs the rule after the NOT EXISTS membership check, before the term", async () => {
      await repository.findNotInRole({ roleId: "r", term: "anna", cursor: {} as any });

      const { query } = readQuery();
      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "user", action: "read" });
      expect(query).not.toContain("/*rbac:exempt ");
      expect(query).toMatch(
        /WHERE NOT EXISTS \{[\s\S]*?-\[:HAS_ROLE\]->\(referenceRole\)[\s\S]*?\}\s+AND \/\*rbac:User\*\/ RULE_ON_ALIAS\s+AND toLower\(user\.name\) CONTAINS toLower\(\$term\)/,
      );
    });
  });

  describe("user reads that answer the caller apply the User rule", () => {
    it("findOneForAdmin applies the rule on user, keeps no company match and returns roles and company", async () => {
      await repository.findOneForAdmin({ userId });

      const { query, queryParams } = readQuery("readOne");
      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "user", action: "read" });
      expect(query).not.toContain("/*rbac:exempt ");
      expect(query).toMatch(/MATCH \(user:User \{id: \$userId\}\)\s+WHERE \/\*rbac:User\*\/ RULE_ON_ALIAS/);
      expect(query).not.toContain("MATCH (company:Company {id: $companyId})");
      expect(query).toContain("RETURN user, user_role, user_company");
      expect(queryParams).toMatchObject({ userId, currentUserId: "caller-1" });
    });

    it("findReadableByUserId is findByUserId's query with the rule on user and no exempt marker", async () => {
      await repository.findReadableByUserId({ userId });
      const readable = readQuery("readOne");

      expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "User", alias: "user", action: "read" });
      expect(readable.query).not.toContain("/*rbac:exempt ");
      expect(readable.query).toMatch(
        /MATCH \(user:User \{id: \$userId\}\)-\[:BELONGS_TO\]->\(company\)\s+WHERE \/\*rbac:User\*\/ RULE_ON_ALIAS/,
      );
      expect(readable.queryParams).toMatchObject({ userId, companyId: "cls-company", currentUserId: "caller-1" });

      await repository.findByUserId({ userId });
      const system = (neo4j.readOne as any).mock.calls[1][0];
      const strip = (q: string) =>
        q
          .replace(/\/\*rbac:exempt [^*]*\*\//, "")
          .replace(/WHERE \/\*rbac:User\*\/ RULE_ON_ALIAS/, "")
          .replace(/\s+/g, " ")
          .trim();
      expect(strip(readable.query)).toBe(strip(system.query));
    });

    it("findReadableByUserId binds an explicit company", async () => {
      await repository.findReadableByUserId({ userId, companyId: "other-company" });

      expect(readQuery("readOne").queryParams).toMatchObject({ companyId: "other-company" });
    });
  });

  describe("system reads carry the exempt marker (D-11)", () => {
    const cases: [string, () => Promise<unknown>, "readOne" | "readMany"][] = [
      ["findByEmail", () => repository.findByEmail({ email: "a@b.c" }), "readOne"],
      ["findByUserId", () => repository.findByUserId({ userId }), "readOne"],
      ["findAdminsByCompanyId", () => repository.findAdminsByCompanyId({ companyId: "c" }), "readMany"],
      ["findForLanguage", () => repository.findForLanguage({ userId }), "readOne"],
      ["findByCode", () => repository.findByCode({ code: "x" }), "readOne"],
      ["findForTwoFactorLogin", () => repository.findForTwoFactorLogin({ userId }), "readOne"],
      ["findPlatformAdministrators", () => repository.findPlatformAdministrators(), "readMany"],
      [
        "findCompanyAdminsByStripeCustomerId",
        () => repository.findCompanyAdminsByStripeCustomerId({ stripeCustomerId: "s" }),
        "readMany",
      ],
    ];

    it.each(cases)("%s contains /*rbac:exempt ", async (_name, call, fn) => {
      await call();

      expect(readQuery(fn).query).toContain("/*rbac:exempt ");
      expect(securityService.recordAccess).not.toHaveBeenCalled();
    });
  });

  describe("caller writes run through withRecordAccess", () => {
    const update = { ids: [userId], action: "update", afterCheck: true };

    it("putUser checks the user for update with an after-check, and the roles as related ids", async () => {
      await repository.putUser({ isAdmin: true, userId, email: "a@b.c", roles: ["role-a", "role-b"] });

      expect(withRecordAccess).toHaveBeenCalledWith(
        { ...update, relatedIds: [{ label: "Role", ids: ["role-a", "role-b"] }] },
        expect.any(Function),
      );
      expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
    });

    it("putUser passes no related ids when no roles are given", async () => {
      await repository.putUser({ isAdmin: true, userId, email: "a@b.c" });

      expect(withRecordAccess).toHaveBeenCalledWith(update, expect.any(Function));
    });

    it.each([
      ["patchAvatar", () => repository.patchAvatar({ userId, avatar: "a.png" })],
      ["patchLanguage", () => repository.patchLanguage({ userId, language: "it" })],
      ["patchRate", () => repository.patchRate({ userId, rate: 10 })],
      ["reactivate", () => repository.reactivate({ userId })],
      ["resetCode", () => repository.resetCode({ userId })],
    ] as [string, () => Promise<unknown>][])("%s checks the user for update with an after-check", async (_n, call) => {
      await call();

      expect(withRecordAccess).toHaveBeenCalledWith(update, expect.any(Function));
      expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
    });

    it("resetCode still reads the user back after the write", async () => {
      await repository.resetCode({ userId });

      expect(neo4j.readOne).toHaveBeenCalledTimes(1);
    });

    it("deleteUser checks the user for delete, with no after-check", async () => {
      await repository.deleteUser({ userId });

      expect(withRecordAccess).toHaveBeenCalledWith({ ids: [userId], action: "delete" }, expect.any(Function));
      expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
    });
  });

  describe("role changes clear the user's response cache (spec 5.10)", () => {
    it("addUserToRole clears the cache after the write", async () => {
      await repository.addUserToRole({ userId, roleId: "role-a" });

      expect(cacheService.deleteUserCache).toHaveBeenCalledWith(userId);
      expect(order).toEqual(["write", "cache"]);
    });

    it("removeUserFromRole clears the cache after the write", async () => {
      await repository.removeUserFromRole({ userId, roleId: "role-a" });

      expect(cacheService.deleteUserCache).toHaveBeenCalledWith(userId);
      expect(order).toEqual(["write", "cache"]);
    });
  });
});

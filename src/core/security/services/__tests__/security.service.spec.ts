import { vi, describe, it, expect, beforeEach, afterEach, type Mocked } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import { ForbiddenException, Logger } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { JwtService } from "@nestjs/jwt";
import { ClsService } from "nestjs-cls";
import { SecurityService, hashPassword, checkPassword } from "../security.service";
import { SystemRoles } from "../../../../common/constants/system.roles";
import { RbacRoleLoader } from "../../../../foundations/rbac/access/rbac-role.loader";

// Matrix under test:
//   Exam: student: [perm.read("student"), perm.update("student")], parent: perm.full
//   User: default: [perm.read, perm.update("id")]
const registry = vi.hoisted(() => {
  const pathActions: Record<string, string[]> = { Exam: ["read", "update"], User: ["update"] };
  const compiled: Record<string, string | null> = {
    student: "EXISTS { MATCH (ALIAS)-[:TAKEN_BY]->(:User {id: $currentUserId}) }",
    teacher: "EXISTS { MATCH (ALIAS)-[:GIVEN_BY]->(:User {id: $currentUserId}) }",
    broken: null,
  };
  return {
    pathActions: vi.fn((label: string) => new Set(pathActions[label] ?? [])),
    rule: vi.fn((params: { label: string; action: string; roleIds: readonly string[] }): true | false | string[] => {
      if (params.label !== "Exam") return true;
      if (params.roleIds.includes("parent")) return true;
      if (params.roleIds.includes("student") && (params.action === "read" || params.action === "update"))
        return ["student"];
      return false;
    }),
    compiledAlternatives: vi.fn((params: { label: string; path: string; alias: string }) => {
      const cypher = compiled[params.path];
      return cypher ? cypher.replace("ALIAS", params.alias) : null;
    }),
  };
});

vi.mock("../../../../foundations/rbac/access/rbac-access.registry", () => ({
  RbacAccessRegistry: registry,
}));

describe("SecurityService", () => {
  let service: SecurityService;
  let mockJwtService: Mocked<JwtService>;
  let mockClsService: Mocked<ClsService>;

  const TEST_IDS = {
    userId: "user-123",
    companyId: "company-456",
  };

  const TEST_JWT_TOKEN = "test.jwt.token";

  beforeEach(async () => {
    vi.clearAllMocks();

    mockJwtService = {
      sign: vi.fn().mockReturnValue(TEST_JWT_TOKEN),
      decode: vi.fn(),
    } as any;

    mockClsService = {
      get: vi.fn(),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SecurityService,
        { provide: JwtService, useValue: mockJwtService },
        { provide: ClsService, useValue: mockClsService },
      ],
    }).compile();

    service = module.get<SecurityService>(SecurityService);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("hashPassword", () => {
    it("should hash a password", async () => {
      const password = "testPassword123";

      const hash = await hashPassword(password);

      expect(hash).toBeDefined();
      expect(hash).not.toBe(password);
      expect(hash.startsWith("$2")).toBe(true); // bcrypt hash prefix
    });

    it("should generate different hashes for the same password", async () => {
      const password = "testPassword123";

      const hash1 = await hashPassword(password);
      const hash2 = await hashPassword(password);

      expect(hash1).not.toBe(hash2);
    });
  });

  describe("checkPassword", () => {
    it("should return true for matching password and hash", async () => {
      const password = "testPassword123";
      const hash = await hashPassword(password);

      const result = await checkPassword(password, hash);

      expect(result).toBe(true);
    });

    it("should return false for non-matching password", async () => {
      const password = "testPassword123";
      const wrongPassword = "wrongPassword456";
      const hash = await hashPassword(password);

      const result = await checkPassword(wrongPassword, hash);

      expect(result).toBe(false);
    });
  });

  describe("refreshTokenExpiration", () => {
    it("should return a date 7 days from now", () => {
      const now = Date.now();
      vi.setSystemTime(now);

      const expiration = service.refreshTokenExpiration;

      const expectedTime = now + 7 * 24 * 60 * 60 * 1000;
      expect(expiration.getTime()).toBe(expectedTime);

      vi.useRealTimers();
    });
  });

  describe("tokenExpiration", () => {
    it("should return a date 24 hours from now", () => {
      const now = Date.now();
      vi.setSystemTime(now);

      const expiration = service.tokenExpiration;

      const expectedTime = now + 24 * 60 * 60 * 1000;
      expect(expiration.getTime()).toBe(expectedTime);

      vi.useRealTimers();
    });
  });

  describe("signJwt", () => {
    it("should sign a JWT with user information", () => {
      const params = {
        userId: TEST_IDS.userId,
        roles: [SystemRoles.Administrator],
        companyId: TEST_IDS.companyId,
        features: ["feature1", "feature2"],
        userName: "Test User",
      };

      const result = service.signJwt(params);

      expect(result).toBe(TEST_JWT_TOKEN);
      expect(mockJwtService.sign).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        roles: [SystemRoles.Administrator],
        companyId: TEST_IDS.companyId,
        features: ["feature1", "feature2"],
        userName: "Test User",
        expiration: expect.any(Date),
      });
    });

    it("should sign a JWT without userName when not provided", () => {
      const params = {
        userId: TEST_IDS.userId,
        roles: [],
        companyId: TEST_IDS.companyId,
        features: [],
      };

      service.signJwt(params);

      expect(mockJwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_IDS.userId,
          userName: undefined,
        }),
      );
    });
  });

  describe("invitationSelectionTokenExpiration", () => {
    it("should return a date 10 minutes from now", () => {
      const now = Date.now();
      vi.setSystemTime(now);

      const expiration = service.invitationSelectionTokenExpiration;

      const expectedTime = now + 10 * 60 * 1000;
      expect(expiration.getTime()).toBe(expectedTime);

      vi.useRealTimers();
    });
  });

  describe("signInvitationSelectionJwt", () => {
    it("should sign a JWT with userId and invitation-selection scope", () => {
      const result = service.signInvitationSelectionJwt({ userId: TEST_IDS.userId });

      expect(result).toBe(TEST_JWT_TOKEN);
      expect(mockJwtService.sign).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        scope: "invitation-selection",
        expiration: expect.any(Date),
      });
    });
  });

  describe("companySelectionTokenExpiration", () => {
    it("should return a date 10 minutes from now", () => {
      const now = Date.now();
      vi.setSystemTime(now);

      const expiration = service.companySelectionTokenExpiration;

      const expectedTime = now + 10 * 60 * 1000;
      expect(expiration.getTime()).toBe(expectedTime);

      vi.useRealTimers();
    });
  });

  describe("signCompanySelectionJwt", () => {
    it("signs a company-selection token with the selection scope", () => {
      service.signCompanySelectionJwt({ userId: "user-1" });

      expect(mockJwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "user-1", scope: "company-selection" }),
      );
    });

    it("should sign a JWT with a ~10 minute expiration and return the token", () => {
      const now = Date.now();
      vi.setSystemTime(now);

      const result = service.signCompanySelectionJwt({ userId: TEST_IDS.userId });

      expect(result).toBe(TEST_JWT_TOKEN);
      expect(mockJwtService.sign).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        scope: "company-selection",
        expiration: expect.any(Date),
      });
      const payload = mockJwtService.sign.mock.calls[0][0] as { expiration: Date };
      expect(payload.expiration.getTime()).toBe(now + 10 * 60 * 1000);

      vi.useRealTimers();
    });
  });

  describe("decodeJwt", () => {
    it("should return the decoded payload of a signed token", () => {
      const payload = { userId: TEST_IDS.userId, companyId: TEST_IDS.companyId, scope: "company-selection" };
      mockJwtService.decode.mockReturnValue(payload);

      const token = service.signCompanySelectionJwt({ userId: TEST_IDS.userId });
      const result = service.decodeJwt(token);

      expect(mockJwtService.decode).toHaveBeenCalledWith(TEST_JWT_TOKEN);
      expect(result).toEqual(payload);
    });
  });

  describe("isCurrentUserCompanyAdmin", () => {
    it("should return true when companyConfigurations has CompanyAdministrator role", () => {
      mockClsService.get.mockReturnValue({ hasRole: (role: string) => role === SystemRoles.CompanyAdministrator });

      const result = service.isCurrentUserCompanyAdmin();

      expect(result).toBe(true);
    });

    it("should return false when companyConfigurations does not have CompanyAdministrator role", () => {
      mockClsService.get.mockReturnValue({ hasRole: () => false });

      const result = service.isCurrentUserCompanyAdmin();

      expect(result).toBe(false);
    });

    it("should return false when companyConfigurations is not set", () => {
      mockClsService.get.mockReturnValue(undefined);

      const result = service.isCurrentUserCompanyAdmin();

      expect(result).toBe(false);
    });
  });

  describe("validateAdmin", () => {
    it("should not throw when user has Administrator role", () => {
      const user = {
        roles: [SystemRoles.Administrator],
      };

      expect(() => service.validateAdmin({ user })).not.toThrow();
    });

    it("should not throw when user has CompanyAdministrator role", () => {
      const user = {
        roles: [SystemRoles.CompanyAdministrator],
      };

      expect(() => service.validateAdmin({ user })).not.toThrow();
    });

    it("should throw when user has no admin roles", () => {
      const user = {
        roles: ["some-other-role"],
      };

      expect(() => service.validateAdmin({ user })).toThrow("User is not an admin");
    });

    it("should throw when user has no roles", () => {
      const user = {
        roles: [],
      };

      expect(() => service.validateAdmin({ user })).toThrow("User is not an admin");
    });

    it("should throw when user is undefined", () => {
      expect(() => service.validateAdmin({ user: undefined })).toThrow("User is not an admin");
    });

    it("throws a 403 ForbiddenException, not a plain Error (which would surface as 500)", () => {
      expect(() => service.validateAdmin({ user: { roles: ["some-other-role"] } })).toThrow(ForbiddenException);
    });
  });

  describe("isUserInRoles", () => {
    it("should return true when user has one of the specified roles", () => {
      const user = {
        roles: [SystemRoles.Administrator, "other-role"],
      };

      const result = service.isUserInRoles({
        user,
        roles: [SystemRoles.Administrator],
      });

      expect(result).toBe(true);
    });

    it("should return true when user has multiple matching roles", () => {
      const user = {
        roles: [SystemRoles.Administrator, SystemRoles.CompanyAdministrator],
      };

      const result = service.isUserInRoles({
        user,
        roles: [SystemRoles.Administrator, SystemRoles.CompanyAdministrator],
      });

      expect(result).toBe(true);
    });

    it("should return false when user has none of the specified roles", () => {
      const user = {
        roles: ["some-role"],
      };

      const result = service.isUserInRoles({
        user,
        roles: [SystemRoles.Administrator],
      });

      expect(result).toBe(false);
    });

    it("should return false when user is undefined", () => {
      const result = service.isUserInRoles({
        user: undefined,
        roles: [SystemRoles.Administrator],
      });

      expect(result).toBe(false);
    });

    it("should return false when user has no roles property", () => {
      const user = {};

      const result = service.isUserInRoles({
        user,
        roles: [SystemRoles.Administrator],
      });

      expect(result).toBe(false);
    });

    it("should return false when user.roles is empty", () => {
      const user = {
        roles: [],
      };

      const result = service.isUserInRoles({
        user,
        roles: [SystemRoles.Administrator],
      });

      expect(result).toBe(false);
    });
  });

  describe("userHasAccess", () => {
    it("should execute validator and return its result", () => {
      mockClsService.get.mockReturnValue(undefined);
      const validator = vi.fn().mockReturnValue("access-granted");

      const result = service.userHasAccess({ validator });

      expect(validator).toHaveBeenCalled();
      expect(result).toBe("access-granted");
    });

    it("should return empty string and skip validator when isAutomatedJob is true", () => {
      mockClsService.get.mockReturnValue(true);
      const validator = vi.fn();

      const result = service.userHasAccess({ validator });

      expect(validator).not.toHaveBeenCalled();
      expect(result).toBe("");
    });

    it("should pass through validator errors", () => {
      mockClsService.get.mockReturnValue(undefined);
      const validator = vi.fn().mockImplementation(() => {
        throw new Error("Access denied");
      });

      expect(() => service.userHasAccess({ validator })).toThrow("Access denied");
    });
  });
  describe("recordAccess", () => {
    let store: Record<string, unknown>;

    beforeEach(() => {
      store = { userId: TEST_IDS.userId };
      mockClsService.get.mockImplementation((key?: any) => store[key as string] as any);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("system: isAutomatedJob skips the rule", () => {
      store.isAutomatedJob = true;
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe("/*rbac:Exam system*/ true");
    });

    it("system: rbacSystem skips the rule", () => {
      store.rbacSystem = true;
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe("/*rbac:Exam system*/ true");
    });

    it("anonymous: no userId skips the rule", () => {
      delete store.userId;
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe(
        "/*rbac:Exam anonymous*/ true",
      );
    });

    it("no path for the action: true even with no rbacRoles (step 3 before step 4)", () => {
      expect(service.recordAccess({ label: "User", alias: "user", action: "read" })).toBe("/*rbac:User*/ true");
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "delete" })).toBe("/*rbac:Exam*/ true");
    });

    it("fail closed: userId set, rbacRoles unset, Exam read throws ForbiddenException and logs", () => {
      const errorSpy = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      expect(() => service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toThrow(ForbiddenException);
      expect(errorSpy).toHaveBeenCalledWith("rbac: roles not loaded for Exam read");
    });

    it("open rule: parent → true; no roles → true too, refusing is the gate's job", () => {
      store.rbacRoles = ["parent"];
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe("/*rbac:Exam*/ true");
      store.rbacRoles = [];
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe("/*rbac:Exam*/ true");
    });

    it("path: student read compiles the path over the alias", () => {
      store.rbacRoles = ["student"];
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe(
        "/*rbac:Exam*/ (EXISTS { MATCH (exam)-[:TAKEN_BY]->(:User {id: $currentUserId}) })",
      );
      expect(registry.rule).toHaveBeenCalledWith({ label: "Exam", action: "read", roleIds: ["student"] });
      expect(registry.compiledAlternatives).toHaveBeenCalledWith({ label: "Exam", path: "student", alias: "exam" });
    });

    it("path: two alternatives are joined with OR", () => {
      store.rbacRoles = ["student"];
      registry.rule.mockReturnValueOnce(["student", "teacher"]);
      expect(service.recordAccess({ label: "Exam", alias: "e", action: "read" })).toBe(
        "/*rbac:Exam*/ (EXISTS { MATCH (e)-[:TAKEN_BY]->(:User {id: $currentUserId}) } OR EXISTS { MATCH (e)-[:GIVEN_BY]->(:User {id: $currentUserId}) })",
      );
    });

    it("path: an alternative that does not compile becomes false inside the OR", () => {
      store.rbacRoles = ["student"];
      registry.rule.mockReturnValueOnce(["student", "broken"]);
      expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe(
        "/*rbac:Exam*/ (EXISTS { MATCH (exam)-[:TAKEN_BY]->(:User {id: $currentUserId}) } OR false)",
      );
    });

    describe("recordAccessApplies", () => {
      it("is true only in the path case", () => {
        store.rbacRoles = ["student"];
        expect(service.recordAccessApplies({ label: "Exam", action: "read" })).toBe(true);
        expect(service.recordAccessApplies({ label: "Exam", action: "delete" })).toBe(false);
        expect(service.recordAccessApplies({ label: "User", action: "read" })).toBe(false);

        store.rbacRoles = ["parent"];
        expect(service.recordAccessApplies({ label: "Exam", action: "read" })).toBe(false);

        store.rbacRoles = ["student"];
        store.rbacSystem = true;
        expect(service.recordAccessApplies({ label: "Exam", action: "read" })).toBe(false);

        delete store.rbacSystem;
        delete store.userId;
        expect(service.recordAccessApplies({ label: "Exam", action: "read" })).toBe(false);
      });

      it("throws like the fail-closed case", () => {
        const errorSpy = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
        expect(() => service.recordAccessApplies({ label: "Exam", action: "update" })).toThrow(ForbiddenException);
        expect(errorSpy).toHaveBeenCalledWith("rbac: roles not loaded for Exam update");
      });
    });

    describe("related labels (the gate never checked them)", () => {
      it("rule false: the related read filters to nothing, with the label marker", () => {
        store.rbacRoles = [];
        expect(service.recordAccess({ label: "Exam", alias: "related", action: "read", related: true })).toBe(
          "/*rbac:Exam*/ false",
        );
        expect(service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toBe(true);
        expect(service.recordAccessApplies({ label: "Exam", action: "read" })).toBe(false);
      });

      it("rule false on an action with no path is refused too when the roles are loaded", () => {
        store.rbacRoles = [];
        expect(service.recordAccess({ label: "Exam", alias: "related", action: "delete", related: true })).toBe(
          "/*rbac:Exam*/ false",
        );
      });

      it("own label: rule false stays open, the gate handles it", () => {
        store.rbacRoles = [];
        expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read" })).toBe("/*rbac:Exam*/ true");
        expect(service.recordAccess({ label: "Exam", alias: "exam", action: "read", related: false })).toBe(
          "/*rbac:Exam*/ true",
        );
      });

      it("rule true and paths behave as for the own label", () => {
        store.rbacRoles = ["parent"];
        expect(service.recordAccess({ label: "Exam", alias: "related", action: "read", related: true })).toBe(
          "/*rbac:Exam*/ true",
        );
        expect(service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toBe(false);
        store.rbacRoles = ["student"];
        expect(service.recordAccess({ label: "Exam", alias: "related", action: "read", related: true })).toBe(
          "/*rbac:Exam*/ (EXISTS { MATCH (related)-[:TAKEN_BY]->(:User {id: $currentUserId}) })",
        );
        expect(service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toBe(true);
      });

      it("a label with no module is never refused", () => {
        store.rbacRoles = [];
        expect(service.recordAccess({ label: "User", alias: "related", action: "read", related: true })).toBe(
          "/*rbac:User*/ true",
        );
        expect(service.recordAccessApplies({ label: "Tag", action: "read", related: true })).toBe(false);
      });

      it("system work and anonymous requests are never refused", () => {
        store.rbacRoles = [];
        store.isAutomatedJob = true;
        expect(service.recordAccess({ label: "Exam", alias: "related", action: "read", related: true })).toBe(
          "/*rbac:Exam system*/ true",
        );
        expect(service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toBe(false);
        delete store.isAutomatedJob;
        store.rbacSystem = true;
        expect(service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toBe(false);
        delete store.rbacSystem;
        delete store.userId;
        expect(service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toBe(false);
      });

      it("roles not loaded: open on an action with no path, fail closed on one with a path", () => {
        expect(service.recordAccessApplies({ label: "Exam", action: "delete", related: true })).toBe(false);
        const errorSpy = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
        expect(() => service.recordAccessApplies({ label: "Exam", action: "read", related: true })).toThrow(
          ForbiddenException,
        );
        expect(errorSpy).toHaveBeenCalledWith("rbac: roles not loaded for Exam read");
      });
    });

    describe("isRbacSystem", () => {
      it("is true under isAutomatedJob or rbacSystem, false otherwise", () => {
        expect(service.isRbacSystem()).toBe(false);
        store.isAutomatedJob = true;
        expect(service.isRbacSystem()).toBe(true);
        delete store.isAutomatedJob;
        store.rbacSystem = true;
        expect(service.isRbacSystem()).toBe(true);
      });
    });
  });

  describe("runAsSystem", () => {
    let cls: ClsService;
    let systemService: SecurityService;

    beforeEach(() => {
      cls = new ClsService(new AsyncLocalStorage());
      systemService = new SecurityService(mockJwtService, cls);
    });

    it("sets rbacSystem only inside fn and keeps the outer CLS values", async () => {
      await cls.run(async () => {
        cls.set("userId", TEST_IDS.userId);
        cls.set("companyId", TEST_IDS.companyId);

        const inside = await systemService.runAsSystem(async () => ({
          rbacSystem: cls.get("rbacSystem"),
          userId: cls.get("userId"),
          companyId: cls.get("companyId"),
        }));

        expect(inside).toEqual({ rbacSystem: true, userId: TEST_IDS.userId, companyId: TEST_IDS.companyId });
        expect(cls.get("rbacSystem")).toBeUndefined();
        expect(cls.get("userId")).toBe(TEST_IDS.userId);
      });
    });

    it("makes recordAccess skip the rule inside fn", async () => {
      await cls.run(async () => {
        cls.set("userId", TEST_IDS.userId);
        const text = await systemService.runAsSystem(async () =>
          systemService.recordAccess({ label: "Exam", alias: "exam", action: "read" }),
        );
        expect(text).toBe("/*rbac:Exam system*/ true");
        expect(systemService.isRbacSystem()).toBe(false);
      });
    });

    it("does not change userHasAccess", async () => {
      await cls.run(async () => {
        cls.set("userId", TEST_IDS.userId);
        const result = await systemService.runAsSystem(async () =>
          systemService.userHasAccess({ validator: () => "X" }),
        );
        expect(result).toBe("X");
      });
    });
  });

  describe("loadRoles", () => {
    it("delegates to RbacRoleLoader.load", async () => {
      const loader = { load: vi.fn().mockResolvedValue(undefined) } as unknown as Mocked<RbacRoleLoader>;
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          SecurityService,
          { provide: JwtService, useValue: mockJwtService },
          { provide: ClsService, useValue: mockClsService },
          { provide: RbacRoleLoader, useValue: loader },
        ],
      }).compile();

      await module.get(SecurityService).loadRoles();

      expect(loader.load).toHaveBeenCalledTimes(1);
    });

    it("throws when RbacRoleLoader is not available", async () => {
      await expect(service.loadRoles()).rejects.toThrow("rbac: RbacRoleLoader is not available");
    });
  });
});

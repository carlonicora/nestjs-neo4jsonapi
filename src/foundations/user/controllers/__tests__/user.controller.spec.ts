import { afterEach, beforeEach, describe, expect, it, vi, type Mocked } from "vitest";
// Mock problematic modules before any imports
vi.mock("../../../chunker/chunker.module", () => ({
  ChunkerModule: class {},
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({}));

// Mock the guards to avoid dependency resolution issues
vi.mock("../../../../common/guards/jwt.auth.guard", () => ({
  JwtAuthGuard: class MockJwtAuthGuard {
    canActivate = vi.fn().mockReturnValue(true);
  },
}));

// Mock the barrel export to provide only what we need
vi.mock("@carlonicora/nestjs-neo4jsonapi", () => {
  const actual = vi.importActual("@carlonicora/nestjs-neo4jsonapi");

  return {
    ...actual,
    companyMeta: {
      type: "companies",
      endpoint: "companies",
      nodeName: "company",
      labelName: "Company",
    },
  };
});

// Mock relevancy service to avoid import issues
vi.mock("../../../relevancy/services/relevancy.service", () => ({
  RelevancyService: vi.fn().mockImplementation(() => ({
    findRelevantUsers: vi.fn(),
  })),
}));

import { ForbiddenException, HttpException, HttpStatus, PreconditionFailedException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { FastifyReply } from "fastify";
import { ClsService } from "nestjs-cls";
import { RoleId } from "../../../../common/constants/system.roles";
import { AuthenticatedRequest } from "../../../../common/interfaces/authenticated.request.interface";
import { CacheService } from "../../../../core/cache/services/cache.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { CompanyService } from "../../../company/services/company.service";
import { RelevancyService } from "../../../relevancy/services/relevancy.service";
import { UserCypherService } from "../../services/user.cypher.service";
import { UserService } from "../../services/user.service";
import { UserController } from "../user.controller";
import {
  JsonApiSingleDocument,
  JsonApiListDocument,
} from "../../../../core/jsonapi/interfaces/jsonapi.document.interface";

describe("UserController", () => {
  let controller: UserController;
  let userService: Mocked<UserService>;
  let securityService: Mocked<SecurityService>;
  let companyService: Mocked<CompanyService>;
  let cacheService: Mocked<CacheService>;
  let clsService: Mocked<ClsService>;
  let relevancyService: Mocked<RelevancyService<any>>;
  let cypherService: Mocked<UserCypherService>;
  let mockReply: Mocked<FastifyReply>;

  // Test data constants
  const TEST_IDS = {
    companyId: "660e8400-e29b-41d4-a716-446655440001",
    userId: "550e8400-e29b-41d4-a716-446655440001",
    adminUserId: "550e8400-e29b-41d4-a716-446655440003",
    otherCompanyId: "660e8400-e29b-41d4-a716-446655440099",
    roleId: "770e8400-e29b-41d4-a716-446655440001",
    contentId: "880e8400-e29b-41d4-a716-446655440001",
  };

  const MOCK_USER_RESPONSE: JsonApiSingleDocument = {
    data: {
      type: "users",
      id: TEST_IDS.userId,
      attributes: {
        email: "test@example.com",
        firstName: "Test",
        lastName: "User",
      },
    },
  };

  const MOCK_USERS_LIST_RESPONSE: JsonApiListDocument = {
    data: [MOCK_USER_RESPONSE.data],
    meta: { total: 1 },
  };

  // Create a mock authenticated request
  const createMockRequest = (
    userId: string = TEST_IDS.userId,
    companyId: string = TEST_IDS.companyId,
    isAdmin: boolean = false,
    params: Record<string, string> = {},
  ): AuthenticatedRequest => {
    return {
      user: {
        userId,
        companyId,
        roles: isAdmin ? [RoleId.Administrator] : [],
      },
      params,
    } as unknown as AuthenticatedRequest;
  };

  // A request from a caller holding exactly `roles` (JWT role ids).
  const requestAs = (params: {
    userId: string;
    roles: string[];
    companyId?: string;
    routeParams?: Record<string, string>;
  }): any => ({
    user: { userId: params.userId, companyId: params.companyId ?? TEST_IDS.companyId, roles: params.roles },
    params: params.routeParams ?? {},
  });

  // Create a mock Fastify reply
  const createMockReply = (): Mocked<FastifyReply> => {
    const reply = {
      send: vi.fn().mockReturnThis(),
      status: vi.fn().mockReturnThis(),
      code: vi.fn().mockReturnThis(),
      header: vi.fn().mockReturnThis(),
    } as unknown as Mocked<FastifyReply>;
    return reply;
  };

  beforeEach(async () => {
    const mockUserService = {
      findMany: vi.fn(),
      findByContentIds: vi.fn(),
      findByUserId: vi.fn(),
      findReadableByUserId: vi.fn(),
      findOneForAdmin: vi.fn(),
      findFullUser: vi.fn(),
      findByEmail: vi.fn(),
      findByEmailInCompany: vi.fn(),
      findManyByCompany: vi.fn(),
      expectNotExists: vi.fn(),
      createUser: vi.fn(),
      putUser: vi.fn(),
      reactivate: vi.fn(),
      patchRate: vi.fn(),
      patchAvatar: vi.fn(),
      patchLanguage: vi.fn(),
      sendInvitationEmail: vi.fn(),
      deleteUser: vi.fn(),
      findInRole: vi.fn(),
      findNotInRole: vi.fn(),
      addUserToRole: vi.fn(),
      removeUserFromRole: vi.fn(),
    };

    const mockSecurityService = {
      isUserInRoles: vi.fn(),
      validateAdmin: vi.fn(),
    };

    const mockCompanyService = {
      validate: vi.fn(),
      createCompanyFromDTO: vi.fn(),
    };

    const mockCacheService = {
      invalidateByType: vi.fn(),
      invalidateByElement: vi.fn(),
    };

    const mockClsService = {
      set: vi.fn(),
      get: vi.fn(),
    };

    const mockRelevancyService = {
      findRelevantUsers: vi.fn(),
    };

    const mockCypherService = {};

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserController],
      providers: [
        { provide: UserService, useValue: mockUserService },
        { provide: SecurityService, useValue: mockSecurityService },
        { provide: CompanyService, useValue: mockCompanyService },
        { provide: CacheService, useValue: mockCacheService },
        { provide: ClsService, useValue: mockClsService },
        { provide: RelevancyService, useValue: mockRelevancyService },
        { provide: UserCypherService, useValue: mockCypherService },
      ],
    }).compile();

    controller = module.get<UserController>(UserController);
    userService = module.get(UserService);
    securityService = module.get(SecurityService);
    companyService = module.get(CompanyService);
    cacheService = module.get(CacheService);
    clsService = module.get(ClsService);
    relevancyService = module.get(RelevancyService);
    cypherService = module.get(UserCypherService);

    mockReply = createMockReply();

    // Real role semantics by default; individual legacy tests still override it
    // with mockReturnValue.
    securityService.isUserInRoles.mockImplementation(
      ({ user, roles }: { user: any; roles: string[] }) =>
        !!user?.roles && roles.some((role: string) => user.roles.includes(role)),
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /users", () => {
    it("should find users by search as non-admin", async () => {
      const req = createMockRequest();
      const mockQuery = { page: { size: 10, number: 1 } };
      securityService.isUserInRoles.mockReturnValue(false);
      userService.findMany.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      await controller.findBySearch(req, mockReply, mockQuery, "test", false, undefined);

      expect(userService.findMany).toHaveBeenCalledWith({
        query: mockQuery,
        term: "test",
        isAdmin: false,
        includeDeleted: false,
      });
      expect(mockReply.send).toHaveBeenCalledWith(MOCK_USERS_LIST_RESPONSE);
    });

    it("should find users by search as admin", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true);
      const mockQuery = {};
      securityService.isUserInRoles.mockReturnValue(true);
      userService.findMany.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      await controller.findBySearch(req, mockReply, mockQuery, undefined, true, undefined);

      expect(userService.findMany).toHaveBeenCalledWith({
        query: mockQuery,
        term: undefined,
        isAdmin: true,
        includeDeleted: true,
      });
    });

    it("should find users by contentIds when provided", async () => {
      const req = createMockRequest();
      const mockQuery = {};
      const contentIds = "content1,content2,content3";
      securityService.isUserInRoles.mockReturnValue(false);
      userService.findByContentIds.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      await controller.findBySearch(req, mockReply, mockQuery, undefined, false, contentIds);

      expect(userService.findByContentIds).toHaveBeenCalledWith({
        contentIds: ["content1", "content2", "content3"],
        query: mockQuery,
      });
      expect(userService.findMany).not.toHaveBeenCalled();
    });
  });

  describe("GET /users/:userId", () => {
    it("should find user by userId", async () => {
      const req = createMockRequest();
      securityService.isUserInRoles.mockReturnValue(false);
      userService.findReadableByUserId.mockResolvedValue(MOCK_USER_RESPONSE);

      const result = await controller.findOneByUserId(req, TEST_IDS.userId);

      expect(userService.findReadableByUserId).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(result).toEqual(MOCK_USER_RESPONSE);
    });

    it("should resolve 'me' to current user id", async () => {
      const req = createMockRequest();
      securityService.isUserInRoles.mockReturnValue(false);
      userService.findReadableByUserId.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.findOneByUserId(req, "me");

      expect(userService.findReadableByUserId).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
    });

    it("should use admin method for administrator", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true);
      securityService.isUserInRoles.mockReturnValue(true);
      userService.findOneForAdmin.mockResolvedValue(MOCK_USER_RESPONSE);

      const result = await controller.findOneByUserId(req, TEST_IDS.userId);

      expect(userService.findOneForAdmin).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(result).toEqual(MOCK_USER_RESPONSE);
    });
  });

  describe("GET /users/me/full", () => {
    it("should get full user for current user", async () => {
      const req = createMockRequest();
      userService.findFullUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.findFullUser(req, mockReply);

      expect(userService.findFullUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(mockReply.send).toHaveBeenCalledWith(MOCK_USER_RESPONSE);
    });
  });

  describe("GET /users/email/:email", () => {
    const email = "test@example.com";

    it("is restricted to administrators", () => {
      expect(Reflect.getMetadata("roles", UserController.prototype.findOneByEmail)).toEqual([
        RoleId.Administrator,
        RoleId.CompanyAdministrator,
      ]);
    });

    it("binds a company administrator's lookup to their own company", async () => {
      userService.findByEmailInCompany.mockResolvedValue(MOCK_USER_RESPONSE);

      const result = await controller.findOneByEmail(
        requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] }),
        email,
      );

      expect(userService.findByEmailInCompany).toHaveBeenCalledWith({ email, companyId: TEST_IDS.companyId });
      expect(result).toEqual(MOCK_USER_RESPONSE);
    });

    it("lets a platform administrator look up across companies", async () => {
      userService.findByEmailInCompany.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.findOneByEmail(
        requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.Administrator] }),
        email,
      );

      expect(userService.findByEmailInCompany).toHaveBeenCalledWith({ email });
    });

    it("refuses a company administrator with no company in context", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      req.user.companyId = undefined;

      await expect(controller.findOneByEmail(req, email)).rejects.toBeInstanceOf(ForbiddenException);
      expect(userService.findByEmailInCompany).not.toHaveBeenCalled();
    });
  });

  describe("GET /companies/:companyId/users", () => {
    it("should find users by company", async () => {
      const req = createMockRequest();
      const mockQuery = {};
      userService.findManyByCompany.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      await controller.findByCompany(req, mockReply, TEST_IDS.companyId, mockQuery, "test", false, false);

      expect(clsService.set).toHaveBeenCalledWith("companyId", TEST_IDS.companyId);
      expect(userService.findManyByCompany).toHaveBeenCalledWith({
        query: mockQuery,
        term: "test",
        isDeleted: false,
        includeDeleted: false,
        companyId: TEST_IDS.companyId,
      });
      expect(mockReply.send).toHaveBeenCalledWith(MOCK_USERS_LIST_RESPONSE);
    });

    it("refuses with 403 a company other than the caller's own", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });

      await expect(
        controller.findByCompany(req, mockReply, TEST_IDS.otherCompanyId, {}, undefined, false, false),
      ).rejects.toThrow(ForbiddenException);

      expect(clsService.set).not.toHaveBeenCalled();
      expect(userService.findManyByCompany).not.toHaveBeenCalled();
    });

    it("lets a platform administrator list any company", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.Administrator] });
      userService.findManyByCompany.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      await controller.findByCompany(req, mockReply, TEST_IDS.otherCompanyId, {}, undefined, false, false);

      expect(clsService.set).toHaveBeenCalledWith("companyId", TEST_IDS.otherCompanyId);
      expect(userService.findManyByCompany).toHaveBeenCalled();
    });
  });

  describe("POST /users", () => {
    const createBody = {
      data: {
        type: "users",
        attributes: {
          email: "new@example.com",
          firstName: "New",
          lastName: "User",
        },
        relationships: {
          company: {
            data: { type: "companies", id: TEST_IDS.companyId },
          },
        },
      },
      included: [],
    };

    it("should create user with existing company", async () => {
      const req = createMockRequest();
      userService.expectNotExists.mockResolvedValue(undefined);
      companyService.validate.mockResolvedValue(undefined);
      userService.createUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.createUser(req, createBody as any, mockReply, "en");

      expect(userService.expectNotExists).toHaveBeenCalledWith({ email: "new@example.com" });
      expect(companyService.validate).toHaveBeenCalledWith({ companyId: TEST_IDS.companyId });
      expect(userService.createUser).toHaveBeenCalledWith({
        data: createBody.data,
        forceCompanyAdmin: false,
        language: "en",
      });
      expect(mockReply.send).toHaveBeenCalledWith(MOCK_USER_RESPONSE);
      expect(cacheService.invalidateByType).toHaveBeenCalledWith("users");
    });

    const NEW_COMPANY_ID = "660e8400-e29b-41d4-a716-446655440077";
    const withIncludedCompany = (companyRelationshipId?: string) => ({
      data: {
        ...createBody.data,
        relationships: companyRelationshipId
          ? { company: { data: { type: "companies", id: companyRelationshipId } } }
          : {},
      },
      included: [{ type: "companies", id: NEW_COMPANY_ID, attributes: { name: "New Company" } }],
    });

    it("lets a platform administrator create a user with a new company, as its company administrator", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.Administrator] });
      const body = withIncludedCompany();
      userService.expectNotExists.mockResolvedValue(undefined);
      companyService.createCompanyFromDTO.mockResolvedValue(undefined);
      userService.createUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.createUser(req, body as any, mockReply, undefined);

      expect(companyService.createCompanyFromDTO).toHaveBeenCalledWith({ data: body.included[0] });
      const created = userService.createUser.mock.calls[0][0];
      expect(created.forceCompanyAdmin).toBe(true);
      // The user always lands in the company just created.
      expect(created.data.relationships.company.data.id).toBe(NEW_COMPANY_ID);
    });

    it("refuses a company administrator creating a company with a user", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });

      await expect(
        controller.createUser(req, withIncludedCompany() as any, mockReply, undefined),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(companyService.createCompanyFromDTO).not.toHaveBeenCalled();
      expect(userService.createUser).not.toHaveBeenCalled();
    });

    it("refuses a new company whose user is related to another, existing company", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.Administrator] });

      await expect(
        controller.createUser(req, withIncludedCompany(TEST_IDS.otherCompanyId) as any, mockReply, undefined),
      ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
      expect(companyService.createCompanyFromDTO).not.toHaveBeenCalled();
      expect(userService.createUser).not.toHaveBeenCalled();
    });

    it("creates the user with an existing company when the request has no included", async () => {
      const req = createMockRequest();
      const { included: _included, ...bodyWithoutIncluded } = createBody;
      userService.expectNotExists.mockResolvedValue(undefined);
      companyService.validate.mockResolvedValue(undefined);
      userService.createUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.createUser(req, bodyWithoutIncluded as any, mockReply, "en");

      expect(companyService.validate).toHaveBeenCalledWith({ companyId: TEST_IDS.companyId });
      expect(userService.createUser).toHaveBeenCalled();
    });

    it("refuses with 400 a user with neither a company relationship nor an included company", async () => {
      const req = createMockRequest();
      const body = { data: { type: "users", attributes: { email: "new@example.com" } } };
      userService.expectNotExists.mockResolvedValue(undefined);

      await expect(controller.createUser(req, body as any, mockReply, "en")).rejects.toMatchObject({
        status: 400,
      });
      expect(companyService.validate).not.toHaveBeenCalled();
      expect(userService.createUser).not.toHaveBeenCalled();
    });

    it("refuses with 403 a CompanyAdministrator creating a user in another company", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      const body = {
        ...createBody,
        data: {
          ...createBody.data,
          relationships: { company: { data: { type: "companies", id: TEST_IDS.otherCompanyId } } },
        },
      };
      userService.expectNotExists.mockResolvedValue(undefined);

      await expect(controller.createUser(req, body as any, mockReply, "en")).rejects.toThrow(ForbiddenException);
      expect(companyService.validate).not.toHaveBeenCalled();
      expect(userService.createUser).not.toHaveBeenCalled();
    });

    it("lets a platform administrator create a user in any company", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.Administrator] });
      const body = {
        ...createBody,
        data: {
          ...createBody.data,
          relationships: { company: { data: { type: "companies", id: TEST_IDS.otherCompanyId } } },
        },
      };
      userService.expectNotExists.mockResolvedValue(undefined);
      userService.createUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.createUser(req, body as any, mockReply, "en");

      expect(userService.createUser).toHaveBeenCalled();
    });

    it("rejects a taken email without returning the existing user", async () => {
      const req = createMockRequest();
      const conflict = new HttpException("A user with the given email already exists", HttpStatus.CONFLICT);
      userService.expectNotExists.mockRejectedValue(conflict);

      await expect(controller.createUser(req, createBody as any, mockReply, undefined)).rejects.toBe(conflict);

      expect(userService.findByEmail).not.toHaveBeenCalled();
      expect(userService.findByEmailInCompany).not.toHaveBeenCalled();
      expect(userService.createUser).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });
  });

  describe("PUT /users/:userId", () => {
    const updateBody = {
      data: {
        type: "users",
        id: TEST_IDS.userId,
        attributes: {
          firstName: "Updated",
        },
      },
    };

    it("should update own user without admin check", async () => {
      const req = createMockRequest(TEST_IDS.userId, TEST_IDS.companyId, false, { userId: TEST_IDS.userId });
      securityService.isUserInRoles.mockReturnValue(false);
      userService.putUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.put(req, TEST_IDS.userId, updateBody as any, mockReply);

      expect(securityService.validateAdmin).not.toHaveBeenCalled();
      expect(userService.putUser).toHaveBeenCalledWith({
        data: updateBody.data,
        isAdmin: false,
        isCurrentUser: true,
      });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
    });

    it("lets a CompanyAdministrator update another user (scoped to the company by the repository)", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.CompanyAdministrator],
        routeParams: { userId: TEST_IDS.userId },
      });
      userService.putUser.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.put(req, TEST_IDS.userId, updateBody as any, mockReply);

      expect(userService.putUser).toHaveBeenCalledWith({
        data: updateBody.data,
        isAdmin: true,
        isCurrentUser: false,
      });
    });

    it("refuses with 403 a non-admin updating another user", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [], routeParams: { userId: TEST_IDS.userId } });

      await expect(controller.put(req, TEST_IDS.userId, updateBody as any, mockReply)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.putUser).not.toHaveBeenCalled();
    });

    it("refuses with 412 a body id that differs from the URL user", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.CompanyAdministrator],
        routeParams: { userId: TEST_IDS.adminUserId },
      });
      const body = { data: { ...updateBody.data, id: TEST_IDS.userId } };

      // URL is the caller's own id, body targets someone else: the takeover shape.
      await expect(controller.put(req, TEST_IDS.adminUserId, body as any, mockReply)).rejects.toThrow(
        PreconditionFailedException,
      );
      expect(userService.putUser).not.toHaveBeenCalled();
    });
  });

  describe("PATCH /users/:userId", () => {
    it("should reactivate user as admin", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true, { userId: TEST_IDS.userId });
      userService.reactivate.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.reactivateUser(req, TEST_IDS.userId, mockReply);

      expect(securityService.validateAdmin).toHaveBeenCalledWith({ user: req.user });
      expect(userService.reactivate).toHaveBeenCalledWith({ userId: TEST_IDS.userId, isPlatformAdmin: true });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
    });

    it("keeps a CompanyAdministrator's reactivation company-scoped", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.CompanyAdministrator],
        routeParams: { userId: TEST_IDS.userId },
      });
      userService.reactivate.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.reactivateUser(req, TEST_IDS.userId, mockReply);

      expect(userService.reactivate).toHaveBeenCalledWith({ userId: TEST_IDS.userId, isPlatformAdmin: false });
    });
  });

  describe("PATCH /users/:userId/avatar", () => {
    const avatarBody = (id: string) => ({ data: { type: "users", id, attributes: { avatar: "avatars/a.png" } } });

    it("lets a user set their own avatar (self, unscoped)", async () => {
      const req = requestAs({ userId: TEST_IDS.userId, roles: [], routeParams: { userId: TEST_IDS.userId } });
      const body = avatarBody(TEST_IDS.userId);
      userService.patchAvatar.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.updateUserAvatar(req, TEST_IDS.userId, body as any, mockReply);

      expect(userService.patchAvatar).toHaveBeenCalledWith({ data: body.data, isSelf: true });
      expect(mockReply.send).toHaveBeenCalledWith(MOCK_USER_RESPONSE);
    });

    it("lets a CompanyAdministrator set another user's avatar, company-scoped", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.CompanyAdministrator],
        routeParams: { userId: TEST_IDS.userId },
      });
      const body = avatarBody(TEST_IDS.userId);
      userService.patchAvatar.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.updateUserAvatar(req, TEST_IDS.userId, body as any, mockReply);

      expect(userService.patchAvatar).toHaveBeenCalledWith({ data: body.data, isSelf: false });
    });

    it("refuses with 403 a non-admin setting another user's avatar", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [], routeParams: { userId: TEST_IDS.userId } });

      await expect(
        controller.updateUserAvatar(req, TEST_IDS.userId, avatarBody(TEST_IDS.userId) as any, mockReply),
      ).rejects.toThrow(ForbiddenException);
      expect(userService.patchAvatar).not.toHaveBeenCalled();
    });

    it("refuses with 412 a body id that differs from the URL user", async () => {
      const req = requestAs({ userId: TEST_IDS.userId, roles: [], routeParams: { userId: TEST_IDS.userId } });

      await expect(
        controller.updateUserAvatar(req, TEST_IDS.userId, avatarBody(TEST_IDS.adminUserId) as any, mockReply),
      ).rejects.toThrow(PreconditionFailedException);
      expect(userService.patchAvatar).not.toHaveBeenCalled();
    });
  });

  describe("PATCH /users/:userId/rates", () => {
    it("should update user rates", async () => {
      const req = createMockRequest(TEST_IDS.userId, TEST_IDS.companyId, false, { userId: TEST_IDS.userId });
      const body = {
        data: {
          type: "users",
          id: TEST_IDS.userId,
          attributes: { hourlyRate: 100 },
        },
      };
      userService.patchRate.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.updateUserRates(req, TEST_IDS.userId, body as any, mockReply);

      expect(userService.patchRate).toHaveBeenCalledWith({ data: body.data, isPlatformAdmin: false });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
    });

    it("refuses with 412 a body id that differs from the URL user", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.CompanyAdministrator],
        routeParams: { userId: TEST_IDS.userId },
      });
      const body = { data: { type: "users", id: TEST_IDS.adminUserId, attributes: { rate: 1 } } };

      await expect(controller.updateUserRates(req, TEST_IDS.userId, body as any, mockReply)).rejects.toThrow(
        PreconditionFailedException,
      );
      expect(userService.patchRate).not.toHaveBeenCalled();
    });
  });

  describe("PATCH /users/:userId/language", () => {
    const languageBody = (id: string) => ({
      data: { type: "users", id, attributes: { language: "it" } },
    });

    it("throws ForbiddenException when the caller is not the target user", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true, { userId: TEST_IDS.userId });

      await expect(
        controller.updateUserLanguage(req, TEST_IDS.userId, languageBody(TEST_IDS.userId) as any, mockReply),
      ).rejects.toThrow(ForbiddenException);

      expect(userService.patchLanguage).not.toHaveBeenCalled();
    });

    it("saves the caller's own language and sends the user", async () => {
      const req = createMockRequest(TEST_IDS.userId, TEST_IDS.companyId, false, { userId: TEST_IDS.userId });
      const body = languageBody(TEST_IDS.userId);
      securityService.isUserInRoles.mockReturnValue(false);
      userService.patchLanguage.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.updateUserLanguage(req, TEST_IDS.userId, body as any, mockReply);

      expect(userService.patchLanguage).toHaveBeenCalledWith({ data: body.data, isAdmin: false });
      expect(mockReply.send).toHaveBeenCalledWith(MOCK_USER_RESPONSE);
    });

    it("tells the service when the caller is a platform administrator", async () => {
      const req = createMockRequest(TEST_IDS.userId, TEST_IDS.companyId, false, { userId: TEST_IDS.userId });
      const body = languageBody(TEST_IDS.userId);
      securityService.isUserInRoles.mockReturnValue(true);
      userService.patchLanguage.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.updateUserLanguage(req, TEST_IDS.userId, body as any, mockReply);

      expect(userService.patchLanguage).toHaveBeenCalledWith({ data: body.data, isAdmin: true });
    });

    it("rejects a body id that differs from the URL user", async () => {
      const req = createMockRequest(TEST_IDS.userId, TEST_IDS.companyId, false, { userId: TEST_IDS.userId });

      await expect(
        controller.updateUserLanguage(req, TEST_IDS.userId, languageBody(TEST_IDS.adminUserId) as any, mockReply),
      ).rejects.toThrow(PreconditionFailedException);

      expect(userService.patchLanguage).not.toHaveBeenCalled();
    });
  });

  describe("POST /users/:userId/send-invitation-email", () => {
    it("should send invitation email as admin", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true, { userId: TEST_IDS.userId });
      userService.sendInvitationEmail.mockResolvedValue(undefined);

      await controller.sendInvitationEmail(req, TEST_IDS.userId);

      expect(securityService.validateAdmin).toHaveBeenCalledWith({ user: req.user });
      expect(userService.sendInvitationEmail).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
    });
  });

  describe("DELETE /users/:userId", () => {
    it("lets a CompanyAdministrator delete, scoped to their company", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.CompanyAdministrator],
        routeParams: { userId: TEST_IDS.userId },
      });
      userService.deleteUser.mockResolvedValue(undefined);

      await controller.delete(req, TEST_IDS.userId);

      expect(userService.deleteUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId, isPlatformAdmin: false });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
    });

    it("lets a platform administrator delete any user", async () => {
      const req = requestAs({
        userId: TEST_IDS.adminUserId,
        roles: [RoleId.Administrator],
        routeParams: { userId: TEST_IDS.userId },
      });

      await controller.delete(req, TEST_IDS.userId);

      expect(userService.deleteUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId, isPlatformAdmin: true });
    });

    it("refuses with 403 a non-admin, even on their own user", async () => {
      const req = requestAs({ userId: TEST_IDS.userId, roles: [], routeParams: { userId: TEST_IDS.userId } });

      await expect(controller.delete(req, TEST_IDS.userId)).rejects.toThrow(ForbiddenException);
      expect(userService.deleteUser).not.toHaveBeenCalled();
    });
  });

  // Spec 5.6 (C1): the controller's self-or-admin checks stay alongside the
  // repository's record rule. A non-admin acting on another user is refused
  // here, before any service call.
  describe("record-level checks kept alongside RBAC paths", () => {
    const otherUser = () =>
      requestAs({ userId: TEST_IDS.adminUserId, roles: [], routeParams: { userId: TEST_IDS.userId } });
    const body = (attributes: Record<string, unknown>) => ({
      data: { type: "users", id: TEST_IDS.userId, attributes },
    });
    const noServiceCall = () => {
      for (const fn of Object.values(userService)) expect(fn).not.toHaveBeenCalled();
    };

    it("PUT refuses a non-admin editing another user before any service call", async () => {
      await expect(controller.put(otherUser(), TEST_IDS.userId, body({ name: "x" }) as any, mockReply)).rejects.toThrow(
        ForbiddenException,
      );
      noServiceCall();
    });

    it("PATCH avatar refuses a non-admin on another user before any service call", async () => {
      await expect(
        controller.updateUserAvatar(otherUser(), TEST_IDS.userId, body({ avatar: "a.png" }) as any, mockReply),
      ).rejects.toThrow(ForbiddenException);
      noServiceCall();
    });

    it("PATCH language refuses a non-admin on another user before any service call", async () => {
      await expect(
        controller.updateUserLanguage(otherUser(), TEST_IDS.userId, body({ language: "it" }) as any, mockReply),
      ).rejects.toThrow(ForbiddenException);
      noServiceCall();
    });

    it("DELETE refuses a non-admin on another user before any service call", async () => {
      await expect(controller.delete(otherUser(), TEST_IDS.userId)).rejects.toThrow(ForbiddenException);
      noServiceCall();
    });
  });

  describe("GET /roles/:roleId/users", () => {
    it("should find users in role", async () => {
      const req = createMockRequest();
      const mockQuery = {};
      securityService.isUserInRoles.mockReturnValue(false);
      userService.findInRole.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      const result = await controller.findUserByRole(req, mockQuery, TEST_IDS.roleId, false, "test");

      expect(userService.findInRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        term: "test",
        query: mockQuery,
        isAdmin: false,
      });
      expect(result).toEqual(MOCK_USERS_LIST_RESPONSE);
    });

    it("should find users not in role when notInRole is true", async () => {
      const req = createMockRequest();
      const mockQuery = {};
      securityService.isUserInRoles.mockReturnValue(false);
      userService.findNotInRole.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      const result = await controller.findUserByRole(req, mockQuery, TEST_IDS.roleId, true, undefined);

      expect(userService.findNotInRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        term: undefined,
        query: mockQuery,
        isAdmin: false,
      });
      expect(result).toEqual(MOCK_USERS_LIST_RESPONSE);
    });
  });

  describe("POST /roles/:roleId/users/:userId", () => {
    it("should add user to role as admin", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true);
      securityService.isUserInRoles.mockReturnValue(true);
      userService.addUserToRole.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.addUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId, mockReply);

      expect(userService.addUserToRole).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        roleId: TEST_IDS.roleId,
        returnsFull: true,
      });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("roles", TEST_IDS.roleId);
    });

    it("refuses with 403 a non-admin adding themselves to a role (no self-service)", async () => {
      const req = requestAs({ userId: TEST_IDS.userId, roles: [] });

      await expect(controller.addUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId, mockReply)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.addUserToRole).not.toHaveBeenCalled();
    });

    it("refuses with 403 a non-admin adding themselves to Administrator", async () => {
      const req = requestAs({ userId: TEST_IDS.userId, roles: [] });

      await expect(controller.addUserToRole(req, RoleId.Administrator, TEST_IDS.userId, mockReply)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.addUserToRole).not.toHaveBeenCalled();
    });

    it("refuses with 403 a CompanyAdministrator granting the platform Administrator role", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      clsService.get.mockReturnValue(TEST_IDS.companyId);

      await expect(controller.addUserToRole(req, RoleId.Administrator, TEST_IDS.userId, mockReply)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.addUserToRole).not.toHaveBeenCalled();
    });

    it("lets a platform administrator grant the Administrator role", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.Administrator] });
      userService.addUserToRole.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.addUserToRole(req, RoleId.Administrator, TEST_IDS.userId, mockReply);

      expect(userService.addUserToRole).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        roleId: RoleId.Administrator,
        returnsFull: true,
      });
    });

    it("lets a CompanyAdministrator grant a company role inside their CLS company", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      clsService.get.mockReturnValue(TEST_IDS.companyId);
      userService.addUserToRole.mockResolvedValue(MOCK_USER_RESPONSE);

      await controller.addUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId, mockReply);

      expect(clsService.get).toHaveBeenCalledWith("companyId");
      expect(userService.addUserToRole).toHaveBeenCalled();
    });

    it("refuses with 403 a CompanyAdministrator with no company in context", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      clsService.get.mockReturnValue(undefined);

      await expect(controller.addUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId, mockReply)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.addUserToRole).not.toHaveBeenCalled();
    });
  });

  describe("DELETE /roles/:roleId/users/:userId", () => {
    it("should remove user from role as admin", async () => {
      const req = createMockRequest(TEST_IDS.adminUserId, TEST_IDS.companyId, true);
      securityService.isUserInRoles.mockReturnValue(true);
      userService.removeUserFromRole.mockResolvedValue(undefined);

      await controller.removeUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId);

      expect(userService.removeUserFromRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        userId: TEST_IDS.userId,
        returnsFull: true,
      });
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("users", TEST_IDS.userId);
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith("roles", TEST_IDS.roleId);
    });

    it("refuses with 403 a non-admin removing a role, even from themselves", async () => {
      const req = requestAs({ userId: TEST_IDS.userId, roles: [] });

      await expect(controller.removeUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.removeUserFromRole).not.toHaveBeenCalled();
    });

    it("refuses with 403 a CompanyAdministrator removing the platform Administrator role", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      clsService.get.mockReturnValue(TEST_IDS.companyId);

      await expect(controller.removeUserToRole(req, RoleId.Administrator, TEST_IDS.userId)).rejects.toThrow(
        ForbiddenException,
      );
      expect(userService.removeUserFromRole).not.toHaveBeenCalled();
    });

    it("lets a CompanyAdministrator remove a company role inside their CLS company", async () => {
      const req = requestAs({ userId: TEST_IDS.adminUserId, roles: [RoleId.CompanyAdministrator] });
      clsService.get.mockReturnValue(TEST_IDS.companyId);

      await controller.removeUserToRole(req, TEST_IDS.roleId, TEST_IDS.userId);

      expect(userService.removeUserFromRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        userId: TEST_IDS.userId,
        returnsFull: true,
      });
    });
  });

  describe("GET /contents/:contentId/user-relevance", () => {
    it("should find relevant users for content", async () => {
      const mockQuery = {};
      relevancyService.findRelevantUsers.mockResolvedValue(MOCK_USERS_LIST_RESPONSE);

      const result = await controller.findContentsRelevantForContent(mockQuery, TEST_IDS.contentId);

      expect(relevancyService.findRelevantUsers).toHaveBeenCalledWith({
        cypherService: cypherService,
        id: TEST_IDS.contentId,
        query: mockQuery,
      });
      expect(result).toEqual(MOCK_USERS_LIST_RESPONSE);
    });
  });
});

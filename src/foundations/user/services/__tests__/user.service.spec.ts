import { vi, describe, it, expect, beforeEach, afterEach, MockedObject } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { BadRequestException, ForbiddenException, HttpException, HttpStatus, NotFoundException } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { UserService } from "../user.service";
import { UserRepository } from "../../repositories/user.repository";
import { JsonApiService } from "../../../../core/jsonapi/services/jsonapi.service";
import { EmailService } from "../../../../core/email/services/email.service";
import { ResponseLanguageService } from "../response-language.service";
import { S3ClientKeyService } from "../../../s3/services/s3-client-key.service";
import { User, UserDescriptor } from "../../entities/user";
import { userMeta } from "../../entities/user.meta";
import { Company } from "../../../company/entities/company";
import { companyMeta } from "../../../company/entities/company.meta";
import { deletionNoticeRegistry } from "../../../../common/registries/deletion-notice.registry";

// Mock hashPassword to avoid crypto dependencies
// `SecurityService` must be re-exported here: UserService imports UserRepository,
// which now extends AbstractRepository and pulls SecurityService into the module
// graph. A mock factory that omits it fails the whole module load.
vi.mock("../../../../core/security/services/security.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../core/security/services/security.service")>();

  return {
    ...actual,
    hashPassword: vi.fn().mockResolvedValue("hashed_password"),
  };
});

describe("UserService", () => {
  let service: UserService;
  let userRepository: MockedObject<UserRepository>;
  let jsonApiService: MockedObject<JsonApiService>;
  let emailService: MockedObject<EmailService>;
  let configService: MockedObject<ConfigService>;
  let responseLanguage: MockedObject<ResponseLanguageService>;

  const TEST_IDS = {
    userId: "550e8400-e29b-41d4-a716-446655440000",
    companyId: "660e8400-e29b-41d4-a716-446655440001",
    roleId: "770e8400-e29b-41d4-a716-446655440002",
    contentId: "880e8400-e29b-41d4-a716-446655440003",
  };

  const MOCK_COMPANY: Company = {
    id: TEST_IDS.companyId,
    type: companyMeta.type,
    name: "Test Company",
    isActiveSubscription: true,
    ownerEmail: "owner@example.com",
    monthlyCredits: 0,
    availableMonthlyCredits: 0,
    availableExtraCredits: 0,
    feature: [],
    module: [],
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-01"),
  };

  const MOCK_USER: User = {
    id: TEST_IDS.userId,
    type: userMeta.type,
    email: "test@example.com",
    name: "Test User",
    code: "test-code-123",
    codeExpiration: new Date("2025-12-31"),
    isActive: true,
    isDeleted: false,
    company: MOCK_COMPANY,
    createdAt: new Date("2025-01-01"),
    updatedAt: new Date("2025-01-01"),
  };

  const MOCK_JSON_API_RESPONSE = {
    data: {
      type: "users",
      id: TEST_IDS.userId,
      attributes: {
        email: "test@example.com",
        name: "Test User",
      },
    },
  };

  const MOCK_JSON_API_LIST_RESPONSE = {
    data: [MOCK_JSON_API_RESPONSE.data],
    meta: { total: 1 },
  };

  const createMockUserRepository = () => ({
    findByEmail: vi.fn(),
    findMany: vi.fn(),
    findManyByContentIds: vi.fn(),
    findManyByCompany: vi.fn(),
    findInRole: vi.fn(),
    findNotInRole: vi.fn(),
    findByUserId: vi.fn(),
    findReadableByUserId: vi.fn(),
    findOneForAdmin: vi.fn(),
    findFullUser: vi.fn(),
    putUser: vi.fn(),
    createUser: vi.fn(),
    deleteUser: vi.fn(),
    isDeletionReachable: vi.fn(),
    reactivate: vi.fn(),
    patchRate: vi.fn(),
    patchAvatar: vi.fn(),
    patchLanguage: vi.fn(),
    resetCode: vi.fn(),
    addUserToRole: vi.fn(),
    removeUserFromRole: vi.fn(),
    makeCompanyAdmin: vi.fn(),
    onModuleInit: vi.fn(),
  });

  const createMockJsonApiService = () => ({
    buildList: vi.fn(),
    buildSingle: vi.fn(),
    buildError: vi.fn(),
  });

  const createMockEmailService = () => ({
    sendEmail: vi.fn(),
  });

  const createMockConfigService = () => ({
    get: vi.fn((key: string) => {
      if (key === "app") {
        return {
          url: "https://example.com/",
        };
      }
      if (key === "i18n") {
        return { enabled: true, supportedLanguages: ["en", "it"] };
      }
      return undefined;
    }),
  });

  // Default: resolves nothing, i.e. the behaviour of an app with i18n disabled.
  const createMockResponseLanguageService = () => ({
    resolve: vi.fn().mockResolvedValue(undefined),
    resolveForUser: vi.fn().mockResolvedValue(undefined),
    resolveForEmail: vi.fn().mockResolvedValue(undefined),
    normalise: vi.fn(),
  });

  const createMockClsService = () => ({
    get: vi.fn(),
    set: vi.fn(),
    has: vi.fn().mockReturnValue(false),
  });

  beforeEach(async () => {
    vi.clearAllMocks();

    const mockUserRepository = createMockUserRepository();
    const mockJsonApiService = createMockJsonApiService();
    const mockEmailService = createMockEmailService();
    const mockConfigService = createMockConfigService();
    const mockClsService = createMockClsService();
    const mockResponseLanguageService = createMockResponseLanguageService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: UserRepository, useValue: mockUserRepository },
        { provide: JsonApiService, useValue: mockJsonApiService },
        { provide: EmailService, useValue: mockEmailService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: ClsService, useValue: mockClsService },
        { provide: ResponseLanguageService, useValue: mockResponseLanguageService },
      ],
    }).compile();

    service = module.get<UserService>(UserService);
    userRepository = module.get(UserRepository) as MockedObject<UserRepository>;
    jsonApiService = module.get(JsonApiService) as MockedObject<JsonApiService>;
    emailService = module.get(EmailService) as MockedObject<EmailService>;
    configService = module.get(ConfigService) as MockedObject<ConfigService>;
    responseLanguage = module.get(ResponseLanguageService) as MockedObject<ResponseLanguageService>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("constructor", () => {
    it("should create the service", () => {
      expect(service).toBeDefined();
    });
  });

  describe("findByEmailInCompany", () => {
    it("returns a user of the given company", async () => {
      userRepository.findByEmail.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await expect(
        service.findByEmailInCompany({ email: "test@example.com", companyId: MOCK_COMPANY.id }),
      ).resolves.toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("answers 404 for a user of another company, as for a missing one", async () => {
      userRepository.findByEmail.mockResolvedValue(MOCK_USER);

      await expect(
        service.findByEmailInCompany({ email: "test@example.com", companyId: "another-company" }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(jsonApiService.buildSingle).not.toHaveBeenCalled();

      userRepository.findByEmail.mockResolvedValue(null);
      await expect(
        service.findByEmailInCompany({ email: "missing@example.com", companyId: MOCK_COMPANY.id }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("answers 404 for a user with no company when a company is required", async () => {
      userRepository.findByEmail.mockResolvedValue({ ...MOCK_USER, company: undefined } as any);

      await expect(
        service.findByEmailInCompany({ email: "test@example.com", companyId: MOCK_COMPANY.id }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("looks up across companies when no company is given (platform administrator)", async () => {
      userRepository.findByEmail.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await expect(service.findByEmailInCompany({ email: "test@example.com" })).resolves.toEqual(
        MOCK_JSON_API_RESPONSE,
      );
    });
  });

  describe("expectNotExists", () => {
    it("should not throw when user does not exist", async () => {
      userRepository.findByEmail.mockResolvedValue(null);

      await expect(service.expectNotExists({ email: "new@example.com" })).resolves.not.toThrow();

      expect(userRepository.findByEmail).toHaveBeenCalledWith({ email: "new@example.com" });
    });

    it("should throw HttpException with CONFLICT when user exists", async () => {
      userRepository.findByEmail.mockResolvedValue(MOCK_USER);

      await expect(service.expectNotExists({ email: "test@example.com" })).rejects.toThrow(HttpException);

      try {
        await service.expectNotExists({ email: "test@example.com" });
      } catch (error) {
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(HttpStatus.CONFLICT);
        expect((error as HttpException).message).toBe("A user with the given email already exists");
      }
    });
  });

  describe("findMany", () => {
    it("should find users with pagination", async () => {
      const mockUsers = [MOCK_USER];
      userRepository.findMany.mockResolvedValue(mockUsers);
      jsonApiService.buildList.mockReturnValue(MOCK_JSON_API_LIST_RESPONSE as any);

      const result = await service.findMany({
        query: {},
        isAdmin: false,
      });

      expect(userRepository.findMany).toHaveBeenCalledWith({
        term: undefined,
        cursor: expect.anything(),
        includeDeleted: false,
      });
      expect(jsonApiService.buildList).toHaveBeenCalled();
      expect(result).toEqual(MOCK_JSON_API_LIST_RESPONSE);
    });

    it("should pass search term when provided", async () => {
      userRepository.findMany.mockResolvedValue([]);
      jsonApiService.buildList.mockReturnValue({ data: [] } as any);

      await service.findMany({
        query: {},
        isAdmin: false,
        term: "search term",
      });

      expect(userRepository.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          term: "search term",
        }),
      );
    });

    it("should include deleted users when specified", async () => {
      userRepository.findMany.mockResolvedValue([]);
      jsonApiService.buildList.mockReturnValue({ data: [] } as any);

      await service.findMany({
        query: {},
        isAdmin: true,
        includeDeleted: true,
      });

      expect(userRepository.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          includeDeleted: true,
        }),
      );
    });
  });

  describe("findByContentIds", () => {
    it("should find users by content IDs", async () => {
      userRepository.findManyByContentIds.mockResolvedValue([MOCK_USER]);
      jsonApiService.buildList.mockReturnValue(MOCK_JSON_API_LIST_RESPONSE as any);

      const result = await service.findByContentIds({
        contentIds: [TEST_IDS.contentId],
        query: {},
      });

      expect(userRepository.findManyByContentIds).toHaveBeenCalledWith({
        contentIds: [TEST_IDS.contentId],
        includeDeleted: false,
        term: undefined,
      });
      expect(result).toEqual(MOCK_JSON_API_LIST_RESPONSE);
    });
  });

  describe("findManyByCompany", () => {
    it("should find users by company", async () => {
      userRepository.findManyByCompany.mockResolvedValue([MOCK_USER]);
      jsonApiService.buildList.mockReturnValue(MOCK_JSON_API_LIST_RESPONSE as any);

      const result = await service.findManyByCompany({
        companyId: TEST_IDS.companyId,
        query: {},
      });

      expect(userRepository.findManyByCompany).toHaveBeenCalledWith({
        companyId: TEST_IDS.companyId,
        term: undefined,
        cursor: expect.anything(),
        includeDeleted: false,
        isDeleted: false,
      });
      expect(result).toEqual(MOCK_JSON_API_LIST_RESPONSE);
    });
  });

  describe("findInRole", () => {
    it("should find users in a role", async () => {
      userRepository.findInRole.mockResolvedValue([MOCK_USER]);
      jsonApiService.buildList.mockReturnValue(MOCK_JSON_API_LIST_RESPONSE as any);

      const result = await service.findInRole({
        roleId: TEST_IDS.roleId,
        term: "search",
        query: {},
        isAdmin: false,
      });

      expect(userRepository.findInRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        term: "search",
        cursor: expect.anything(),
      });
      expect(result).toEqual(MOCK_JSON_API_LIST_RESPONSE);
    });
  });

  describe("findNotInRole", () => {
    it("should find users not in a role", async () => {
      userRepository.findNotInRole.mockResolvedValue([MOCK_USER]);
      jsonApiService.buildList.mockReturnValue(MOCK_JSON_API_LIST_RESPONSE as any);

      const result = await service.findNotInRole({
        roleId: TEST_IDS.roleId,
        term: "search",
        query: {},
        isAdmin: false,
      });

      expect(userRepository.findNotInRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        term: "search",
        cursor: expect.anything(),
      });
      expect(result).toEqual(MOCK_JSON_API_LIST_RESPONSE);
    });
  });

  describe("findByUserId", () => {
    it("should find user by ID", async () => {
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.findByUserId({ userId: TEST_IDS.userId });

      expect(userRepository.findReadableByUserId).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(jsonApiService.buildSingle).toHaveBeenCalled();
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("answers the caller, so it reads through the rule-applying query, never the exempt system lookup", async () => {
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await service.findByUserId({ userId: TEST_IDS.userId });

      expect(userRepository.findByUserId).not.toHaveBeenCalled();
    });
  });

  describe("findRecordByUserId", () => {
    it("returns the user record of the repository, not a JSON:API document", async () => {
      userRepository.findByUserId.mockResolvedValue(MOCK_USER);

      const result = await service.findRecordByUserId({ userId: TEST_IDS.userId });

      expect(userRepository.findByUserId).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(jsonApiService.buildSingle).not.toHaveBeenCalled();
      expect(result).toBe(MOCK_USER);
    });

    it("returns null when the user is not found", async () => {
      userRepository.findByUserId.mockResolvedValue(null as any);

      expect(await service.findRecordByUserId({ userId: TEST_IDS.userId })).toBeNull();
    });
  });

  describe("findOneForAdmin", () => {
    it("should find user for admin", async () => {
      userRepository.findOneForAdmin.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.findOneForAdmin({ userId: TEST_IDS.userId });

      expect(userRepository.findOneForAdmin).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("findByUserIdCompanyId", () => {
    it("should find user by ID and company ID", async () => {
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.findByUserIdCompanyId({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
      });

      expect(userRepository.findReadableByUserId).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
      });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("read-backs after a write answer the caller (spec 5.5)", () => {
    const createData = (adminCreated: boolean) =>
      ({
        id: TEST_IDS.userId,
        type: "users",
        attributes: { name: "New User", email: "new@example.com", adminCreated },
        relationships: { company: { data: { type: "companies", id: TEST_IDS.companyId } } },
      }) as any;

    const cases: [string, () => Promise<unknown>, Record<string, string>][] = [
      [
        "putUser of another user",
        () =>
          service.putUser({
            data: { id: TEST_IDS.userId, type: "users", attributes: { name: "N" } } as any,
            isAdmin: true,
            isCurrentUser: false,
          }),
        { userId: TEST_IDS.userId },
      ],
      ["reactivate", () => service.reactivate({ userId: TEST_IDS.userId }), { userId: TEST_IDS.userId }],
      [
        "patchAvatar",
        () =>
          service.patchAvatar({ data: { id: TEST_IDS.userId, attributes: { avatar: "a.png" } } as any, isSelf: true }),
        { userId: TEST_IDS.userId },
      ],
      [
        "patchLanguage (not a platform administrator)",
        () => service.patchLanguage({ data: { id: TEST_IDS.userId, attributes: { language: "it" } } as any }),
        { userId: TEST_IDS.userId },
      ],
      [
        "patchRate",
        () => service.patchRate({ data: { id: TEST_IDS.userId, attributes: { rate: 10 } } as any }),
        { userId: TEST_IDS.userId },
      ],
      [
        "createUser (adminCreated)",
        () => service.createUser({ data: createData(true), language: "en" }),
        { userId: TEST_IDS.userId },
      ],
      [
        "createForCompany",
        () => service.createForCompany({ companyId: TEST_IDS.companyId, data: createData(false), language: "en" }),
        { userId: TEST_IDS.userId, companyId: TEST_IDS.companyId },
      ],
      [
        "addUserToRole",
        () => service.addUserToRole({ userId: TEST_IDS.userId, roleId: TEST_IDS.roleId, returnsFull: true }),
        { userId: TEST_IDS.userId },
      ],
      [
        "removeUserFromRole",
        () => service.removeUserFromRole({ userId: TEST_IDS.userId, roleId: TEST_IDS.roleId, returnsFull: true }),
        { userId: TEST_IDS.userId },
      ],
    ];

    it.each(cases)("%s reads the user back through the rule-applying query", async (_name, call, expected) => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await call();

      expect(userRepository.findReadableByUserId).toHaveBeenCalledWith(expected);
      expect(userRepository.findByUserId).not.toHaveBeenCalled();
    });
  });

  describe("findFullUser", () => {
    it("should find full user information", async () => {
      userRepository.findFullUser.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.findFullUser({ userId: TEST_IDS.userId });

      expect(userRepository.findFullUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("findByEmail", () => {
    it("should find user by email", async () => {
      userRepository.findByEmail.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.findByEmail({ email: "test@example.com" });

      expect(userRepository.findByEmail).toHaveBeenCalledWith({ email: "test@example.com" });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("put", () => {
    it("leaves the user untouched when the request has no attributes", async () => {
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.putUser({
        data: { id: TEST_IDS.userId, type: "users" },
        isAdmin: false,
        isCurrentUser: false,
      });

      expect(userRepository.putUser).not.toHaveBeenCalled();
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("should update user with password", async () => {
      userRepository.putUser.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.putUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "Updated Name",
            password: "newpassword",
            email: "test@example.com",
          },
        },
        isAdmin: false,
        isCurrentUser: false,
      });

      expect(userRepository.putUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_IDS.userId,
          name: "Updated Name",
          password: "hashed_password",
        }),
      );
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("should update user name without password", async () => {
      userRepository.putUser.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await service.putUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "Updated Name",
            email: "test@example.com",
          },
        },
        isAdmin: false,
        isCurrentUser: false,
      });

      expect(userRepository.putUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_IDS.userId,
          name: "Updated Name",
          password: undefined,
        }),
      );
    });

    it("should return full user when isCurrentUser is true", async () => {
      userRepository.putUser.mockResolvedValue(undefined);
      userRepository.findFullUser.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await service.putUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "Updated Name",
            email: "test@example.com",
          },
        },
        isAdmin: false,
        isCurrentUser: true,
      });

      expect(userRepository.findFullUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
    });

    it("should not update if no password or name provided", async () => {
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await service.putUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            email: "test@example.com",
          },
        },
        isAdmin: false,
        isCurrentUser: false,
      });

      expect(userRepository.putUser).not.toHaveBeenCalled();
    });

    it("should handle roles update for admin", async () => {
      userRepository.putUser.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await service.putUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "Updated Name",
            email: "test@example.com",
          },
          relationships: {
            roles: {
              data: [{ type: "roles", id: TEST_IDS.roleId }],
            },
          },
        },
        isAdmin: true,
        isCurrentUser: false,
      });

      expect(userRepository.putUser).toHaveBeenCalledWith(
        expect.objectContaining({
          roles: [TEST_IDS.roleId],
        }),
      );
    });
  });

  describe("reactivate", () => {
    it("should reactivate user", async () => {
      userRepository.reactivate.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.reactivate({ userId: TEST_IDS.userId });

      expect(userRepository.reactivate).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("passes the platform-administrator flag to the repository", async () => {
      userRepository.reactivate.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);

      await service.reactivate({ userId: TEST_IDS.userId, isPlatformAdmin: true });

      expect(userRepository.reactivate).toHaveBeenCalledWith({ userId: TEST_IDS.userId, isPlatformAdmin: true });
    });
  });

  describe("patchAvatar", () => {
    it("writes body.data.id and passes isSelf to the repository", async () => {
      userRepository.patchAvatar.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);

      await service.patchAvatar({
        data: { id: TEST_IDS.userId, type: "users", attributes: { avatar: "a.png" } } as any,
        isSelf: false,
      });

      expect(userRepository.patchAvatar).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        avatar: "a.png",
        isSelf: false,
      });
    });
  });

  describe("patchRate", () => {
    it("should update user rate", async () => {
      userRepository.patchRate.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.patchRate({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            rate: 150,
          },
        },
      });

      expect(userRepository.patchRate).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        rate: 150,
        isPlatformAdmin: undefined,
      });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("patchLanguage", () => {
    it("throws BadRequestException for an unsupported language", async () => {
      await expect(
        service.patchLanguage({
          data: { id: TEST_IDS.userId, type: "users", attributes: { language: "fr" } },
        }),
      ).rejects.toThrow(BadRequestException);

      expect(userRepository.patchLanguage).not.toHaveBeenCalled();
    });

    it("throws BadRequestException when the language is missing", async () => {
      await expect(
        service.patchLanguage({
          data: { id: TEST_IDS.userId, type: "users", attributes: {} },
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("saves a supported language and returns the user", async () => {
      userRepository.patchLanguage.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);
      const findByUserId = vi.spyOn(service, "findByUserId");

      const result = await service.patchLanguage({
        data: { id: TEST_IDS.userId, type: "users", attributes: { language: "it" } },
      });

      expect(userRepository.patchLanguage).toHaveBeenCalledWith({ userId: TEST_IDS.userId, language: "it" });
      expect(findByUserId).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("reloads a platform administrator, who has no company, through the admin lookup", async () => {
      userRepository.patchLanguage.mockResolvedValue(undefined);
      userRepository.findOneForAdmin.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);
      const findByUserId = vi.spyOn(service, "findByUserId");

      await service.patchLanguage({
        data: { id: TEST_IDS.userId, type: "users", attributes: { language: "en" } },
        isAdmin: true,
      });

      expect(userRepository.findOneForAdmin).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(findByUserId).not.toHaveBeenCalled();
    });
  });

  describe("sendInvitationEmail", () => {
    it("sends in the recipient's saved language with a localised link", async () => {
      userRepository.resetCode.mockResolvedValue(MOCK_USER);
      responseLanguage.resolveForEmail.mockResolvedValue("it");

      await service.sendInvitationEmail({ userId: TEST_IDS.userId });

      expect(responseLanguage.resolveForEmail).toHaveBeenCalledWith({ email: "test@example.com" });
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({
          activationLink: "https://example.com/it/invitation/test-code-123",
        }),
        "it",
      );
    });

    it("keeps the English link and locale when no language resolves (i18n disabled)", async () => {
      userRepository.resetCode.mockResolvedValue(MOCK_USER);

      await service.sendInvitationEmail({ userId: TEST_IDS.userId });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({
          activationLink: "https://example.com/en/invitation/test-code-123",
        }),
        "en",
      );
    });

    it("should send invitation email", async () => {
      userRepository.resetCode.mockResolvedValue(MOCK_USER);
      emailService.sendEmail.mockResolvedValue(undefined);

      await service.sendInvitationEmail({ userId: TEST_IDS.userId });

      expect(userRepository.resetCode).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({
          to: "test@example.com",
          activationLink: expect.stringContaining("invitation/test-code-123"),
          companyName: "Test Company",
        }),
        "en",
      );
    });
  });

  describe("create", () => {
    it("should create user with password", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.createUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "New User",
            email: "new@example.com",
            password: "password123",
            adminCreated: true,
          },
          relationships: {
            company: {
              data: { type: "companies", id: TEST_IDS.companyId },
            },
          },
        },
        language: "en",
      });

      expect(userRepository.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_IDS.userId,
          name: "New User",
          email: "new@example.com",
          password: "hashed_password",
          companyId: TEST_IDS.companyId,
        }),
      );
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("should create user and send invitation email", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      emailService.sendEmail.mockResolvedValue(undefined);

      await service.createUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "New User",
            email: "new@example.com",
            sendInvitationEmail: true,
          },
          relationships: {
            company: {
              data: { type: "companies", id: TEST_IDS.companyId },
            },
          },
        },
        language: "en",
      });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({
          to: "test@example.com",
        }),
        "en",
      );
    });

    it("sends the invitation in the recipient's resolved language over the request language", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      responseLanguage.resolveForEmail.mockResolvedValue("it");

      await service.createUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: { name: "New User", email: "new@example.com", password: undefined, sendInvitationEmail: true },
          relationships: { company: { data: { type: "companies", id: TEST_IDS.companyId } }, roles: undefined },
        },
        language: "en",
      });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({ activationLink: "https://example.com/it/invitation/test-code-123" }),
        "it",
      );
    });

    it("keeps the request language and English link when no language resolves", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);

      await service.createUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: { name: "New User", email: "new@example.com", password: undefined, sendInvitationEmail: true },
          relationships: { company: { data: { type: "companies", id: TEST_IDS.companyId } }, roles: undefined },
        },
        language: "de",
      });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({ activationLink: "https://example.com/en/invitation/test-code-123" }),
        "de",
      );
    });

    it("should make company admin when forceCompanyAdmin is true", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      userRepository.makeCompanyAdmin.mockResolvedValue(undefined);

      await service.createUser({
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "New User",
            email: "new@example.com",
          },
          relationships: {
            company: {
              data: { type: "companies", id: TEST_IDS.companyId },
            },
          },
        },
        forceCompanyAdmin: true,
        language: "en",
      });

      expect(userRepository.makeCompanyAdmin).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        companyId: TEST_IDS.companyId,
      });
    });
  });

  describe("createForCompany", () => {
    it("should create user for company", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.createForCompany({
        companyId: TEST_IDS.companyId,
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: {
            name: "New User",
            email: "new@example.com",
          },
        },
        language: "en",
      });

      expect(userRepository.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: TEST_IDS.companyId,
        }),
      );
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });

    it("sends the invitation in the recipient's resolved language", async () => {
      userRepository.createUser.mockResolvedValue(MOCK_USER);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      responseLanguage.resolveForEmail.mockResolvedValue("it");

      await service.createForCompany({
        companyId: TEST_IDS.companyId,
        data: {
          id: TEST_IDS.userId,
          type: "users",
          attributes: { name: "New User", email: "new@example.com", password: undefined, sendInvitationEmail: true },
          relationships: { company: { data: { type: "companies", id: TEST_IDS.companyId } }, roles: undefined },
        },
        language: "en",
      });

      expect(emailService.sendEmail).toHaveBeenCalledWith(
        "invitationEmail",
        expect.objectContaining({ activationLink: "https://example.com/it/invitation/test-code-123" }),
        "it",
      );
    });
  });

  describe("delete", () => {
    afterEach(() => deletionNoticeRegistry.clear());

    it("should delete user", async () => {
      userRepository.deleteUser.mockResolvedValue(undefined);

      await service.deleteUser({ userId: TEST_IDS.userId });

      expect(userRepository.deleteUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId });
    });

    it("passes the platform-administrator flag to the repository", async () => {
      userRepository.deleteUser.mockResolvedValue(undefined);

      await service.deleteUser({ userId: TEST_IDS.userId, isPlatformAdmin: false });

      expect(userRepository.deleteUser).toHaveBeenCalledWith({ userId: TEST_IDS.userId, isPlatformAdmin: false });
    });

    it("asks nothing more of the database when nobody listens", async () => {
      await service.deleteUser({ userId: TEST_IDS.userId });
      expect(userRepository.isDeletionReachable).not.toHaveBeenCalled();
    });

    it("gives the notice before deleting a user the caller can reach", async () => {
      const notice = vi.fn(async () => expect(userRepository.deleteUser).not.toHaveBeenCalled());
      deletionNoticeRegistry.beforeUserDeletion("package", notice);
      userRepository.isDeletionReachable.mockResolvedValue(true);
      await service.deleteUser({ userId: TEST_IDS.userId, isPlatformAdmin: false });
      expect(userRepository.isDeletionReachable).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        isPlatformAdmin: false,
      });
      expect(notice).toHaveBeenCalledExactlyOnceWith({ userId: TEST_IDS.userId });
      expect(userRepository.deleteUser).toHaveBeenCalledTimes(1);
    });

    it("gives no notice for a user of another company, and answers as before", async () => {
      const notice = vi.fn(async () => undefined);
      deletionNoticeRegistry.beforeUserDeletion("package", notice);
      userRepository.isDeletionReachable.mockResolvedValue(false);
      await expect(service.deleteUser({ userId: "foreign" })).resolves.toBeUndefined();
      expect(notice).not.toHaveBeenCalled();
      expect(userRepository.deleteUser).toHaveBeenCalledTimes(1);
    });

    it("deletes nothing when a function refuses, and passes its error on", async () => {
      deletionNoticeRegistry.beforeUserDeletion("package", async () => {
        throw new HttpException("still busy", HttpStatus.CONFLICT);
      });
      userRepository.isDeletionReachable.mockResolvedValue(true);
      await expect(service.deleteUser({ userId: TEST_IDS.userId })).rejects.toMatchObject({ status: 409 });
      expect(userRepository.deleteUser).not.toHaveBeenCalled();
    });
  });

  describe("addUserToRole", () => {
    it("should add user to role", async () => {
      userRepository.addUserToRole.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.addUserToRole({
        userId: TEST_IDS.userId,
        roleId: TEST_IDS.roleId,
        returnsFull: false,
      });

      expect(userRepository.addUserToRole).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        roleId: TEST_IDS.roleId,
      });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("removeUserFromRole", () => {
    it("should remove user from role", async () => {
      userRepository.removeUserFromRole.mockResolvedValue(undefined);
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      const result = await service.removeUserFromRole({
        userId: TEST_IDS.userId,
        roleId: TEST_IDS.roleId,
        returnsFull: false,
      });

      expect(userRepository.removeUserFromRole).toHaveBeenCalledWith({
        roleId: TEST_IDS.roleId,
        userId: TEST_IDS.userId,
      });
      expect(result).toEqual(MOCK_JSON_API_RESPONSE);
    });
  });

  describe("model resolution", () => {
    it("should expose the package descriptor and its model as the inherited AbstractService members", () => {
      expect(service["descriptor"]).toBe(UserDescriptor);
      expect(service["model"]).toBe(UserDescriptor.model);
    });

    it("should build single responses with this.model", async () => {
      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await service.findByUserId({ userId: TEST_IDS.userId });

      expect(jsonApiService.buildSingle).toHaveBeenCalledWith(UserDescriptor.model, MOCK_USER);
    });

    it("should build list responses with this.model", async () => {
      userRepository.findMany.mockResolvedValue([MOCK_USER]);
      jsonApiService.buildList.mockReturnValue(MOCK_JSON_API_LIST_RESPONSE as any);

      await service.findMany({ query: {}, isAdmin: false });

      expect(jsonApiService.buildList).toHaveBeenCalledWith(UserDescriptor.model, [MOCK_USER], expect.anything());
    });

    it("should let a subclass override the model that every package-own method serialises with", async () => {
      const EXTENDED_USER_MODEL = { ...UserDescriptor.model, isExtended: true } as any;

      // Mirrors what an application's ExtendedUserService writes: initialised
      // class-field re-declarations of `descriptor` and `model`. The field
      // initialisers run after super(...) returns, so they win over the base
      // constructor-parameter-property assignment.
      class ExtendedUserService extends UserService {
        protected readonly descriptor = { ...UserDescriptor, model: EXTENDED_USER_MODEL } as any;
        protected readonly model = EXTENDED_USER_MODEL;
      }

      const extended = new ExtendedUserService(
        jsonApiService as any,
        userRepository as any,
        emailService as any,
        configService as any,
        { get: vi.fn(), set: vi.fn(), has: vi.fn() } as any,
        responseLanguage as any,
      );

      userRepository.findReadableByUserId.mockResolvedValue(MOCK_USER);
      jsonApiService.buildSingle.mockReturnValue(MOCK_JSON_API_RESPONSE as any);

      await extended.findByUserId({ userId: TEST_IDS.userId });

      expect(jsonApiService.buildSingle).toHaveBeenCalledWith(EXTENDED_USER_MODEL, MOCK_USER);
    });
  });

  describe("error handling", () => {
    it("should propagate errors from repository", async () => {
      userRepository.findByEmail.mockRejectedValue(new Error("Database error"));

      await expect(service.findByEmail({ email: "test@example.com" })).rejects.toThrow("Database error");
    });

    it("should propagate errors from email service", async () => {
      userRepository.resetCode.mockResolvedValue(MOCK_USER);
      emailService.sendEmail.mockRejectedValue(new Error("Email service error"));

      await expect(service.sendInvitationEmail({ userId: TEST_IDS.userId })).rejects.toThrow("Email service error");
    });
  });

  describe("client-supplied avatar key", () => {
    const OTHER_KEY = "companies/other-company/users/u1/u1.1.png";
    let guarded: UserService;
    let clientKeys: { assertClientKey: ReturnType<typeof vi.fn> };

    beforeEach(async () => {
      clientKeys = {
        assertClientKey: vi.fn(async (params: { key?: string | null }) => {
          if (params.key === OTHER_KEY) throw new ForbiddenException("You cannot reference this file.");
        }),
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          UserService,
          { provide: UserRepository, useValue: userRepository },
          { provide: JsonApiService, useValue: jsonApiService },
          { provide: EmailService, useValue: emailService },
          { provide: ConfigService, useValue: configService },
          { provide: ClsService, useValue: createMockClsService() },
          { provide: ResponseLanguageService, useValue: responseLanguage },
          { provide: S3ClientKeyService, useValue: clientKeys },
        ],
      }).compile();

      guarded = module.get<UserService>(UserService);
    });

    it("patchAvatar refuses another company's key before writing", async () => {
      await expect(
        guarded.patchAvatar({
          data: { id: TEST_IDS.userId, type: "users", attributes: { avatar: OTHER_KEY } } as any,
          isSelf: true,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(clientKeys.assertClientKey).toHaveBeenCalledWith({ key: OTHER_KEY, folder: "users" });
      expect(userRepository.patchAvatar).not.toHaveBeenCalled();
    });

    it("putUser refuses another company's key before writing", async () => {
      await expect(
        guarded.putUser({
          data: { id: TEST_IDS.userId, type: "users", attributes: { name: "N", avatar: OTHER_KEY } } as any,
          isAdmin: false,
          isCurrentUser: true,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(userRepository.putUser).not.toHaveBeenCalled();
    });

    it("createUser refuses another company's key before writing", async () => {
      await expect(
        guarded.createUser({
          data: {
            id: TEST_IDS.userId,
            type: "users",
            attributes: { name: "N", email: "n@example.com", avatar: OTHER_KEY },
            relationships: { company: { data: { id: TEST_IDS.companyId } } },
          } as any,
          language: "en",
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });

    it("createForCompany refuses another company's key before writing", async () => {
      await expect(
        guarded.createForCompany({
          companyId: TEST_IDS.companyId,
          data: {
            id: TEST_IDS.userId,
            type: "users",
            attributes: { name: "N", email: "n@example.com", avatar: OTHER_KEY },
          } as any,
          language: "en",
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(userRepository.createUser).not.toHaveBeenCalled();
    });
  });
});

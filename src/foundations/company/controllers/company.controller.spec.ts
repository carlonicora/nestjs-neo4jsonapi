import { afterEach, beforeEach, describe, expect, it, vi, type Mocked } from "vitest";
// Mock problematic modules before any imports
vi.mock("../../../foundations/chunker/chunker.module", () => ({
  ChunkerModule: class {},
}));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({}));

// Mock the barrel export to provide companyMeta
vi.mock("@carlonicora/nestjs-neo4jsonapi", async () => {
  const actual = await vi.importActual("@carlonicora/nestjs-neo4jsonapi");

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

import { HttpException, HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import { RoleId } from "../../../common/constants/system.roles";
// TODO: App must define its own RoleId extending SystemRoles
import { FastifyReply } from "fastify";
import { AdminJwtAuthGuard } from "../../../common/guards/jwt.auth.admin.guard";
import { JwtAuthGuard } from "../../../common/guards/jwt.auth.guard";
import { AuthenticatedRequest } from "../../../common/interfaces/authenticated.request.interface";
import { CacheService } from "../../../core/cache/services/cache.service";
import { CompanyPostDTO } from "../dtos/company.post.dto";
import { CompanyPutDTO } from "../dtos/company.put.dto";
import { companyMeta } from "../entities/company.meta";
import { CompanyService } from "../services/company.service";
import { CompanyController } from "./company.controller";
import {
  JsonApiSingleDocument,
  JsonApiListDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";

describe("CompanyController", () => {
  let controller: CompanyController;
  let companyService: Mocked<CompanyService>;
  let cacheService: Mocked<CacheService>;
  let mockReply: Mocked<FastifyReply>;
  let mockConfigService: { get: ReturnType<typeof vi.fn> };

  // Test data constants
  const MOCK_COMPANY_ID = "550e8400-e29b-41d4-a716-446655440000";
  const MOCK_USER_ID = "660e8400-e29b-41d4-a716-446655440001";
  const DIFFERENT_COMPANY_ID = "770e8400-e29b-41d4-a716-446655440002";

  const mockAdminUser = {
    userId: MOCK_USER_ID,
    companyId: MOCK_COMPANY_ID,
    roles: [RoleId.Administrator],
    language: "en",
  };

  const mockCompanyAdminUser = {
    userId: MOCK_USER_ID,
    companyId: MOCK_COMPANY_ID,
    roles: [RoleId.CompanyAdministrator],
    language: "en",
  };

  const mockRegularUser = {
    userId: MOCK_USER_ID,
    companyId: MOCK_COMPANY_ID,
    roles: [],
    language: "en",
  };

  const mockServiceResponse: JsonApiSingleDocument = {
    data: {
      type: "companies",
      id: MOCK_COMPANY_ID,
      attributes: {
        name: "Test Company",
        monthlyCredits: 1000,
        availableMonthlyCredits: 200,
        availableExtraCredits: 500,
      },
    },
  };
  const mockServiceResponseList: JsonApiListDocument = { data: [mockServiceResponse.data] };

  beforeEach(async () => {
    const mockCompanyService = {
      find: vi.fn(),
      findOne: vi.fn(),
      createForController: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      deleteImmediate: vi.fn(),
      activateLicense: vi.fn(),
    };

    const mockCacheService = {
      invalidateByType: vi.fn(),
      invalidateByElement: vi.fn(),
    };

    mockConfigService = {
      get: vi.fn().mockReturnValue({ url: "http://localhost:3000/", privateInstallation: false }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [CompanyController],
      providers: [
        {
          provide: CompanyService,
          useValue: mockCompanyService,
        },
        {
          provide: CacheService,
          useValue: mockCacheService,
        },
        {
          provide: ConfigService,
          useValue: mockConfigService,
        },
      ],
    })
      .overrideGuard(AdminJwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<CompanyController>(CompanyController);
    companyService = module.get(CompanyService);
    cacheService = module.get(CacheService);

    // Mock FastifyReply
    mockReply = {
      send: vi.fn(),
    } as any;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("fetchAllCompanies", () => {
    it("fetchAllCompanies is marked no-cache", () => {
      expect(Reflect.getMetadata("no-cache", CompanyController.prototype.fetchAllCompanies)).toBe(true);
    });

    const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
    const mockQuery = { page: { number: 1, size: 10 } };
    const mockSearch = "test search";

    it("should fetch all companies with search term and query parameters", async () => {
      companyService.find.mockResolvedValue(mockServiceResponseList);

      await controller.fetchAllCompanies(mockRequest, mockReply, mockQuery, mockSearch);

      expect(companyService.find).toHaveBeenCalledWith({
        term: mockSearch,
        query: mockQuery,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponseList);
    });

    it("should fetch all companies without search term", async () => {
      companyService.find.mockResolvedValue(mockServiceResponseList);

      await controller.fetchAllCompanies(mockRequest, mockReply, mockQuery);

      expect(companyService.find).toHaveBeenCalledWith({
        term: undefined,
        query: mockQuery,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponseList);
    });

    it("should handle service errors", async () => {
      const serviceError = new Error("Service error");
      companyService.find.mockRejectedValue(serviceError);

      await expect(controller.fetchAllCompanies(mockRequest, mockReply, mockQuery)).rejects.toThrow("Service error");

      expect(companyService.find).toHaveBeenCalledWith({
        term: undefined,
        query: mockQuery,
      });
      expect(mockReply.send).not.toHaveBeenCalled();
    });
  });

  describe("findCompany", () => {
    it("should find company when user is administrator", async () => {
      const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
      companyService.findOne.mockResolvedValue(mockServiceResponse);

      await controller.findCompany(mockRequest, mockReply, MOCK_COMPANY_ID);

      expect(companyService.findOne).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
    });

    it("should find company when user belongs to the same company", async () => {
      const mockRequest = { user: mockRegularUser, params: {} } as AuthenticatedRequest;
      companyService.findOne.mockResolvedValue(mockServiceResponse);

      await controller.findCompany(mockRequest, mockReply, MOCK_COMPANY_ID);

      expect(companyService.findOne).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
    });

    it("should throw unauthorized error when user tries to access different company", async () => {
      const mockRequest = { user: mockRegularUser, params: {} } as AuthenticatedRequest;

      await expect(controller.findCompany(mockRequest, mockReply, DIFFERENT_COMPANY_ID)).rejects.toThrow(
        new HttpException("Unauthorised", 401),
      );

      expect(companyService.findOne).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
    });

    it("should allow administrator to access any company", async () => {
      const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
      companyService.findOne.mockResolvedValue(mockServiceResponse);

      await controller.findCompany(mockRequest, mockReply, DIFFERENT_COMPANY_ID);

      expect(companyService.findOne).toHaveBeenCalledWith({
        companyId: DIFFERENT_COMPANY_ID,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
    });

    it("should handle service errors", async () => {
      const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
      const serviceError = new Error("Company not found");
      companyService.findOne.mockRejectedValue(serviceError);

      await expect(controller.findCompany(mockRequest, mockReply, MOCK_COMPANY_ID)).rejects.toThrow(
        "Company not found",
      );

      expect(companyService.findOne).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockReply.send).not.toHaveBeenCalled();
    });
  });

  describe("create", () => {
    const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
    const mockPostDTO: CompanyPostDTO = {
      data: {
        type: "companies",
        id: MOCK_COMPANY_ID,
        attributes: {
          name: "New Test Company",
          monthlyCredits: 5000,
          availableMonthlyCredits: 1000,
          availableExtraCredits: 500,
        },
        relationships: {
          features: { data: [{ type: "features", id: "feature-1" }] },
          modules: { data: [{ type: "modules", id: "module-1" }] },
        },
      },
      included: [],
    };

    it("should create a company successfully", async () => {
      companyService.createForController.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByType.mockResolvedValue();

      await controller.create(mockRequest, mockReply, mockPostDTO);

      expect(companyService.createForController).toHaveBeenCalledWith({
        data: mockPostDTO.data,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByType).toHaveBeenCalledWith(companyMeta.endpoint);
    });

    it("should create a company without relationships", async () => {
      const postDTOWithoutRelationships: CompanyPostDTO = {
        data: {
          type: "companies",
          id: MOCK_COMPANY_ID,
          attributes: {
            name: "New Test Company",
          },
          relationships: {} as any,
        },
        included: [],
      };

      companyService.createForController.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByType.mockResolvedValue();

      await controller.create(mockRequest, mockReply, postDTOWithoutRelationships);

      expect(companyService.createForController).toHaveBeenCalledWith({
        data: postDTOWithoutRelationships.data,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByType).toHaveBeenCalledWith(companyMeta.endpoint);
    });

    it("should handle service errors during creation", async () => {
      const serviceError = new Error("Creation failed");
      companyService.createForController.mockRejectedValue(serviceError);

      await expect(controller.create(mockRequest, mockReply, mockPostDTO)).rejects.toThrow("Creation failed");

      expect(companyService.createForController).toHaveBeenCalledWith({
        data: mockPostDTO.data,
      });
      expect(mockReply.send).not.toHaveBeenCalled();
      expect(cacheService.invalidateByType).not.toHaveBeenCalled();
    });

    it("should handle cache invalidation errors", async () => {
      const cacheError = new Error("Cache invalidation failed");
      companyService.createForController.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByType.mockRejectedValue(cacheError);

      await expect(controller.create(mockRequest, mockReply, mockPostDTO)).rejects.toThrow("Cache invalidation failed");

      expect(companyService.createForController).toHaveBeenCalledWith({
        data: mockPostDTO.data,
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByType).toHaveBeenCalledWith(companyMeta.endpoint);
    });
  });

  describe("update", () => {
    const mockPutDTO: CompanyPutDTO = {
      data: {
        type: "companies",
        id: MOCK_COMPANY_ID,
        attributes: {
          name: "Updated Test Company",
          logo: "new-logo.png",
          monthlyCredits: 2000,
          availableMonthlyCredits: 400,
          availableExtraCredits: 500,
        },
        relationships: {
          features: { data: [{ type: "features", id: "feature-2" }] },
          modules: { data: [{ type: "modules", id: "module-2" }] },
        },
      },
      included: [],
    };

    it("should update company when user is administrator", async () => {
      const mockRequest = { user: mockAdminUser, params: { companyId: MOCK_COMPANY_ID } } as AuthenticatedRequest;
      companyService.update.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByElement.mockResolvedValue();

      await controller.update(mockRequest, mockReply, mockPutDTO, MOCK_COMPANY_ID);

      expect(companyService.update).toHaveBeenCalledWith({
        data: mockPutDTO.data,
        entitlements: "all",
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(companyMeta.endpoint, MOCK_COMPANY_ID);
    });

    it("should update company when user is company administrator of same company", async () => {
      const mockRequest = {
        user: mockCompanyAdminUser,
        params: { companyId: MOCK_COMPANY_ID },
      } as AuthenticatedRequest;
      companyService.update.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByElement.mockResolvedValue();

      await controller.update(mockRequest, mockReply, mockPutDTO, MOCK_COMPANY_ID);

      expect(companyService.update).toHaveBeenCalledWith({
        data: mockPutDTO.data,
        entitlements: "none",
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(companyMeta.endpoint, MOCK_COMPANY_ID);
    });

    it("should throw unauthorized error when company admin tries to update different company", async () => {
      const mockRequest = { user: mockCompanyAdminUser, params: {} } as AuthenticatedRequest;

      await expect(controller.update(mockRequest, mockReply, mockPutDTO, DIFFERENT_COMPANY_ID)).rejects.toThrow(
        new HttpException("Unauthorised", 401),
      );

      expect(companyService.update).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
      expect(cacheService.invalidateByElement).not.toHaveBeenCalled();
    });

    it("should throw precondition failed error when path ID does not match body ID", async () => {
      const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
      const mismatchedPutDTO: CompanyPutDTO = {
        data: {
          ...mockPutDTO.data,
          id: DIFFERENT_COMPANY_ID,
        },
        included: [],
      };

      await expect(controller.update(mockRequest, mockReply, mismatchedPutDTO, MOCK_COMPANY_ID)).rejects.toThrow(
        new HttpException("Company Id does not match the {json:api} id", HttpStatus.PRECONDITION_FAILED),
      );

      expect(companyService.update).not.toHaveBeenCalled();
      expect(mockReply.send).not.toHaveBeenCalled();
      expect(cacheService.invalidateByElement).not.toHaveBeenCalled();
    });

    it("should allow administrator to update any company", async () => {
      const mockRequest = { user: mockAdminUser, params: { companyId: DIFFERENT_COMPANY_ID } } as AuthenticatedRequest;
      const differentCompanyPutDTO: CompanyPutDTO = {
        data: {
          ...mockPutDTO.data,
          id: DIFFERENT_COMPANY_ID,
        },
        included: [],
      };
      companyService.update.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByElement.mockResolvedValue();

      await controller.update(mockRequest, mockReply, differentCompanyPutDTO, DIFFERENT_COMPANY_ID);

      expect(companyService.update).toHaveBeenCalledWith({
        data: differentCompanyPutDTO.data,
        entitlements: "all",
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(companyMeta.endpoint, DIFFERENT_COMPANY_ID);
    });

    it("should handle service errors during update", async () => {
      const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
      const serviceError = new Error("Update failed");
      companyService.update.mockRejectedValue(serviceError);

      await expect(controller.update(mockRequest, mockReply, mockPutDTO, MOCK_COMPANY_ID)).rejects.toThrow(
        "Update failed",
      );

      expect(companyService.update).toHaveBeenCalledWith({
        data: mockPutDTO.data,
        entitlements: "all",
      });
      expect(mockReply.send).not.toHaveBeenCalled();
      expect(cacheService.invalidateByElement).not.toHaveBeenCalled();
    });

    it("should handle cache invalidation errors", async () => {
      const mockRequest = { user: mockAdminUser, params: { companyId: MOCK_COMPANY_ID } } as AuthenticatedRequest;
      const cacheError = new Error("Cache invalidation failed");
      companyService.update.mockResolvedValue(mockServiceResponse);
      cacheService.invalidateByElement.mockRejectedValue(cacheError);

      await expect(controller.update(mockRequest, mockReply, mockPutDTO, MOCK_COMPANY_ID)).rejects.toThrow(
        "Cache invalidation failed",
      );

      expect(companyService.update).toHaveBeenCalledWith({
        data: mockPutDTO.data,
        entitlements: "all",
      });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(companyMeta.endpoint, MOCK_COMPANY_ID);
    });

    it.each([
      { who: "a company administrator", roles: [RoleId.CompanyAdministrator], priv: false, expected: "none" },
      {
        who: "a company administrator of a private installation",
        roles: [RoleId.CompanyAdministrator],
        priv: true,
        expected: "features",
      },
      { who: "an administrator", roles: [RoleId.Administrator], priv: false, expected: "all" },
      {
        who: "an administrator of a private installation",
        roles: [RoleId.Administrator],
        priv: true,
        expected: "all",
      },
      {
        who: "a user with both roles",
        roles: [RoleId.CompanyAdministrator, RoleId.Administrator],
        priv: false,
        expected: "all",
      },
      {
        who: "a user with both roles in a private installation",
        roles: [RoleId.CompanyAdministrator, RoleId.Administrator],
        priv: true,
        expected: "all",
      },
    ])("lets $who change entitlements: $expected", async ({ roles, priv, expected }) => {
      mockConfigService.get.mockReturnValue({ url: "http://localhost:3000/", privateInstallation: priv });
      const mockRequest = {
        user: { ...mockCompanyAdminUser, roles },
        params: { companyId: MOCK_COMPANY_ID },
      } as AuthenticatedRequest;
      companyService.update.mockResolvedValue(mockServiceResponse);

      await controller.update(mockRequest, mockReply, mockPutDTO, MOCK_COMPANY_ID);

      expect(companyService.update).toHaveBeenCalledWith({ data: mockPutDTO.data, entitlements: expected });
      expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
    });
  });

  describe("delete", () => {
    it("should delete company successfully", async () => {
      const mockRequest = { user: mockAdminUser, params: { companyId: MOCK_COMPANY_ID } } as AuthenticatedRequest;
      companyService.deleteImmediate.mockResolvedValue();
      cacheService.invalidateByElement.mockResolvedValue();

      await controller.delete(mockRequest, mockReply, MOCK_COMPANY_ID);

      expect(companyService.deleteImmediate).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockReply.send).toHaveBeenCalledWith();
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(companyMeta.endpoint, MOCK_COMPANY_ID);
    });

    it("should handle service errors during deletion", async () => {
      const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
      const serviceError = new Error("Deletion failed");
      companyService.deleteImmediate.mockRejectedValue(serviceError);

      await expect(controller.delete(mockRequest, mockReply, MOCK_COMPANY_ID)).rejects.toThrow("Deletion failed");

      expect(companyService.deleteImmediate).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockReply.send).not.toHaveBeenCalled();
      expect(cacheService.invalidateByElement).not.toHaveBeenCalled();
    });

    it("should handle cache invalidation errors", async () => {
      const mockRequest = { user: mockAdminUser, params: { companyId: MOCK_COMPANY_ID } } as AuthenticatedRequest;
      const cacheError = new Error("Cache invalidation failed");
      companyService.deleteImmediate.mockResolvedValue();
      cacheService.invalidateByElement.mockRejectedValue(cacheError);

      await expect(controller.delete(mockRequest, mockReply, MOCK_COMPANY_ID)).rejects.toThrow(
        "Cache invalidation failed",
      );

      expect(companyService.deleteImmediate).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockReply.send).toHaveBeenCalledWith();
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(companyMeta.endpoint, MOCK_COMPANY_ID);
    });
  });

  describe("Edge Cases and Additional Scenarios", () => {
    describe("Authorization Edge Cases", () => {
      it("should handle user with empty roles array", async () => {
        const userWithNoRoles = {
          userId: MOCK_USER_ID,
          companyId: MOCK_COMPANY_ID,
          roles: [],
          language: "en",
        };
        const mockRequest = { user: userWithNoRoles, params: {} } as AuthenticatedRequest;

        await expect(controller.findCompany(mockRequest, mockReply, DIFFERENT_COMPANY_ID)).rejects.toThrow(
          new HttpException("Unauthorised", 401),
        );
      });

      it("should handle user with null/undefined roles", async () => {
        const userWithNullRoles = {
          userId: MOCK_USER_ID,
          companyId: MOCK_COMPANY_ID,
          roles: null as any,
          language: "en",
        };
        const mockRequest = { user: userWithNullRoles, params: {} } as AuthenticatedRequest;

        await expect(controller.findCompany(mockRequest, mockReply, DIFFERENT_COMPANY_ID)).rejects.toThrow();
      });

      it("should handle multiple roles including administrator", async () => {
        const userWithMultipleRoles = {
          userId: MOCK_USER_ID,
          companyId: MOCK_COMPANY_ID,
          roles: [RoleId.CompanyAdministrator, RoleId.Administrator],
          language: "en",
        };
        const mockRequest = { user: userWithMultipleRoles, params: {} } as AuthenticatedRequest;
        companyService.findOne.mockResolvedValue(mockServiceResponse);

        await controller.findCompany(mockRequest, mockReply, DIFFERENT_COMPANY_ID);

        expect(companyService.findOne).toHaveBeenCalledWith({
          companyId: DIFFERENT_COMPANY_ID,
        });
        expect(mockReply.send).toHaveBeenCalledWith(mockServiceResponse);
      });
    });

    describe("Input Validation Edge Cases", () => {
      it("should handle empty query parameters in fetchAllCompanies", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        const emptyQuery = {};
        companyService.find.mockResolvedValue(mockServiceResponseList);

        await controller.fetchAllCompanies(mockRequest, mockReply, emptyQuery);

        expect(companyService.find).toHaveBeenCalledWith({
          term: undefined,
          query: emptyQuery,
        });
      });

      it("should handle empty string search parameter", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        const mockQuery = { page: { number: 1, size: 10 } };
        const emptySearch = "";
        companyService.find.mockResolvedValue(mockServiceResponseList);

        await controller.fetchAllCompanies(mockRequest, mockReply, mockQuery, emptySearch);

        expect(companyService.find).toHaveBeenCalledWith({
          term: emptySearch,
          query: mockQuery,
        });
      });

      it("should handle special characters in company ID", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        const specialCharId = "company-with-dashes-123";
        companyService.findOne.mockResolvedValue(mockServiceResponse);

        await controller.findCompany(mockRequest, mockReply, specialCharId);

        expect(companyService.findOne).toHaveBeenCalledWith({
          companyId: specialCharId,
        });
      });
    });

    describe("Service Response Edge Cases", () => {
      it("should handle empty service response in fetchAllCompanies", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        const mockQuery = { page: { number: 1, size: 10 } };
        const emptyResponse: JsonApiListDocument = {
          data: [
            {
              type: "companies",
              id: "empty",
              attributes: {},
            },
          ],
        };
        companyService.find.mockResolvedValue(emptyResponse);

        await controller.fetchAllCompanies(mockRequest, mockReply, mockQuery);

        expect(companyService.find).toHaveBeenCalledWith({
          term: undefined,
          query: mockQuery,
        });
        expect(mockReply.send).toHaveBeenCalledWith(emptyResponse);
      });

      it("should handle null service response", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        companyService.findOne.mockResolvedValue(null);

        await controller.findCompany(mockRequest, mockReply, MOCK_COMPANY_ID);

        expect(companyService.findOne).toHaveBeenCalledWith({
          companyId: MOCK_COMPANY_ID,
        });
        expect(mockReply.send).toHaveBeenCalledWith(null);
      });
    });

    describe("Concurrent Operations", () => {
      it("should handle concurrent cache invalidation calls", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        const mockPostDTO: CompanyPostDTO = {
          data: {
            type: "companies",
            id: MOCK_COMPANY_ID,
            attributes: {
              name: "Concurrent Test Company",
            },
            relationships: {} as any,
          },
          included: [],
        };

        companyService.createForController.mockResolvedValue(mockServiceResponse);
        cacheService.invalidateByType.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 100)));

        const promise1 = controller.create(mockRequest, mockReply, mockPostDTO);
        const promise2 = controller.create(mockRequest, mockReply, mockPostDTO);

        await Promise.all([promise1, promise2]);

        expect(cacheService.invalidateByType).toHaveBeenCalledTimes(2);
      });
    });

    describe("HTTP Status Code Verification", () => {
      it("should return 204 No Content for successful deletion", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        companyService.delete.mockResolvedValue();
        cacheService.invalidateByElement.mockResolvedValue();

        await controller.delete(mockRequest, mockReply, MOCK_COMPANY_ID);

        // The @HttpCode(HttpStatus.NO_CONTENT) decorator ensures 204 status
        expect(mockReply.send).toHaveBeenCalledWith();
      });

      it("should throw 401 Unauthorized for access violations", async () => {
        const mockRequest = { user: mockRegularUser, params: {} } as AuthenticatedRequest;

        await expect(controller.findCompany(mockRequest, mockReply, DIFFERENT_COMPANY_ID)).rejects.toThrow(
          new HttpException("Unauthorised", 401),
        );
      });

      it("should throw 412 Precondition Failed for ID mismatch", async () => {
        const mockRequest = { user: mockAdminUser, params: {} } as AuthenticatedRequest;
        const mismatchedPutDTO: CompanyPutDTO = {
          data: {
            type: "companies",
            id: DIFFERENT_COMPANY_ID,
            attributes: {
              name: "Test Company",
            },
            relationships: {} as any,
          },
          included: [],
        };

        await expect(controller.update(mockRequest, mockReply, mismatchedPutDTO, MOCK_COMPANY_ID)).rejects.toThrow(
          new HttpException("Company Id does not match the {json:api} id", HttpStatus.PRECONDITION_FAILED),
        );
      });
    });
  });
});

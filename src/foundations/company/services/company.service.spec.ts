/**
 * Company Service Unit Tests
 *
 * Tests the CompanyService class that handles business logic for Company operations.
 * These tests verify that the service works correctly before and after migration.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mocked } from "vitest";
import { ForbiddenException, HttpException, HttpStatus } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, TestingModule } from "@nestjs/testing";
import { getQueueToken } from "@nestjs/bullmq";
import { ModuleRef } from "@nestjs/core";
import { ClsService } from "nestjs-cls";
import { Queue } from "bullmq";
import { CompanyService } from "./company.service";
import { CompanyPutDataDTO } from "../dtos/company.put.dto";
import { CompanyRepository } from "../repositories/company.repository";
import { S3ClientKeyService } from "../../s3/services/s3-client-key.service";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { VersionService } from "../../../core/version/services/version.service";
import { WebSocketService } from "../../../core/websocket/services/websocket.service";
import { QueueId } from "../../../config/enums/queue.id";
import { Company } from "../entities/company";
import { deletionNoticeRegistry } from "../../../common/registries/deletion-notice.registry";
import { EventEmitter2 } from "@nestjs/event-emitter";
import {
  COMPANY_AI_DISABLED_EVENT,
  COMPANY_CREDITS_GRANTED_EVENT,
  COMPANY_CREDITS_USED_EVENT,
} from "../events/company.events";

describe("CompanyService", () => {
  let service: CompanyService;
  let mockRepository: Mocked<CompanyRepository>;
  let mockJsonApiService: Mocked<JsonApiService>;
  let mockQueue: Mocked<Queue>;
  let mockClsService: Mocked<ClsService>;
  let mockNeo4jService: Mocked<Neo4jService>;
  let mockVersionService: Mocked<VersionService>;
  let mockModuleRef: Mocked<ModuleRef>;
  let mockWebSocketService: Mocked<WebSocketService>;
  let mockConfigService: Mocked<ConfigService>;
  let mockEventEmitter: Mocked<EventEmitter2>;

  const MOCK_COMPANY_ID = "company-123";
  const MOCK_COMPANY: Company = {
    id: MOCK_COMPANY_ID,
    type: "companies",
    name: "Test Company",
    logo: "logos/test.png",
    logoUrl: "https://s3.amazonaws.com/logos/test.png",
    isActiveSubscription: true,
    ownerEmail: "owner@test.com",
    monthlyCredits: 10000,
    availableMonthlyCredits: 5000,
    availableExtraCredits: 2000,
    configurations: '{"setting": true}',
    feature: [],
    module: [],
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-06-15"),
  };

  beforeEach(async () => {
    mockRepository = {
      findByCompanyId: vi.fn(),
      createCompanyNode: vi.fn(),
      update: vi.fn(),
      updateConfigurations: vi.fn(),
      find: vi.fn(),
      findSingle: vi.fn(),
      delete: vi.fn(),
      useCredits: vi.fn(),
      updateTokens: vi.fn(),
    } as any;

    mockJsonApiService = {
      buildSingle: vi.fn(),
      buildList: vi.fn(),
    } as any;

    mockQueue = {
      add: vi.fn(),
    } as any;

    mockClsService = {
      get: vi.fn(),
      set: vi.fn(),
    } as any;

    mockNeo4jService = {} as any;
    mockVersionService = {} as any;
    mockModuleRef = {} as any;

    mockWebSocketService = {
      sendMessageToCompany: vi.fn(),
    } as any;

    // Credits enabled by default (creditCost > 0) so the pre-existing cases keep
    // exercising the gated behaviour; individual cases override this.
    mockConfigService = {
      get: vi.fn().mockReturnValue({ creditCost: 0.01, minCreditsPerRecord: 0.1 }),
    } as any;

    mockEventEmitter = {
      emit: vi.fn(),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CompanyService,
        { provide: CompanyRepository, useValue: mockRepository },
        { provide: JsonApiService, useValue: mockJsonApiService },
        { provide: getQueueToken(QueueId.COMPANY), useValue: mockQueue },
        { provide: ClsService, useValue: mockClsService },
        { provide: Neo4jService, useValue: mockNeo4jService },
        { provide: VersionService, useValue: mockVersionService },
        { provide: ModuleRef, useValue: mockModuleRef },
        { provide: WebSocketService, useValue: mockWebSocketService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: EventEmitter2, useValue: mockEventEmitter },
      ],
    }).compile();

    service = module.get<CompanyService>(CompanyService);
  });

  describe("validate", () => {
    it("should not throw when company exists", async () => {
      mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);

      await expect(service.validate({ companyId: MOCK_COMPANY_ID })).resolves.not.toThrow();

      expect(mockRepository.findByCompanyId).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
    });

    it("should throw HttpException when company not found", async () => {
      mockRepository.findByCompanyId.mockResolvedValue(null);

      await expect(service.validate({ companyId: "nonexistent" })).rejects.toThrow(
        new HttpException("Company not found", HttpStatus.UNAUTHORIZED),
      );
    });
  });

  describe("validateCompanyCredits", () => {
    it("should not throw when company has available monthly credits", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 1000,
        availableExtraCredits: 0,
      });

      await expect(service.validateCompanyCredits({ companyId: MOCK_COMPANY_ID })).resolves.not.toThrow();
    });

    it("should not throw when company has available extra credits", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 0,
        availableExtraCredits: 500,
      });

      await expect(service.validateCompanyCredits({ companyId: MOCK_COMPANY_ID })).resolves.not.toThrow();
    });

    it("should throw NO_CREDITS when no credits available", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 0,
        availableExtraCredits: 0,
      });

      await expect(service.validateCompanyCredits({ companyId: MOCK_COMPANY_ID })).rejects.toThrow(
        new HttpException("NO_CREDITS", HttpStatus.PAYMENT_REQUIRED),
      );
    });

    it("should throw NO_CREDITS when credits are negative", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: -10,
        availableExtraCredits: -5,
      });

      await expect(service.validateCompanyCredits({ companyId: MOCK_COMPANY_ID })).rejects.toThrow(
        new HttpException("NO_CREDITS", HttpStatus.PAYMENT_REQUIRED),
      );
    });
  });

  describe("hasAvailableCredits", () => {
    it("keeps the any-credits rule when no amount is given", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 0.01,
        availableExtraCredits: 0,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID })).resolves.toBe(true);
    });

    it("compares the balance with the estimated cost converted to credits", async () => {
      // creditCost 0.01 €/credit (beforeEach): 0.50 € → 50 credits
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 30,
        availableExtraCredits: 19.9,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCostEur: 0.5 })).resolves.toBe(
        false,
      );
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 30,
        availableExtraCredits: 20,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCostEur: 0.5 })).resolves.toBe(
        true,
      );
    });

    it("ignores a negative balance on one side when summing", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: -5,
        availableExtraCredits: 50,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCostEur: 0.5 })).resolves.toBe(
        true,
      );
    });

    it("returns true for any amount when credits are disabled", async () => {
      mockConfigService.get.mockReturnValue({ creditCost: 0, minCreditsPerRecord: 0.1 });
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 0,
        availableExtraCredits: 0,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCostEur: 99 })).resolves.toBe(
        true,
      );
    });

    it("compares the balance with an amount already expressed in credits", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 3,
        availableExtraCredits: 1.5,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCredits: 5 })).resolves.toBe(
        false,
      );
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCredits: 4.5 })).resolves.toBe(
        true,
      );
    });

    it("treats a zero credit amount as the any-credits rule", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 0,
        availableExtraCredits: 0,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCredits: 0 })).resolves.toBe(
        false,
      );
    });

    it("returns true for any credit amount when credits are disabled", async () => {
      mockConfigService.get.mockReturnValue({ creditCost: 0, minCreditsPerRecord: 0.1 });
      mockRepository.findByCompanyId.mockResolvedValue({
        ...MOCK_COMPANY,
        availableMonthlyCredits: 0,
        availableExtraCredits: 0,
      });
      await expect(service.hasAvailableCredits({ companyId: MOCK_COMPANY_ID, estimatedCredits: 99 })).resolves.toBe(
        true,
      );
    });
  });

  describe("isAiEnabled", () => {
    it("returns true when the company has no aiEnabled property (legacy row)", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID } as Company);

      await expect(service.isAiEnabled({ companyId: MOCK_COMPANY_ID })).resolves.toBe(true);
    });

    it("returns true when aiEnabled is true", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);

      await expect(service.isAiEnabled({ companyId: MOCK_COMPANY_ID })).resolves.toBe(true);
    });

    it("returns false ONLY when aiEnabled is explicitly false", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: false } as Company);

      await expect(service.isAiEnabled({ companyId: MOCK_COMPANY_ID })).resolves.toBe(false);
    });

    it("returns true (does NOT throw) when the company row is absent", async () => {
      // Neo4jService.readOne returns null for zero rows. Without the optional
      // chain this is a TypeError, and callers that wrap the lookup in a
      // try/catch (finalize-recording.processor) swallow it and silently
      // behave as AI-off — a company on a normal AI plan losing AI with no
      // zero-token plan anywhere in the picture.
      mockRepository.findByCompanyId.mockResolvedValue(null as any);

      await expect(service.isAiEnabled({ companyId: MOCK_COMPANY_ID })).resolves.toBe(true);
    });

    it("is independent of credit balances", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({
        id: MOCK_COMPANY_ID,
        aiEnabled: true,
        availableMonthlyCredits: 0,
        availableExtraCredits: 0,
      } as Company);

      await expect(service.isAiEnabled({ companyId: MOCK_COMPANY_ID })).resolves.toBe(true);
    });
  });

  describe("updateTokensAndAiFlag", () => {
    it("writes the balances and the flag through the repository", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);

      await service.updateTokensAndAiFlag({
        companyId: MOCK_COMPANY_ID,
        monthlyCredits: 0,
        availableMonthlyCredits: 0,
        aiEnabled: false,
      });

      expect(mockRepository.updateTokens).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
        monthlyCredits: 0,
        availableMonthlyCredits: 0,
        aiEnabled: false,
      });
    });

    it("emits COMPANY_AI_DISABLED_EVENT when aiEnabled goes true -> false", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: false });

      expect(mockEventEmitter.emit).toHaveBeenCalledWith(COMPANY_AI_DISABLED_EVENT, {
        companyId: MOCK_COMPANY_ID,
      });
    });

    it("does NOT emit when the company was already AI-free", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: false } as Company);

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: false });

      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith(COMPANY_AI_DISABLED_EVENT, expect.anything());
    });

    it("does NOT emit when AI is being enabled", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: false } as Company);

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: true });

      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith(COMPANY_AI_DISABLED_EVENT, expect.anything());
    });

    // The flag rides the current-user payload, which is fetched once per
    // session and cookie-backed. Without this broadcast a live session keeps
    // the stale capability until the user logs out and back in — a page reload
    // is not enough.
    it("broadcasts company:subscription_updated when AI is switched OFF", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: false });

      expect(mockWebSocketService.sendMessageToCompany).toHaveBeenCalledWith(
        MOCK_COMPANY_ID,
        "company:subscription_updated",
        { type: "company:subscription_updated", companyId: MOCK_COMPANY_ID },
      );
    });

    // The direction that was actually broken: upgrading back to an AI plan left
    // the owner staring at an AI-free product.
    it("broadcasts company:subscription_updated when AI is switched ON", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: false } as Company);

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: true });

      expect(mockWebSocketService.sendMessageToCompany).toHaveBeenCalledWith(
        MOCK_COMPANY_ID,
        "company:subscription_updated",
        { type: "company:subscription_updated", companyId: MOCK_COMPANY_ID },
      );
    });

    it("does NOT broadcast when the flag is unchanged (every renewal)", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: true });

      expect(mockWebSocketService.sendMessageToCompany).not.toHaveBeenCalled();
    });

    it("still completes the write when the broadcast throws", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);
      mockWebSocketService.sendMessageToCompany.mockRejectedValueOnce(new Error("socket gone"));

      await expect(
        service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, aiEnabled: false, monthlyCredits: 0 }),
      ).resolves.not.toThrow();

      expect(mockRepository.updateTokens).toHaveBeenCalled();
    });

    it("updateTokensAndAiFlag emits COMPANY_CREDITS_GRANTED_EVENT only when availableMonthlyCredits is passed", async () => {
      mockRepository.findByCompanyId.mockResolvedValue({ id: MOCK_COMPANY_ID, aiEnabled: true } as Company);

      await service.updateTokensAndAiFlag({
        companyId: MOCK_COMPANY_ID,
        monthlyCredits: 200,
        availableMonthlyCredits: 200,
        aiEnabled: true,
      });

      expect(mockEventEmitter.emit).toHaveBeenCalledWith(COMPANY_CREDITS_GRANTED_EVENT, {
        companyId: MOCK_COMPANY_ID,
        grantedCredits: 200,
      });

      mockEventEmitter.emit.mockClear();

      await service.updateTokensAndAiFlag({ companyId: MOCK_COMPANY_ID, monthlyCredits: 200, aiEnabled: true });

      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith(COMPANY_CREDITS_GRANTED_EVENT, expect.anything());
    });
  });

  describe("useCredits", () => {
    const MOCK_BALANCES = { availableMonthlyCredits: 4850.25, availableExtraCredits: 2000 };

    it("should call repository to use credits", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockResolvedValue(MOCK_BALANCES);

      await service.useCredits({ credits: 9.51 });

      expect(mockRepository.useCredits).toHaveBeenCalledWith({ credits: 9.51 });
    });

    it("should broadcast the credits update via websocket with the new balances", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockResolvedValue(MOCK_BALANCES);

      await service.useCredits({ credits: 9.51 });

      expect(mockWebSocketService.sendMessageToCompany).toHaveBeenCalledWith(
        MOCK_COMPANY_ID,
        "company:credits_updated",
        {
          type: "company:credits_updated",
          companyId: MOCK_COMPANY_ID,
          availableMonthlyCredits: 4850.25,
          availableExtraCredits: 2000,
        },
      );
    });

    it("should not broadcast if companyId is not set", async () => {
      mockClsService.get.mockReturnValue(undefined);
      mockRepository.useCredits.mockResolvedValue(MOCK_BALANCES);

      await service.useCredits({ credits: 9.51 });

      expect(mockWebSocketService.sendMessageToCompany).not.toHaveBeenCalled();
    });

    it("should not broadcast when nothing was consumed", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockResolvedValue(undefined);

      await service.useCredits({ credits: 0 });

      expect(mockWebSocketService.sendMessageToCompany).not.toHaveBeenCalled();
    });

    it("useCredits emits COMPANY_CREDITS_USED_EVENT with the new balances", async () => {
      mockClsService.get.mockReturnValue("c1");
      mockRepository.useCredits.mockResolvedValue({ availableMonthlyCredits: 30, availableExtraCredits: 0 });

      await service.useCredits({ credits: 5 });

      expect(mockEventEmitter.emit).toHaveBeenCalledWith(COMPANY_CREDITS_USED_EVENT, {
        companyId: "c1",
        availableMonthlyCredits: 30,
        availableExtraCredits: 0,
      });
    });

    it("useCredits does not emit when nothing was consumed", async () => {
      mockClsService.get.mockReturnValue("c1");
      mockRepository.useCredits.mockResolvedValue(undefined);

      await service.useCredits({ credits: 0 });

      expect(mockEventEmitter.emit).not.toHaveBeenCalledWith(COMPANY_CREDITS_USED_EVENT, expect.anything());
    });

    it("useCredits emits even when the websocket push throws", async () => {
      mockClsService.get.mockReturnValue("c1");
      mockRepository.useCredits.mockResolvedValue({ availableMonthlyCredits: 30, availableExtraCredits: 0 });
      mockWebSocketService.sendMessageToCompany.mockRejectedValueOnce(new Error("socket gone"));

      await expect(service.useCredits({ credits: 5 })).rejects.toThrow("socket gone");

      expect(mockEventEmitter.emit).toHaveBeenCalledWith(COMPANY_CREDITS_USED_EVENT, {
        companyId: "c1",
        availableMonthlyCredits: 30,
        availableExtraCredits: 0,
      });
    });
  });

  describe("handleTokenUsageRecorded", () => {
    it("forwards the recorded credits to the company balance deduction", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockResolvedValue(undefined);

      await service.handleTokenUsageRecorded({ input: 100, output: 50, cost: 0.038, credits: 9.51 });

      expect(mockRepository.useCredits).toHaveBeenCalledWith({ credits: 9.51 });
    });

    it("does not throw when deduction fails (best-effort)", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockRejectedValue(new Error("boom"));

      await expect(
        service.handleTokenUsageRecorded({ input: 100, output: 50, cost: 0.038, credits: 9.51 }),
      ).resolves.toBeUndefined();
    });
  });

  describe("createCompanyFromDTO", () => {
    it("should create a company with all parameters", async () => {
      const postData = {
        id: MOCK_COMPANY_ID,
        attributes: {
          name: "New Company",
          configurations: '{"key": "value"}',
          monthlyCredits: 5000,
          availableMonthlyCredits: 5000,
          availableExtraCredits: 1000,
        },
        relationships: {
          features: {
            data: [{ id: "feature-1", type: "features" }],
          },
        },
      };

      mockRepository.createCompanyNode.mockResolvedValue(MOCK_COMPANY);

      const result = await service.createCompanyFromDTO({ data: postData as any });

      expect(mockRepository.createCompanyNode).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
        name: "New Company",
        configurations: '{"key": "value"}',
        monthlyCredits: 5000,
        availableMonthlyCredits: 5000,
        availableExtraCredits: 1000,
        featureIds: ["feature-1"],
      });
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should handle missing relationships", async () => {
      const postData = {
        id: MOCK_COMPANY_ID,
        attributes: {
          name: "Minimal Company",
        },
      };

      mockRepository.createCompanyNode.mockResolvedValue(MOCK_COMPANY);

      await service.createCompanyFromDTO({ data: postData as any });

      expect(mockRepository.createCompanyNode).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
        name: "Minimal Company",
        configurations: undefined,
        monthlyCredits: undefined,
        availableMonthlyCredits: undefined,
        availableExtraCredits: undefined,
        featureIds: undefined,
      });
    });
  });

  describe("createForController", () => {
    it("should create company and return JSON:API response", async () => {
      const postData = {
        id: MOCK_COMPANY_ID,
        attributes: {
          name: "Controller Company",
          configurations: "",
          monthlyCredits: 1000,
          availableMonthlyCredits: 1000,
          availableExtraCredits: 0,
        },
        relationships: {
          features: { data: [] },
          modules: { data: [] },
        },
      };

      const mockJsonApiResponse = { type: "companies", id: MOCK_COMPANY_ID };
      mockRepository.createCompanyNode.mockResolvedValue(MOCK_COMPANY);
      mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);
      mockJsonApiService.buildSingle.mockResolvedValue(mockJsonApiResponse);

      const result = await service.createForController({ data: postData as any });

      expect(mockRepository.createCompanyNode).toHaveBeenCalled();
      expect(mockRepository.findByCompanyId).toHaveBeenCalledWith({ companyId: MOCK_COMPANY_ID });
      expect(mockJsonApiService.buildSingle).toHaveBeenCalled();
      expect(result).toEqual(mockJsonApiResponse);
    });
  });

  describe("update", () => {
    it("refuses a logo key the caller may not reference, before writing", async () => {
      const clientKeys = {
        assertClientKey: vi.fn().mockRejectedValue(new ForbiddenException("You cannot reference this file.")),
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          CompanyService,
          { provide: CompanyRepository, useValue: mockRepository },
          { provide: JsonApiService, useValue: mockJsonApiService },
          { provide: getQueueToken(QueueId.COMPANY), useValue: mockQueue },
          { provide: ClsService, useValue: mockClsService },
          { provide: Neo4jService, useValue: mockNeo4jService },
          { provide: VersionService, useValue: mockVersionService },
          { provide: ModuleRef, useValue: mockModuleRef },
          { provide: WebSocketService, useValue: mockWebSocketService },
          { provide: ConfigService, useValue: mockConfigService },
          { provide: EventEmitter2, useValue: mockEventEmitter },
          { provide: S3ClientKeyService, useValue: clientKeys },
        ],
      }).compile();
      const guarded = module.get<CompanyService>(CompanyService);
      const logo = "companies/other-company/companies/other-company/other-company.1.png";

      await expect(
        guarded.update({ data: { id: MOCK_COMPANY_ID, attributes: { name: "N", logo } } as any }),
      ).rejects.toThrow(ForbiddenException);
      expect(clientKeys.assertClientKey).toHaveBeenCalledWith({ key: logo, folder: "companies" });
      expect(mockRepository.update).not.toHaveBeenCalled();
    });

    it("should update company and return JSON:API response", async () => {
      const putData = {
        id: MOCK_COMPANY_ID,
        attributes: {
          name: "Updated Company",
          configurations: '{"updated": true}',
          logo: "logos/updated.png",
          monthlyCredits: 20000,
          availableMonthlyCredits: 15000,
          availableExtraCredits: 3000,
        },
        relationships: {
          features: { data: [{ id: "feature-2", type: "features" }] },
          modules: { data: [{ id: "module-1", type: "modules" }] },
        },
      };

      const mockJsonApiResponse = { type: "companies", id: MOCK_COMPANY_ID };
      mockRepository.update.mockResolvedValue();
      mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);
      mockJsonApiService.buildSingle.mockResolvedValue(mockJsonApiResponse);

      const result = await service.update({ data: putData as any });

      expect(mockRepository.update).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
        name: "Updated Company",
        configurations: '{"updated": true}',
        logo: "logos/updated.png",
        monthlyCredits: 20000,
        availableMonthlyCredits: 15000,
        availableExtraCredits: 3000,
        featureIds: ["feature-2"],
        moduleIds: ["module-1"],
      });
      expect(result).toEqual(mockJsonApiResponse);
    });

    describe("entitlements", () => {
      const attributes = {
        name: "Updated Company",
        city: "London",
        monthlyCredits: 20000,
        availableMonthlyCredits: 15000,
        availableExtraCredits: 3000,
      };
      const features = { data: [{ id: "feature-2", type: "features" }] };
      const modules = { data: [{ id: "module-1", type: "modules" }] };
      const putData = (relationships?: object) =>
        ({ type: "companies", id: MOCK_COMPANY_ID, attributes, relationships }) as unknown as CompanyPutDataDTO;
      const written = () => mockRepository.update.mock.calls[0][0];

      beforeEach(() => {
        mockRepository.update.mockResolvedValue();
        mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);
      });

      const expectCreditsKept = () => {
        expect(written().monthlyCredits).toBeUndefined();
        expect(written().availableMonthlyCredits).toBeUndefined();
        expect(written().availableExtraCredits).toBeUndefined();
      };

      it("none keeps features, modules and credits, and still saves the rest", async () => {
        await service.update({ data: putData({ features, modules }), entitlements: "none" });

        expect(written()).toMatchObject({
          name: "Updated Company",
          city: "London",
          keepFeatures: true,
          keepModules: true,
        });
        expectCreditsKept();
      });

      it("features changes the features only", async () => {
        await service.update({ data: putData({ features, modules }), entitlements: "features" });

        expect(written()).toMatchObject({ featureIds: ["feature-2"], keepFeatures: false, keepModules: true });
        expectCreditsKept();
      });

      it.each([
        { body: "no features relationship", relationships: { modules } },
        { body: "no relationships", relationships: undefined },
      ])("features with $body keeps the stored features", async ({ relationships }) => {
        await service.update({ data: putData(relationships), entitlements: "features" });

        expect(written()).toMatchObject({ keepFeatures: true, keepModules: true });
        expectCreditsKept();
      });

      it("features with an empty list removes every feature", async () => {
        await service.update({ data: putData({ features: { data: [] } }), entitlements: "features" });

        expect(written()).toMatchObject({ featureIds: [], keepFeatures: false });
      });

      it("all passes the same as no entitlements", async () => {
        await service.update({ data: putData({ features, modules }) });
        await service.update({ data: putData({ features, modules }), entitlements: "all" });

        const [[byDefault], [all]] = mockRepository.update.mock.calls;
        expect(all).toEqual(byDefault);
        expect(all).toMatchObject({
          monthlyCredits: 20000,
          availableMonthlyCredits: 15000,
          availableExtraCredits: 3000,
          featureIds: ["feature-2"],
          moduleIds: ["module-1"],
        });
        expect(all.keepFeatures).toBeUndefined();
        expect(all.keepModules).toBeUndefined();
      });
    });
  });

  describe("updateConfigurations", () => {
    it("should update only configurations and return JSON:API response", async () => {
      const configData = {
        id: MOCK_COMPANY_ID,
        attributes: {
          configurations: '{"new": "config"}',
        },
      };

      const mockJsonApiResponse = { type: "companies", id: MOCK_COMPANY_ID };
      mockRepository.updateConfigurations.mockResolvedValue();
      mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);
      mockJsonApiService.buildSingle.mockResolvedValue(mockJsonApiResponse);

      const result = await service.updateConfigurations({ data: configData as any });

      expect(mockRepository.updateConfigurations).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
        configurations: '{"new": "config"}',
      });
      expect(result).toEqual(mockJsonApiResponse);
    });
  });

  describe("find", () => {
    it("should find companies with search term and pagination", async () => {
      const mockCompanies = [MOCK_COMPANY];
      const mockJsonApiResponse = { data: mockCompanies };
      mockRepository.find.mockResolvedValue(mockCompanies);
      mockJsonApiService.buildList.mockResolvedValue(mockJsonApiResponse);

      const result = await service.find({
        term: "test",
        query: { page: { number: 1, size: 10 } },
      });

      expect(mockRepository.find).toHaveBeenCalled();
      expect(mockJsonApiService.buildList).toHaveBeenCalled();
      expect(result).toEqual(mockJsonApiResponse);
    });

    it("should find companies without search term", async () => {
      const mockCompanies: Company[] = [];
      const mockJsonApiResponse = { data: [] };
      mockRepository.find.mockResolvedValue(mockCompanies);
      mockJsonApiService.buildList.mockResolvedValue(mockJsonApiResponse);

      const result = await service.find({
        query: {},
      });

      expect(mockRepository.find).toHaveBeenCalled();
      expect(result).toEqual(mockJsonApiResponse);
    });
  });

  describe("findOne", () => {
    it("should find a single company by ID", async () => {
      const mockJsonApiResponse = { type: "companies", id: MOCK_COMPANY_ID };
      mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);
      mockJsonApiService.buildSingle.mockResolvedValue(mockJsonApiResponse);

      const result = await service.findOne({ companyId: MOCK_COMPANY_ID });

      expect(mockRepository.findByCompanyId).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(mockJsonApiService.buildSingle).toHaveBeenCalled();
      expect(result).toEqual(mockJsonApiResponse);
    });
  });

  describe("findRaw", () => {
    it("should return raw company entity", async () => {
      mockRepository.findByCompanyId.mockResolvedValue(MOCK_COMPANY);

      const result = await service.findRaw({ companyId: MOCK_COMPANY_ID });

      expect(mockRepository.findByCompanyId).toHaveBeenCalledWith({
        companyId: MOCK_COMPANY_ID,
      });
      expect(result).toEqual(MOCK_COMPANY);
    });
  });

  describe("delete", () => {
    it("should add delete job to queue", async () => {
      await service.delete({ id: MOCK_COMPANY_ID });

      expect(mockQueue.add).toHaveBeenCalledWith("deleteCompany", {
        companyId: MOCK_COMPANY_ID,
      });
    });
  });

  describe("deleteFullCompany", () => {
    it("should directly delete company via repository", async () => {
      mockRepository.delete.mockResolvedValue();

      await service.deleteFullCompany({ companyId: MOCK_COMPANY_ID });

      expect(mockRepository.delete).toHaveBeenCalledWith({
        id: MOCK_COMPANY_ID,
      });
    });
  });

  describe("deleteImmediate", () => {
    it("should fall back to repository delete when no deletion handler is provided", async () => {
      mockRepository.delete.mockResolvedValue();

      await service.deleteImmediate({ companyId: MOCK_COMPANY_ID });

      expect(mockRepository.delete).toHaveBeenCalledWith({
        id: MOCK_COMPANY_ID,
      });
    });

    it("should use provided company name when available", async () => {
      mockRepository.delete.mockResolvedValue();

      await service.deleteImmediate({ companyId: MOCK_COMPANY_ID, companyName: "Test Company" });

      expect(mockRepository.delete).toHaveBeenCalledWith({
        id: MOCK_COMPANY_ID,
      });
    });
  });

  describe("deletion notice", () => {
    afterEach(() => deletionNoticeRegistry.clear());

    const withHandler = (handler: { deleteCompany: ReturnType<typeof vi.fn> }) =>
      new CompanyService(
        mockJsonApiService,
        mockRepository,
        mockQueue,
        mockClsService,
        mockNeo4jService,
        mockVersionService,
        mockModuleRef,
        mockWebSocketService,
        mockConfigService,
        handler as any,
      );

    const deletions: [string, () => Promise<void>][] = [
      ["delete", () => service.delete({ id: MOCK_COMPANY_ID })],
      ["deleteFullCompany", () => service.deleteFullCompany({ companyId: MOCK_COMPANY_ID })],
      ["deleteImmediate", () => service.deleteImmediate({ companyId: MOCK_COMPANY_ID })],
    ];

    it.each(deletions)("%s gives the notice before it queues or deletes anything", async (_name, run) => {
      const notice = vi.fn(async () => {
        expect(mockQueue.add).not.toHaveBeenCalled();
        expect(mockRepository.delete).not.toHaveBeenCalled();
      });
      deletionNoticeRegistry.beforeCompanyDeletion("package", notice);

      await run();

      expect(notice).toHaveBeenCalledExactlyOnceWith({ companyId: MOCK_COMPANY_ID });
    });

    it.each(deletions)("%s passes a refusal on, and neither queues nor deletes", async (_name, run) => {
      deletionNoticeRegistry.beforeCompanyDeletion("package", async () => {
        throw new HttpException("still busy", 409);
      });

      await expect(run()).rejects.toMatchObject({ status: 409 });

      expect(mockQueue.add).not.toHaveBeenCalled();
      expect(mockRepository.delete).not.toHaveBeenCalled();
    });

    it("a refusal stops before the bound deletion handler", async () => {
      const handler = { deleteCompany: vi.fn() };
      deletionNoticeRegistry.beforeCompanyDeletion("package", async () => {
        throw new HttpException("still busy", 409);
      });

      await expect(withHandler(handler).deleteImmediate({ companyId: MOCK_COMPANY_ID })).rejects.toMatchObject({
        status: 409,
      });

      expect(handler.deleteCompany).not.toHaveBeenCalled();
      expect(mockRepository.findByCompanyId).not.toHaveBeenCalled();
    });

    it("a bound handler runs after the notice", async () => {
      const handler = { deleteCompany: vi.fn() };
      const notice = vi.fn(async () => undefined);
      deletionNoticeRegistry.beforeCompanyDeletion("package", notice);

      await withHandler(handler).deleteImmediate({ companyId: MOCK_COMPANY_ID });

      expect(handler.deleteCompany).toHaveBeenCalledTimes(1);
      expect(notice).toHaveBeenCalledTimes(1);
      expect(notice.mock.invocationCallOrder[0]).toBeLessThan(handler.deleteCompany.mock.invocationCallOrder[0]);
    });
  });

  describe("setDefaultCompanyRequestConfigurationForContactRequests", () => {
    it("should not modify CLS when companyId is already set", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      await service.setDefaultCompanyRequestConfigurationForContactRequests();

      expect(mockRepository.findSingle).not.toHaveBeenCalled();
      expect(mockClsService.set).not.toHaveBeenCalled();
    });

    it("should set companyId in CLS when not set and company exists", async () => {
      mockClsService.get.mockReturnValue(undefined);
      mockRepository.findSingle.mockResolvedValue(MOCK_COMPANY);

      await service.setDefaultCompanyRequestConfigurationForContactRequests();

      expect(mockRepository.findSingle).toHaveBeenCalled();
      expect(mockClsService.set).toHaveBeenCalledWith("companyId", MOCK_COMPANY_ID);
    });

    it("should throw Forbidden when no company exists", async () => {
      mockClsService.get.mockReturnValue(undefined);
      mockRepository.findSingle.mockResolvedValue(null);

      await expect(service.setDefaultCompanyRequestConfigurationForContactRequests()).rejects.toThrow(
        new HttpException("Forbidden", HttpStatus.FORBIDDEN),
      );
    });
  });

  describe("handleTokenUsageRecorded", () => {
    const payload = { input: 10, output: 5, cost: 0.01, credits: 1 };

    it("deducts the credits of the company in the request context", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockResolvedValue({ availableMonthlyCredits: 4999, availableExtraCredits: 2000 });

      await service.handleTokenUsageRecorded(payload);

      expect(mockRepository.useCredits).toHaveBeenCalledWith({ credits: 1 });
      expect(mockWebSocketService.sendMessageToCompany).toHaveBeenCalledWith(
        MOCK_COMPANY_ID,
        "company:credits_updated",
        expect.objectContaining({ companyId: MOCK_COMPANY_ID, availableMonthlyCredits: 4999 }),
      );
    });

    it("bills nothing when the request context has no company (global corpus or automated job)", async () => {
      mockClsService.get.mockReturnValue(undefined);

      await service.handleTokenUsageRecorded(payload);

      expect(mockRepository.useCredits).not.toHaveBeenCalled();
      expect(mockWebSocketService.sendMessageToCompany).not.toHaveBeenCalled();
    });

    it("never throws back into the emitter when the deduction fails", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
      mockRepository.useCredits.mockRejectedValue(new Error("Neo4j down"));

      await expect(service.handleTokenUsageRecorded(payload)).resolves.toBeUndefined();
    });
  });
});

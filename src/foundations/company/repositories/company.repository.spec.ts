/**
 * Company Repository Unit Tests
 *
 * Tests the CompanyRepository class that handles Neo4j database operations for Company.
 * These tests verify that the repository works correctly before and after migration.
 */

import { describe, it, expect, vi, beforeEach, type Mocked } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { CompanyRepository } from "./company.repository";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { Company, CompanyDescriptor } from "../entities/company";

describe("CompanyRepository", () => {
  let repository: CompanyRepository;
  let mockNeo4jService: Mocked<Neo4jService>;
  let mockClsService: Mocked<ClsService>;
  let mockSecurityService: Mocked<SecurityService>;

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
    mockNeo4jService = {
      initQuery: vi.fn().mockReturnValue({
        query: "",
        queryParams: {},
      }),
      readOne: vi.fn(),
      readMany: vi.fn(),
      writeOne: vi.fn(),
      read: vi.fn(),
      validateExistingNodes: vi.fn(),
    } as any;

    mockClsService = {
      get: vi.fn(),
      set: vi.fn(),
    } as any;

    mockSecurityService = {
      recordAccess: ({ label }: { label: string }) => `/*rbac:${label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: vi.fn().mockImplementation(({ validator }: any) => validator()),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CompanyRepository,
        { provide: Neo4jService, useValue: mockNeo4jService },
        { provide: SecurityService, useValue: mockSecurityService },
        { provide: ClsService, useValue: mockClsService },
      ],
    }).compile();

    repository = module.get<CompanyRepository>(CompanyRepository);
  });

  describe("onModuleInit (inherited from AbstractRepository)", () => {
    it("should create unique constraint for company id", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(null);
      // The inherited implementation also reconciles the descriptor's FULLTEXT index.
      mockNeo4jService.read.mockResolvedValue({ records: [] });

      await repository.onModuleInit();

      expect(mockNeo4jService.writeOne).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining("CREATE CONSTRAINT company_id IF NOT EXISTS"),
        }),
      );
    });
  });

  describe("fetchAll", () => {
    it("should fetch all companies", async () => {
      const mockCompanies = [MOCK_COMPANY];
      mockNeo4jService.readMany.mockResolvedValue(mockCompanies);

      const result = await repository.fetchAll();

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual(mockCompanies);
    });

    it("should return empty array when no companies exist", async () => {
      mockNeo4jService.readMany.mockResolvedValue([]);

      const result = await repository.fetchAll();

      expect(result).toEqual([]);
    });
  });

  describe("findByCompanyId", () => {
    it("should find company by ID with related features and modules", async () => {
      mockNeo4jService.readOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.findByCompanyId({ companyId: MOCK_COMPANY_ID });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should return null when company not found", async () => {
      mockNeo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findByCompanyId({ companyId: "nonexistent" });

      expect(result).toBeNull();
    });
  });

  describe("findCurrent", () => {
    it("should find company with provided companyId", async () => {
      mockNeo4jService.readOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.findCurrent(MOCK_COMPANY_ID);

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should find company without companyId parameter", async () => {
      mockNeo4jService.readOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.findCurrent();

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });
  });

  describe("findSingle", () => {
    it("should find a single company", async () => {
      mockNeo4jService.readOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.findSingle();

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should return null when no company exists", async () => {
      mockNeo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findSingle();

      expect(result).toBeNull();
    });
  });

  describe("createCompanyNode", () => {
    it("should create company with all parameters", async () => {
      mockNeo4jService.validateExistingNodes.mockResolvedValue(undefined);
      mockNeo4jService.writeOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.createCompanyNode({
        companyId: MOCK_COMPANY_ID,
        name: "New Company",
        configurations: '{"key": "value"}',
        monthlyCredits: 5000,
        availableMonthlyCredits: 5000,
        availableExtraCredits: 1000,
        featureIds: ["feature-1", "feature-2"],
        moduleIds: ["module-1"],
      });

      expect(mockNeo4jService.validateExistingNodes).toHaveBeenCalled();
      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should create company with minimal parameters", async () => {
      mockNeo4jService.validateExistingNodes.mockResolvedValue(undefined);
      mockNeo4jService.writeOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.createCompanyNode({
        companyId: MOCK_COMPANY_ID,
        name: "Minimal Company",
      });

      expect(mockNeo4jService.validateExistingNodes).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should validate feature and module IDs before creation", async () => {
      mockNeo4jService.validateExistingNodes.mockResolvedValue(undefined);
      mockNeo4jService.writeOne.mockResolvedValue(MOCK_COMPANY);

      await repository.createCompanyNode({
        companyId: MOCK_COMPANY_ID,
        name: "Company with relations",
        featureIds: ["feature-1"],
        moduleIds: ["module-1"],
      });

      expect(mockNeo4jService.validateExistingNodes).toHaveBeenCalledWith({
        nodes: expect.arrayContaining([
          expect.objectContaining({ id: "feature-1", label: "Feature" }),
          expect.objectContaining({ id: "module-1", label: "Module" }),
        ]),
      });
    });
  });

  describe("update", () => {
    it("should update company with all parameters", async () => {
      mockNeo4jService.validateExistingNodes.mockResolvedValue(undefined);
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.update({
        companyId: MOCK_COMPANY_ID,
        name: "Updated Company",
        configurations: '{"updated": true}',
        logo: "logos/new.png",
        monthlyCredits: 20000,
        availableMonthlyCredits: 15000,
        availableExtraCredits: 3000,
        featureIds: ["feature-new"],
        moduleIds: ["module-new"],
      });

      expect(mockNeo4jService.validateExistingNodes).toHaveBeenCalled();
      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("should update company with only required parameters", async () => {
      mockNeo4jService.validateExistingNodes.mockResolvedValue(undefined);
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.update({
        companyId: MOCK_COMPANY_ID,
        name: "Updated Name Only",
      });

      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    describe("kept relationships", () => {
      const values = {
        companyId: MOCK_COMPANY_ID,
        name: "Updated Company",
        featureIds: ["feature-new"],
        moduleIds: ["module-new"],
      };
      const writtenQuery = (): string => mockNeo4jService.writeOne.mock.calls[0][0].query;
      const validatedNodes = () => mockNeo4jService.validateExistingNodes.mock.calls[0][0].nodes;

      it("with both flags touches no feature, module or credit and ends at SET", async () => {
        await repository.update({ ...values, keepFeatures: true, keepModules: true });

        expect(writtenQuery()).not.toContain("HAS_FEATURE");
        expect(writtenQuery()).not.toContain("HAS_MODULE");
        expect(writtenQuery()).not.toContain("monthlyCredits");
        expect(writtenQuery().trim()).not.toMatch(/WITH company$/);
        expect(writtenQuery().trim()).toMatch(/company\.updatedAt = datetime\(\)$/);
        expect(validatedNodes()).toEqual([]);
      });

      it("with keepModules only still writes the features", async () => {
        await repository.update({ ...values, keepModules: true });

        expect(writtenQuery()).toContain("HAS_FEATURE");
        expect(writtenQuery()).not.toContain("HAS_MODULE");
        expect(validatedNodes()).toEqual([{ id: "feature-new", label: "Feature" }]);
      });

      it("with keepFeatures only still writes the modules", async () => {
        await repository.update({ ...values, keepFeatures: true });

        expect(writtenQuery()).not.toContain("HAS_FEATURE");
        expect(writtenQuery()).toContain("HAS_MODULE");
        expect(validatedNodes()).toEqual([{ id: "module-new", label: "Module" }]);
      });

      it("with neither flag writes both", async () => {
        await repository.update(values);

        expect(writtenQuery()).toContain("HAS_FEATURE");
        expect(writtenQuery()).toContain("HAS_MODULE");
        // One WITH before each block: the base query brings none of its own.
        expect(writtenQuery()).not.toMatch(/WITH company\s+WITH company/);
        expect(validatedNodes()).toHaveLength(2);
      });
    });
  });

  describe("updateConfigurations", () => {
    it("should update only configurations", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateConfigurations({
        companyId: MOCK_COMPANY_ID,
        configurations: '{"newConfig": true}',
      });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("should handle empty configurations", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateConfigurations({
        companyId: MOCK_COMPANY_ID,
        configurations: "",
      });

      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("createByName", () => {
    it("should create company with just name", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.createByName({ name: "Simple Company" });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });
  });

  describe("useCredits", () => {
    /** The deduction waterfall runs inside Neo4j, so the driver echoes the post-write node back. */
    const companyAfterWrite = (availableMonthlyCredits: number, availableExtraCredits: number) => ({
      ...MOCK_COMPANY,
      availableMonthlyCredits,
      availableExtraCredits,
    });

    /**
     * Regression guard for a LOST UPDATE that silently under-billed customers.
     *
     * The query used to project the balances into a `WITH` and subtract from those captured
     * values. `WITH` runs BEFORE `SET` takes the node's write lock, so concurrent deductions
     * all read the same balance and the last writer wins. Measured on a probe node: 200
     * concurrent deductions of 1 credit from 1000 deducted 19 — 90.5% lost. In a real run,
     * 71.44 of 1669.55 credits went uncharged.
     *
     * A unit test cannot exercise concurrency, but it CAN pin the query shape that caused it:
     * every balance read must sit inside the `SET`, where it is evaluated under the lock.
     */
    it("reads every balance inside the SET, never into a WITH before it", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(10, 0));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      await repository.useCredits({ credits: 1 });

      const { query } = mockNeo4jService.writeOne.mock.calls[0][0];
      const beforeSet = query.slice(0, query.indexOf("SET "));

      expect(beforeSet).not.toMatch(/availableMonthlyCredits/);
      expect(beforeSet).not.toMatch(/availableExtraCredits/);
      expect(beforeSet).not.toMatch(/\bWITH\b/);
      // And the arithmetic must reference the properties, i.e. read them at write time.
      expect(query).toMatch(/SET[\s\S]*company\.availableMonthlyCredits[\s\S]*company\.availableMonthlyCredits/);
    });

    it("returns the new balances when the monthly allowance covers the deduction", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(4990.5, 200));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      const result = await repository.useCredits({ credits: 9.5 });

      expect(result).toEqual({ availableMonthlyCredits: 4990.5, availableExtraCredits: 200 });
      const writtenQuery = mockNeo4jService.writeOne.mock.calls[0][0];
      expect(writtenQuery.queryParams).toEqual({ companyId: MOCK_COMPANY_ID, credits: 9.5 });
    });

    it("returns the new balances when the deduction spills from monthly into extra", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(0, 450.25));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      const result = await repository.useCredits({ credits: 149.75 });

      expect(result).toEqual({ availableMonthlyCredits: 0, availableExtraCredits: 450.25 });
    });

    it("returns the new balances when deducting from extra only", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(0, 850));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      const result = await repository.useCredits({ credits: 150 });

      expect(result).toEqual({ availableMonthlyCredits: 0, availableExtraCredits: 850 });
    });

    it("returns a negative extra balance unchanged — balances are deliberately not clamped", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(0, -12.4));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      const result = await repository.useCredits({ credits: 20 });

      expect(result).toEqual({ availableMonthlyCredits: 0, availableExtraCredits: -12.4 });
    });

    it("uses the explicit companyId when provided instead of the CLS one", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(10, 0));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      await repository.useCredits({ credits: 1, companyId: "explicit-company-id" });

      const writtenQuery = mockNeo4jService.writeOne.mock.calls[0][0];
      expect(writtenQuery.queryParams.companyId).toBe("explicit-company-id");
    });

    it("does nothing when zero or negative credits are consumed", async () => {
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      const zero = await repository.useCredits({ credits: 0 });
      const negative = await repository.useCredits({ credits: -5 });

      expect(zero).toBeUndefined();
      expect(negative).toBeUndefined();
      expect(mockNeo4jService.readOne).not.toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).not.toHaveBeenCalled();
    });

    it("returns undefined when the company node does not exist", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      const result = await repository.useCredits({ credits: 5 });

      expect(result).toBeUndefined();
    });

    it("deducts atomically — a single MATCH ... SET ... RETURN statement, no separate read", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(companyAfterWrite(1, 1));
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);

      await repository.useCredits({ credits: 5 });

      expect(mockNeo4jService.readOne).not.toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalledTimes(1);

      const { query } = mockNeo4jService.writeOne.mock.calls[0][0];
      expect(query.match(/MATCH /g)).toHaveLength(1);
      expect(query.match(/\bSET\b/g)).toHaveLength(1);
      expect(query.match(/RETURN /g)).toHaveLength(1);
      expect(query).toContain("MATCH (company:Company {id: $companyId})");
      // Whitespace-tolerant: the assignment spans lines now that each balance is re-read
      // inside the SET. Note this test asserted "atomically" while the query was NOT atomic —
      // statement shape alone cannot see a lost update; the WITH-free assertion above can.
      expect(query).toMatch(/company\.availableMonthlyCredits\s*=\s*\n?\s*CASE/);
      expect(query).toContain("company.availableExtraCredits");
      expect(query).toContain("RETURN company");
    });
  });

  describe("markSubscriptionStatus", () => {
    it("should update subscription status", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.markSubscriptionStatus({
        companyId: MOCK_COMPANY_ID,
        isActiveSubscription: true,
      });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("should deactivate subscription", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.markSubscriptionStatus({
        companyId: MOCK_COMPANY_ID,
        isActiveSubscription: false,
      });

      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });
  });

  describe("updateTokens", () => {
    it("should update all credit fields", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateTokens({
        companyId: MOCK_COMPANY_ID,
        monthlyCredits: 10000,
        availableMonthlyCredits: 10000,
        availableExtraCredits: 5000,
      });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("should update only specified credit fields", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateTokens({
        companyId: MOCK_COMPANY_ID,
        monthlyCredits: 15000,
      });

      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("writes aiEnabled when provided", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateTokens({ companyId: MOCK_COMPANY_ID, aiEnabled: false });

      const query = mockNeo4jService.writeOne.mock.calls[0][0];
      expect(query.query).toContain("company.aiEnabled = $aiEnabled");
      expect(query.queryParams.aiEnabled).toBe(false);
    });

    it("omits aiEnabled from the SET clause when not provided", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.updateTokens({ companyId: MOCK_COMPANY_ID, monthlyCredits: 100 });

      const query = mockNeo4jService.writeOne.mock.calls[0][0];
      expect(query.query).not.toContain("company.aiEnabled");
    });
  });

  describe("find", () => {
    it("should find companies with search term", async () => {
      const mockCompanies = [MOCK_COMPANY];
      mockNeo4jService.readMany.mockResolvedValue(mockCompanies);

      const result = await repository.find({
        term: "test",
        cursor: { skip: 0, limit: 10 } as any,
      });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual(mockCompanies);
    });

    it("should find companies without search term", async () => {
      const mockCompanies = [MOCK_COMPANY];
      mockNeo4jService.readMany.mockResolvedValue(mockCompanies);

      const result = await repository.find({
        term: "",
        cursor: { skip: 0, limit: 10 } as any,
      });

      expect(mockNeo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual(mockCompanies);
    });

    async function findQuery(): Promise<string> {
      mockNeo4jService.readMany.mockResolvedValue([]);
      await repository.find({ term: "", cursor: { skip: 0, limit: 10 } as any });
      return mockNeo4jService.readMany.mock.calls[0][0].query as string;
    }

    it("adds the current-subscription subquery after the cursor", async () => {
      const query = await findQuery();
      const ordered = [
        "{CURSOR}",
        "<-[:BELONGS_TO]-(:StripeCustomer)<-[:BELONGS_TO]-",
        "priceType = 'recurring'",
        "WHEN 'active' THEN 0 WHEN 'past_due' THEN 1 WHEN 'unpaid' THEN 2 WHEN 'trialing' THEN 3 ELSE 4",
      ];
      let previous = -1;
      for (const fragment of ordered) {
        const index = query.indexOf(fragment);
        expect(index, fragment).toBeGreaterThan(previous);
        previous = index;
      }
      expect(query).toContain("createdAt DESC");
      for (const column of ["subscriptionPlan", "subscriptionPlanName", "subscriptionStatus", "subscriptionNextAt"]) {
        expect(query).toContain(`AS ${column}`);
      }
      expect(query).not.toContain("`");
    });

    it("derives the plan from the price interval, else its nickname or product name", async () => {
      const query = await findQuery();
      expect(query).toContain(
        "currentPrice.recurringInterval = 'month' AND coalesce(currentPrice.recurringIntervalCount, 1) = 1 THEN 'monthly'",
      );
      expect(query).toContain(
        "currentPrice.recurringInterval = 'year' AND coalesce(currentPrice.recurringIntervalCount, 1) = 1 THEN 'yearly'",
      );
      expect(query).toContain("ELSE 'other'");
    });

    it("returns the price name for every plan: nickname, else product name", async () => {
      const query = await findQuery();
      const nameCase = query.slice(query.indexOf("AS subscriptionPlan,"), query.indexOf("AS subscriptionPlanName"));
      expect(nameCase).toContain("WHEN currentPrice IS NULL THEN null");
      expect(nameCase).toContain("ELSE coalesce(currentPrice.nickname, currentProductName)");
      expect(nameCase).not.toContain("recurringInterval");
    });

    // Shared Contracts > Status table: one case per row.
    it.each([
      {
        row: "trialing, not cancelling",
        state: "WHEN currentSub.status = 'trialing' THEN 'trial'",
        next: "WHEN currentSub.status = 'trialing' THEN currentSub.trialEnd",
      },
      {
        row: "trialing, cancelAtPeriodEnd",
        state: "WHEN currentSub.status = 'trialing' AND currentSub.cancelAtPeriodEnd = true THEN 'cancelled'",
        next: "WHEN currentSub.status = 'trialing' THEN currentSub.trialEnd",
      },
      {
        row: "active, not cancelling",
        state: "WHEN currentSub.status = 'active' THEN 'active'",
        next: "WHEN currentSub.status = 'active' THEN currentSub.currentPeriodEnd",
      },
      {
        row: "active, cancelAtPeriodEnd",
        state: "WHEN currentSub.status = 'active' AND currentSub.cancelAtPeriodEnd = true THEN 'cancelled'",
        next: "WHEN currentSub.status = 'active' THEN currentSub.currentPeriodEnd",
      },
      { row: "past_due", state: "WHEN currentSub.status IN ['past_due', 'unpaid'] THEN 'past_due'", next: "ELSE null" },
      { row: "unpaid", state: "WHEN currentSub.status IN ['past_due', 'unpaid'] THEN 'past_due'", next: "ELSE null" },
      { row: "incomplete", state: "WHEN currentSub.status = 'incomplete' THEN 'incomplete'", next: "ELSE null" },
      { row: "paused", state: "WHEN currentSub.status = 'paused' THEN 'paused'", next: "ELSE null" },
      {
        row: "canceled, canceledAt earlier or missing",
        state: "WHEN currentSub.status IN ['canceled', 'incomplete_expired'] THEN 'ended'",
        next: "WHEN currentSub.canceledAt IS NULL OR currentSub.canceledAt < currentSub.currentPeriodEnd THEN currentSub.currentPeriodEnd",
      },
      {
        row: "canceled, canceledAt later",
        state: "WHEN currentSub.status IN ['canceled', 'incomplete_expired'] THEN 'ended'",
        next: "ELSE currentSub.canceledAt END",
      },
      {
        row: "incomplete_expired",
        state: "WHEN currentSub.status IN ['canceled', 'incomplete_expired'] THEN 'ended'",
        next: "WHEN currentSub.canceledAt IS NULL OR currentSub.canceledAt < currentSub.currentPeriodEnd THEN currentSub.currentPeriodEnd",
      },
      { row: "some_new_status (raw)", state: "ELSE currentSub.status", next: "ELSE null" },
    ])("maps the Status table row: $row", async ({ state, next }) => {
      const query = await findQuery();
      const statusCase = query.slice(query.indexOf("AS subscriptionPlanName"), query.indexOf("AS subscriptionStatus"));
      const nextCase = query.slice(query.indexOf("AS subscriptionStatus"), query.indexOf("AS subscriptionNextAt"));
      expect(statusCase).toContain(state);
      expect(nextCase).toContain(next);
    });

    it("checks the cancelling trial and active rows before their plain rows", async () => {
      const query = await findQuery();
      expect(query.indexOf("currentSub.status = 'trialing' AND currentSub.cancelAtPeriodEnd = true")).toBeLessThan(
        query.indexOf("WHEN currentSub.status = 'trialing' THEN 'trial'"),
      );
      expect(query.indexOf("currentSub.status = 'active' AND currentSub.cancelAtPeriodEnd = true")).toBeLessThan(
        query.indexOf("WHEN currentSub.status = 'active' THEN 'active'"),
      );
    });
  });

  describe("delete", () => {
    it("should delete company by ID", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.delete({ id: MOCK_COMPANY_ID });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("delete removes the company's referrals", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.delete({ id: MOCK_COMPANY_ID });

      const query = mockNeo4jService.writeOne.mock.calls[0][0] as { query: string };
      const referralMatch = query.query.indexOf(
        "OPTIONAL MATCH (company)<-[:REFERRED_BY|REFERS_TO]-(referral:Referral)",
      );
      const referralDelete = query.query.indexOf("DETACH DELETE referral");
      const companyDelete = query.query.indexOf("DETACH DELETE company");
      expect(referralMatch).toBeGreaterThan(-1);
      expect(referralDelete).toBeGreaterThan(referralMatch);
      expect(companyDelete).toBeGreaterThan(referralDelete);
      expect(query.query).toContain("DETACH DELETE orphan_ms");
    });

    it("delete removes the company's referral invites and visits", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.delete({ id: MOCK_COMPANY_ID });

      const query = (mockNeo4jService.writeOne.mock.calls[0][0] as { query: string }).query;
      const activityMatch = query.indexOf("(company)<-[:SENT_BY|VISITED]-(referral_activity)");
      const activityDelete = query.indexOf("DETACH DELETE referral_activity");
      const companyDelete = query.indexOf("DETACH DELETE company");
      expect(activityMatch).toBeGreaterThan(-1);
      expect(query).toContain("referral_activity:ReferralInvite OR referral_activity:ReferralVisit");
      expect(activityDelete).toBeGreaterThan(activityMatch);
      expect(companyDelete).toBeGreaterThan(activityDelete);
    });
  });

  describe("markTrialEnd", () => {
    it("markTrialEnd never overwrites", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.markTrialEnd({ companyId: MOCK_COMPANY_ID, trialEndsAt: "2026-11-09T10:00:00.000Z" });

      expect(mockNeo4jService.initQuery).toHaveBeenCalledWith({ serialiser: CompanyDescriptor.model });
      const query = mockNeo4jService.writeOne.mock.calls[0][0] as { query: string; queryParams: any };
      expect(query.query).toContain("MATCH (company:Company {id: $companyId})");
      expect(query.query).toContain("company.trialEndsAt = coalesce(company.trialEndsAt, datetime($trialEndsAt))");
      expect(query.queryParams).toEqual(
        expect.objectContaining({ companyId: MOCK_COMPANY_ID, trialEndsAt: "2026-11-09T10:00:00.000Z" }),
      );
    });
  });

  describe("replaceTrialEnd", () => {
    it("replaceTrialEnd overwrites trialEndsAt through buildDefaultMatch", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.replaceTrialEnd({ companyId: MOCK_COMPANY_ID, trialEndsAt: "2026-11-21T10:00:00.000Z" });

      expect(mockNeo4jService.initQuery).toHaveBeenCalledWith({ serialiser: CompanyDescriptor.model });
      const query = mockNeo4jService.writeOne.mock.calls[0][0] as { query: string; queryParams: any };
      const flat = (s: string) => s.replace(/\s+/g, " ").trim();
      const defaultMatch = (repository as any).buildDefaultMatch({ searchField: "id" });
      expect(flat(query.query)).toContain(flat(defaultMatch));
      expect(query.query).toContain("SET company.trialEndsAt = datetime($trialEndsAt)");
      expect(query.query).not.toContain("IS NULL AND");
      expect(query.query).not.toContain("trialEndsAt IS NULL");
      expect(query.query).not.toContain("coalesce(company.trialEndsAt");
      expect(query.queryParams).toEqual(
        expect.objectContaining({ searchValue: MOCK_COMPANY_ID, trialEndsAt: "2026-11-21T10:00:00.000Z" }),
      );
    });
  });

  describe("findByStripeCustomerId", () => {
    it("should find company by Stripe customer ID", async () => {
      mockNeo4jService.readOne.mockResolvedValue(MOCK_COMPANY);

      const result = await repository.findByStripeCustomerId({
        stripeCustomerId: "stripe-cust-123",
      });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readOne).toHaveBeenCalled();
      expect(result).toEqual(MOCK_COMPANY);
    });

    it("should return null when no company found for Stripe customer", async () => {
      mockNeo4jService.readOne.mockResolvedValue(null);

      const result = await repository.findByStripeCustomerId({
        stripeCustomerId: "nonexistent-stripe-id",
      });

      expect(result).toBeNull();
    });
  });

  describe("countCompanyUsers", () => {
    it("should count users in company", async () => {
      mockNeo4jService.read.mockResolvedValue({ userCount: 10 });

      const result = await repository.countCompanyUsers({ companyId: MOCK_COMPANY_ID });

      expect(mockNeo4jService.read).toHaveBeenCalled();
      expect(result).toBe(10);
    });

    it("should return 0 when no users found", async () => {
      mockNeo4jService.read.mockResolvedValue({ userCount: 0 });

      const result = await repository.countCompanyUsers({ companyId: MOCK_COMPANY_ID });

      expect(result).toBe(0);
    });

    it("should return 0 when result is null", async () => {
      mockNeo4jService.read.mockResolvedValue(null);

      const result = await repository.countCompanyUsers({ companyId: MOCK_COMPANY_ID });

      expect(result).toBe(0);
    });
  });

  describe("scheduleCompanyDeletion", () => {
    it("should set deletion schedule with 30-day offset", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      const endDate = new Date("2025-01-15");
      await repository.scheduleCompanyDeletion({
        companyId: MOCK_COMPANY_ID,
        endDate,
        reason: "trial_expired",
      });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("should set subscriptionEndedAt, scheduledDeletionAt, and deactivationReason", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      });
      mockNeo4jService.writeOne.mockImplementation(async (query: any) => {
        capturedQuery = query;
      });

      const endDate = new Date("2025-01-15");
      await repository.scheduleCompanyDeletion({
        companyId: MOCK_COMPANY_ID,
        endDate,
        reason: "subscription_cancelled",
      });

      expect(capturedQuery.queryParams.companyId).toBe(MOCK_COMPANY_ID);
      expect(capturedQuery.queryParams.subscriptionEndedAt).toBe(endDate.toISOString());
      expect(capturedQuery.queryParams.deactivationReason).toBe("subscription_cancelled");
      expect(capturedQuery.query).toContain("company.subscriptionEndedAt");
      expect(capturedQuery.query).toContain("company.scheduledDeletionAt");
      expect(capturedQuery.query).toContain("company.deactivationReason");
    });

    it("should calculate scheduledDeletionAt as endDate + 30 days", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      });
      mockNeo4jService.writeOne.mockImplementation(async (query: any) => {
        capturedQuery = query;
      });

      const endDate = new Date("2025-01-15T00:00:00.000Z");
      await repository.scheduleCompanyDeletion({
        companyId: MOCK_COMPANY_ID,
        endDate,
        reason: "trial_expired",
      });

      const expectedDeletionDate = new Date("2025-02-14T00:00:00.000Z");
      expect(capturedQuery.queryParams.scheduledDeletionAt).toBe(expectedDeletionDate.toISOString());
    });
  });

  describe("scheduleCompanyDeletion with delayDays", () => {
    it("scheduleCompanyDeletion uses delayDays", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      } as any);
      mockNeo4jService.writeOne.mockImplementation(async (query: any) => {
        capturedQuery = query;
      });

      const endDate = new Date("2025-01-15T00:00:00.000Z");
      await repository.scheduleCompanyDeletion({
        companyId: MOCK_COMPANY_ID,
        endDate,
        reason: "subscription_cancelled",
        delayDays: 365,
      });

      expect(capturedQuery.queryParams.scheduledDeletionAt).toBe(new Date("2026-01-15T00:00:00.000Z").toISOString());
      expect(capturedQuery.query).toContain("datetime($scheduledDeletionAt)");
    });
  });

  describe("clearDeletionSchedule", () => {
    it("should clear all deletion fields to null", async () => {
      mockNeo4jService.writeOne.mockResolvedValue(undefined);

      await repository.clearDeletionSchedule({ companyId: MOCK_COMPANY_ID });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.writeOne).toHaveBeenCalled();
    });

    it("should set subscriptionEndedAt, scheduledDeletionAt, and deactivationReason to null", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      });
      mockNeo4jService.writeOne.mockImplementation(async (query: any) => {
        capturedQuery = query;
      });

      await repository.clearDeletionSchedule({ companyId: MOCK_COMPANY_ID });

      expect(capturedQuery.queryParams.companyId).toBe(MOCK_COMPANY_ID);
      expect(capturedQuery.query).toContain("company.subscriptionEndedAt = null");
      expect(capturedQuery.query).toContain("company.scheduledDeletionAt = null");
      expect(capturedQuery.query).toContain("company.deactivationReason = null");
    });
  });

  describe("findCompaniesForDeletion", () => {
    it("should return companies past scheduledDeletionAt with inactive subscription", async () => {
      const companiesForDeletion = [
        { ...MOCK_COMPANY, scheduledDeletionAt: new Date("2025-01-01"), isActiveSubscription: false },
      ];
      mockNeo4jService.readMany.mockResolvedValue(companiesForDeletion);

      const result = await repository.findCompaniesForDeletion();

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual(companiesForDeletion);
    });

    it("should return empty array when no companies match deletion criteria", async () => {
      mockNeo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findCompaniesForDeletion();

      expect(result).toEqual([]);
    });

    it("should query for companies with scheduledDeletionAt <= now and isActiveSubscription = false", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      });
      mockNeo4jService.readMany.mockImplementation(async (query: any) => {
        capturedQuery = query;
        return [];
      });

      await repository.findCompaniesForDeletion();

      expect(capturedQuery.query).toContain("scheduledDeletionAt IS NOT NULL");
      expect(capturedQuery.query).toContain("scheduledDeletionAt <= datetime()");
      expect(capturedQuery.query).toContain("isActiveSubscription = false");
    });
  });

  describe("findCompaniesForDeletionWarning", () => {
    it("should return companies N days before deletion", async () => {
      const companiesForWarning = [
        { ...MOCK_COMPANY, scheduledDeletionAt: new Date("2025-01-22"), isActiveSubscription: false },
      ];
      mockNeo4jService.readMany.mockResolvedValue(companiesForWarning);

      const result = await repository.findCompaniesForDeletionWarning({ daysBeforeDeletion: 7 });

      expect(mockNeo4jService.initQuery).toHaveBeenCalled();
      expect(mockNeo4jService.readMany).toHaveBeenCalled();
      expect(result).toEqual(companiesForWarning);
    });

    it("should use day boundaries (startOfDay, endOfDay) in query", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      });
      mockNeo4jService.readMany.mockImplementation(async (query: any) => {
        capturedQuery = query;
        return [];
      });

      await repository.findCompaniesForDeletionWarning({ daysBeforeDeletion: 7 });

      expect(capturedQuery.queryParams.startOfDay).toBeDefined();
      expect(capturedQuery.queryParams.endOfDay).toBeDefined();
      expect(capturedQuery.query).toContain("scheduledDeletionAt >= datetime($startOfDay)");
      expect(capturedQuery.query).toContain("scheduledDeletionAt <= datetime($endOfDay)");
    });

    it("should query for companies with inactive subscription", async () => {
      let capturedQuery: any;
      mockNeo4jService.initQuery.mockReturnValue({
        query: "",
        queryParams: {},
      });
      mockNeo4jService.readMany.mockImplementation(async (query: any) => {
        capturedQuery = query;
        return [];
      });

      await repository.findCompaniesForDeletionWarning({ daysBeforeDeletion: 1 });

      expect(capturedQuery.query).toContain("isActiveSubscription = false");
    });

    it("should return empty array when no companies match warning criteria", async () => {
      mockNeo4jService.readMany.mockResolvedValue([]);

      const result = await repository.findCompaniesForDeletionWarning({ daysBeforeDeletion: 7 });

      expect(result).toEqual([]);
    });
  });

  describe("credit warning writes", () => {
    let capturedQuery: any;

    beforeEach(() => {
      capturedQuery = undefined;
      mockNeo4jService.initQuery.mockImplementation(() => ({
        query: "",
        queryParams: { companyId: MOCK_COMPANY_ID, currentUserId: null },
      }));
      mockNeo4jService.writeOne.mockImplementation(async (query: any) => {
        capturedQuery = query;
        return null;
      });
      mockClsService.get.mockReturnValue(MOCK_COMPANY_ID);
    });

    it("markCreditWarningSent locks, re-checks, then writes", async () => {
      mockNeo4jService.writeOne.mockImplementation(async (query: any) => {
        capturedQuery = query;
        return MOCK_COMPANY;
      });

      const result = await repository.markCreditWarningSent({ thresholdPercent: 80, offer: "upgrade-or-pack" });

      expect(result).toEqual(MOCK_COMPANY);
      expect(mockNeo4jService.writeOne).toHaveBeenCalledTimes(1);
      expect(mockNeo4jService.readOne).not.toHaveBeenCalled();

      const cypher: string = capturedQuery.query;
      const lockAt = cypher.indexOf("SET company._creditWarningLock = true");
      const sentNullAt = cypher.indexOf("creditWarningSentAt IS NULL");
      const grantedAt = cypher.indexOf("creditsGrantedThisPeriod > 0");
      const lteAt = cypher.indexOf("<=", sentNullAt);
      const unlockAt = cypher.indexOf("REMOVE company._creditWarningLock");
      const whereAt = cypher.indexOf("WHERE warn");
      const writeAt = cypher.indexOf("creditWarningSentAt = datetime()");

      // The lock-taking write comes first, the condition is read after it, the
      // throwaway property is removed on every row, and only then are losers filtered.
      expect(cypher).not.toContain("apoc.lock");
      expect(lockAt).toBeGreaterThan(-1);
      expect(sentNullAt).toBeGreaterThan(lockAt);
      expect(grantedAt).toBeGreaterThan(lockAt);
      expect(lteAt).toBeGreaterThan(sentNullAt);
      expect(unlockAt).toBeGreaterThan(lteAt);
      expect(whereAt).toBeGreaterThan(unlockAt);
      expect(writeAt).toBeGreaterThan(whereAt);
      expect(cypher).toContain("creditWarningOffer = $offer");

      expect(capturedQuery.queryParams).toEqual(
        expect.objectContaining({ thresholdPercent: 80, offer: "upgrade-or-pack", searchValue: MOCK_COMPANY_ID }),
      );
      expect(mockNeo4jService.initQuery).toHaveBeenCalledWith(
        expect.objectContaining({ serialiser: CompanyDescriptor.model }),
      );
    });

    it("markCreditWarningSent returns null when the condition no longer holds", async () => {
      const result = await repository.markCreditWarningSent({ thresholdPercent: 80, offer: "pack" });

      expect(result).toBeNull();
    });

    it("pins every write to the CLS company by id", async () => {
      await repository.resetCreditWarningPeriod({ grantedCredits: 200 });
      expect(capturedQuery.query).toContain("MATCH (company:Company {id: $searchValue})");
      expect(capturedQuery.queryParams.searchValue).toBe(MOCK_COMPANY_ID);

      await repository.markCreditWarningDismissed();
      expect(capturedQuery.query).toContain("MATCH (company:Company {id: $searchValue})");
      expect(capturedQuery.queryParams.searchValue).toBe(MOCK_COMPANY_ID);
    });

    it("resetCreditWarningPeriod clears markers", async () => {
      await repository.resetCreditWarningPeriod({ grantedCredits: 200 });

      const cypher: string = capturedQuery.query;
      expect(cypher).toContain("creditsGrantedThisPeriod = $grantedCredits");
      expect(cypher).toContain("creditWarningSentAt = null");
      expect(cypher).toContain("creditWarningDismissedAt = null");
      expect(cypher).toContain("creditWarningOffer = null");
      expect(capturedQuery.queryParams.grantedCredits).toBe(200);
      expect(mockNeo4jService.writeOne).toHaveBeenCalledTimes(1);
    });

    it("markCreditWarningDismissed sets the dismissal time", async () => {
      await repository.markCreditWarningDismissed();

      expect(capturedQuery.query).toContain("creditWarningDismissedAt = datetime()");
      expect(mockNeo4jService.writeOne).toHaveBeenCalledTimes(1);
    });

    it("throws without a CLS company", async () => {
      mockClsService.get.mockReturnValue(undefined);

      await expect(repository.resetCreditWarningPeriod({ grantedCredits: 200 })).rejects.toThrow();
      await expect(repository.markCreditWarningSent({ thresholdPercent: 80, offer: "pack" })).rejects.toThrow();
      await expect(repository.markCreditWarningDismissed()).rejects.toThrow();

      expect(mockNeo4jService.writeOne).not.toHaveBeenCalled();
      expect(mockNeo4jService.readOne).not.toHaveBeenCalled();
      expect(mockNeo4jService.read).not.toHaveBeenCalled();
    });
  });
});

import { vi, describe, it, expect, beforeEach, MockedObject } from "vitest";
import { ClsService } from "nestjs-cls";
import { AssistantActionExpiryCron } from "../cron/assistant-action.expiry.cron";
import { AssistantService } from "../../assistant/services/assistant.service";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { ModuleRef } from "@nestjs/core";
import { CompanyRepository } from "../../company/repositories/company.repository";

describe("AssistantActionExpiryCron", () => {
  let cron: AssistantActionExpiryCron;
  let assistants: MockedObject<AssistantService>;
  let cls: { run: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  let logger: MockedObject<AppLoggingService>;
  let companyRepository: MockedObject<CompanyRepository>;
  let moduleRef: MockedObject<ModuleRef>;
  /** Every cls.set call, tagged with the cls.run it happened in. */
  let clsLog: Array<{ run: number; key: string; value: unknown }>;
  /** The cls.run each expireAndSettleAction call happened in. */
  let settleRuns: number[];

  const MOCK_OVERDUE_ACTIONS = [
    {
      assistantActionId: "action-1",
      companyId: "company-1",
      threadId: "asst-1:msg-1",
      ownerId: "user-1",
      userModuleIds: '["mod-1"]',
      contentScope: '{"contentId":"camp-1","contentType":"campaigns"}',
    },
    { assistantActionId: "action-2", companyId: "company-1", threadId: "asst-2:msg-2", ownerId: "user-2" },
    { assistantActionId: "action-3", companyId: "company-2", threadId: "asst-3:msg-3" },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    clsLog = [];
    settleRuns = [];
    let runCount = 0;
    let currentRun = 0;
    assistants = {
      findOverduePendingActions: vi.fn(),
      expireAndSettleAction: vi.fn(async () => {
        settleRuns.push(currentRun);
      }),
    } as unknown as MockedObject<AssistantService>;
    cls = {
      run: vi.fn(async (fn: () => Promise<unknown>) => {
        runCount += 1;
        const previous = currentRun;
        currentRun = runCount;
        try {
          return await fn();
        } finally {
          currentRun = previous;
        }
      }),
      set: vi.fn((key: string, value: unknown) => {
        clsLog.push({ run: currentRun, key, value });
      }),
    };
    logger = {
      log: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    } as unknown as MockedObject<AppLoggingService>;
    companyRepository = {
      fetchAll: vi.fn(async () => [{ id: "company-1" }, { id: "company-2" }]),
    } as unknown as MockedObject<CompanyRepository>;
    moduleRef = { get: vi.fn(() => companyRepository) } as unknown as MockedObject<ModuleRef>;
    // Each company's sweep returns only that company's actions.
    assistants.findOverduePendingActions.mockImplementation(async () => {
      const companyId = [...clsLog].reverse().find((entry) => entry.key === "companyId")?.value;
      return MOCK_OVERDUE_ACTIONS.filter((row) => row.companyId === companyId);
    });
    cron = new AssistantActionExpiryCron(assistants, cls as unknown as ClsService, logger, moduleRef);
  });

  describe("handleOverdueActions", () => {
    it("hands every overdue action to the assistant service, each in its own CLS context", async () => {
      await cron.handleOverdueActions();

      expect(assistants.expireAndSettleAction).toHaveBeenCalledTimes(3);
      MOCK_OVERDUE_ACTIONS.forEach((row, index) => {
        expect(assistants.expireAndSettleAction).toHaveBeenNthCalledWith(index + 1, row);
      });
      // One sweep per company, each with that company in CLS; reads and writes go through the service.
      expect(companyRepository.fetchAll).toHaveBeenCalledTimes(1);
      expect(moduleRef.get).toHaveBeenCalledWith(CompanyRepository, { strict: false });
      expect(assistants.findOverduePendingActions).toHaveBeenCalledTimes(2);

      // Each item ran in a distinct cls.run that set isAutomatedJob and its company.
      expect(new Set(settleRuns).size).toBe(3);
      settleRuns.forEach((run, index) => {
        expect(run).toBeGreaterThan(0);
        const sets = clsLog.filter((entry) => entry.run === run);
        expect(sets).toContainEqual({ run, key: "isAutomatedJob", value: true });
        expect(sets).toContainEqual({ run, key: "companyId", value: MOCK_OVERDUE_ACTIONS[index].companyId });
      });
    });

    it("leaves everything untouched when no pending action is overdue", async () => {
      assistants.findOverduePendingActions.mockReset();
      assistants.findOverduePendingActions.mockResolvedValue([]);

      await cron.handleOverdueActions();

      expect(assistants.expireAndSettleAction).not.toHaveBeenCalled();
    });

    it("continues with the remaining actions when one fails, logging the failed action", async () => {
      assistants.expireAndSettleAction.mockRejectedValueOnce(new Error("Neo4j connection lost"));

      await cron.handleOverdueActions();

      expect(assistants.expireAndSettleAction).toHaveBeenCalledTimes(3);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("action-1"), "AssistantActionExpiryCron");
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining("Neo4j connection lost"),
        "AssistantActionExpiryCron",
      );
    });

    it("returns at once when a previous run is still active", async () => {
      let release: () => void = () => undefined;
      companyRepository.fetchAll.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));

      const first = cron.handleOverdueActions();
      await cron.handleOverdueActions();

      expect(companyRepository.fetchAll).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalled();

      release();
      await first;
    });

    it("releases the guard after a run, so the next tick works", async () => {
      await cron.handleOverdueActions();
      await cron.handleOverdueActions();

      expect(companyRepository.fetchAll).toHaveBeenCalledTimes(2);
    });

    it("logs a company whose sweep fails and still sweeps the other companies", async () => {
      assistants.findOverduePendingActions.mockRejectedValueOnce(new Error("sweep failed"));

      await cron.handleOverdueActions();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("sweep failed"), "AssistantActionExpiryCron");
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("company-1"), "AssistantActionExpiryCron");
      // company-2 still swept and its action settled
      expect(assistants.expireAndSettleAction).toHaveBeenCalledWith(MOCK_OVERDUE_ACTIONS[2]);
    });

    it("logs a failing company listing and releases the guard", async () => {
      companyRepository.fetchAll.mockRejectedValueOnce(new Error("list failed"));

      await cron.handleOverdueActions();
      await cron.handleOverdueActions();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("list failed"), "AssistantActionExpiryCron");
      expect(companyRepository.fetchAll).toHaveBeenCalledTimes(2);
    });
  });
});

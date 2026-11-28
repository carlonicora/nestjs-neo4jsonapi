import { describe, expect, it, vi, beforeEach } from "vitest";
import type { ModuleRef } from "@nestjs/core";
import type { ClsService } from "nestjs-cls";
import type { AppLoggingService } from "../../../core/logging/services/logging.service";
import { CompanyRepository } from "../../company/repositories/company.repository";
import type { ChunkService } from "../services/chunk.service";
import { ChunkFinalisationRunSweepCronService } from "./chunk.finalisation-run.sweep.cron.service";

describe("ChunkFinalisationRunSweepCronService", () => {
  let store: Map<string, unknown>;
  let callsCls: Array<Record<string, unknown>>;
  let cls: { run: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  let chunkService: { sweepStaleFinalisationRuns: ReturnType<typeof vi.fn> };
  let companyRepository: { fetchAll: ReturnType<typeof vi.fn> };
  let moduleRef: { get: ReturnType<typeof vi.fn> };
  let logger: { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };
  let cron: ChunkFinalisationRunSweepCronService;

  beforeEach(() => {
    store = new Map();
    callsCls = [];
    cls = {
      run: vi.fn(async (callback: () => Promise<unknown>) => {
        const outer = store;
        store = new Map();
        try {
          return await callback();
        } finally {
          store = outer;
        }
      }),
      set: vi.fn((key: string, value: unknown) => store.set(key, value)),
    };
    chunkService = {
      sweepStaleFinalisationRuns: vi.fn(async () => {
        callsCls.push(Object.fromEntries(store));
        return { closed: 1 };
      }),
    };
    companyRepository = { fetchAll: vi.fn().mockResolvedValue([{ id: "c-1" }, { id: "c-2" }]) };
    moduleRef = { get: vi.fn().mockReturnValue(companyRepository) };
    logger = { warn: vi.fn(), error: vi.fn(), log: vi.fn() };
    cron = new ChunkFinalisationRunSweepCronService(
      chunkService as unknown as ChunkService,
      moduleRef as unknown as ModuleRef,
      cls as unknown as ClsService,
      logger as unknown as AppLoggingService,
    );
  });

  it("sweeps once per company, each in its own CLS with isAutomatedJob and that company", async () => {
    await cron.run();

    expect(moduleRef.get).toHaveBeenCalledWith(CompanyRepository, { strict: false });
    expect(chunkService.sweepStaleFinalisationRuns).toHaveBeenCalledTimes(2);
    expect(chunkService.sweepStaleFinalisationRuns).toHaveBeenCalledWith({ now: expect.any(Date) });
    expect(callsCls).toEqual([
      { isAutomatedJob: true, companyId: "c-1" },
      { isAutomatedJob: true, companyId: "c-2" },
    ]);
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining("2 companies, 2 runs closed"));
  });

  it("lists the companies as an automated job", async () => {
    companyRepository.fetchAll.mockImplementation(async () => {
      expect(store.get("isAutomatedJob")).toBe(true);
      return [];
    });

    await cron.run();

    expect(companyRepository.fetchAll).toHaveBeenCalledTimes(1);
  });

  it("does nothing and warns while a previous run is still active", async () => {
    let release: () => void = () => undefined;
    companyRepository.fetchAll.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve([]))));

    const first = cron.run();
    await cron.run();

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("previous run still active"));
    expect(companyRepository.fetchAll).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it("releases the guard after a run, so a second run works", async () => {
    await cron.run();
    await cron.run();

    expect(companyRepository.fetchAll).toHaveBeenCalledTimes(2);
  });

  it("logs one company's failure with its id and still sweeps the next", async () => {
    chunkService.sweepStaleFinalisationRuns.mockRejectedValueOnce(new Error("neo4j down"));

    await cron.run();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("company=c-1: neo4j down"));
    expect(chunkService.sweepStaleFinalisationRuns).toHaveBeenCalledTimes(2);
  });

  it("logs a failure of the company listing and releases the guard", async () => {
    companyRepository.fetchAll.mockRejectedValueOnce(new Error("listing failed"));

    await expect(cron.run()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("cron failed: listing failed"));

    await cron.run();
    expect(companyRepository.fetchAll).toHaveBeenCalledTimes(2);
  });
});

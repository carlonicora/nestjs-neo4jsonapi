import { describe, expect, it, vi } from "vitest";
import type { Job } from "bullmq";
import { TrialProcessor } from "../trial.processor";
import type { TrialJobData } from "../../interfaces/trial-job.interface";

describe("TrialProcessor", () => {
  const build = () => {
    const trialService = { startTrial: vi.fn(async () => undefined) };
    const cls = { run: vi.fn(async (fn: () => Promise<void>) => fn()), set: vi.fn() };
    const securityService = { runAsSystem: vi.fn(async (fn: () => Promise<unknown>) => fn()) };
    const processor = new TrialProcessor(
      { debug: vi.fn(), error: vi.fn(), log: vi.fn() } as any,
      trialService as any,
      cls as any,
      securityService as any,
    );
    return { processor, trialService, cls, securityService };
  };

  const job = { data: { companyId: "c-1", userId: "u-1" } } as unknown as Job<TrialJobData>;

  it("sets the job's company and user in CLS, then starts the trial as system", async () => {
    const { processor, trialService, cls, securityService } = build();
    securityService.runAsSystem.mockImplementation(async (fn: () => Promise<unknown>) => {
      expect(trialService.startTrial).not.toHaveBeenCalled();
      const result = await fn();
      expect(trialService.startTrial).toHaveBeenCalledWith({ companyId: "c-1", userId: "u-1" });
      return result;
    });

    await processor.process(job);

    expect(cls.set).toHaveBeenCalledWith("companyId", "c-1");
    expect(cls.set).toHaveBeenCalledWith("userId", "u-1");
    expect(cls.set).toHaveBeenCalledTimes(2);
    expect(securityService.runAsSystem).toHaveBeenCalledTimes(1);
    expect(trialService.startTrial).toHaveBeenCalledTimes(1);
  });

  it("lets a trial failure reach BullMQ", async () => {
    const { processor, trialService } = build();
    trialService.startTrial.mockRejectedValueOnce(new Error("stripe down"));

    await expect(processor.process(job)).rejects.toThrow("stripe down");
  });
});

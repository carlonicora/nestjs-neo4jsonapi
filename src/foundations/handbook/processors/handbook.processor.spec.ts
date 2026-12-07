import { ConfigService } from "@nestjs/config";
import { Job } from "bullmq";
import { ClsService } from "nestjs-cls";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MockedObject } from "vitest";
import { AiStatus } from "../../../common/enums/ai.status";
import { BaseConfigInterface } from "../../../config/interfaces/base.config.interface";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { ChunkService } from "../../chunk/services/chunk.service";
import { HandbookPageService } from "../services/handbook-page.service";
import { HandbookProcessor } from "./handbook.processor";

const MOCK_USER_ID = "user-660e8400-e29b-41d4-a716-446655440001";
const MOCK_PAGE_ID = "page-770e8400-e29b-41d4-a716-446655440002";
const DEFAULT_JOB_NAME = "process_handbookpage";

describe("HandbookProcessor", () => {
  let processor: HandbookProcessor;
  let cls: ClsService & { run: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  let handbookPageService: MockedObject<Pick<HandbookPageService, "updateAiStatus">>;
  let chunkService: MockedObject<Pick<ChunkService, "claimContentFinalisation" | "clearFinalisationClaim">>;

  const createMockJob = (name: string): Job =>
    ({
      id: "job-1",
      name,
      data: { userId: MOCK_USER_ID, id: MOCK_PAGE_ID },
      failedReason: undefined,
    }) as unknown as Job;

  beforeEach(() => {
    cls = {
      run: vi.fn(async (fn: () => Promise<void>) => fn()),
      set: vi.fn(),
    } as unknown as ClsService & { run: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
    handbookPageService = { updateAiStatus: vi.fn(async () => undefined) } as unknown as MockedObject<
      Pick<HandbookPageService, "updateAiStatus">
    >;
    chunkService = {
      claimContentFinalisation: vi.fn(async () => true),
      clearFinalisationClaim: vi.fn(async () => undefined),
    };
    const configService = { get: vi.fn(() => undefined) } as unknown as ConfigService<BaseConfigInterface>;

    processor = new HandbookProcessor(
      { debug: vi.fn(), error: vi.fn() } as unknown as AppLoggingService,
      handbookPageService as unknown as HandbookPageService,
      chunkService as unknown as ChunkService,
      cls,
      configService,
    );
  });

  it("throws for a job name it does not handle", async () => {
    await expect(processor.process(createMockJob("unknown_job"))).rejects.toThrow(
      "Job unknown_job not handled by HandbookProcessor",
    );
  });

  it("claims the finalisation latch through ChunkService, then marks the page Completed", async () => {
    await processor.process(createMockJob(DEFAULT_JOB_NAME));

    expect(cls.set).toHaveBeenCalledWith("isAutomatedJob", true);
    expect(chunkService.claimContentFinalisation).toHaveBeenCalledWith({ id: MOCK_PAGE_ID, nodeType: "HandbookPage" });
    expect(handbookPageService.updateAiStatus).toHaveBeenCalledWith({
      id: MOCK_PAGE_ID,
      aiStatus: AiStatus.Completed,
    });
  });

  it("does nothing when another job holds the claim", async () => {
    chunkService.claimContentFinalisation.mockResolvedValue(false);

    await processor.process(createMockJob(DEFAULT_JOB_NAME));

    expect(handbookPageService.updateAiStatus).not.toHaveBeenCalled();
    expect(chunkService.clearFinalisationClaim).not.toHaveBeenCalled();
  });

  it("releases the claim through ChunkService and rethrows when the status update fails", async () => {
    handbookPageService.updateAiStatus.mockRejectedValue(new Error("write failed"));

    await expect(processor.process(createMockJob(DEFAULT_JOB_NAME))).rejects.toThrow("write failed");

    expect(chunkService.clearFinalisationClaim).toHaveBeenCalledWith({ id: MOCK_PAGE_ID, nodeType: "HandbookPage" });
  });
});

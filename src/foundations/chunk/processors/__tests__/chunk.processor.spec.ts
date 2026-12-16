import { describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import { HttpException, HttpStatus, type Provider } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { CREDIT_VALIDATOR, type CreditValidatorInterface } from "../../../../common/tokens";
import { CHUNK_QUEUE_CONCURRENCY } from "../../../../config/base.config";
import { AppLoggingService } from "../../../../core/logging/services/logging.service";
import { SecurityService } from "../../../../core/security/services/security.service";
import { TracingService } from "../../../../core/tracing/services/tracing.service";
import { ChunkService } from "../../services/chunk.service";
import { ChunkProcessor, type ChunkJob } from "../chunk.processor";

describe("ChunkProcessor", () => {
  const build = async (creditValidator?: Mocked<Required<CreditValidatorInterface>>) => {
    const chunkService: Mocked<Pick<ChunkService, "generateGraph" | "deferChunkForCredits" | "failChunk">> = {
      generateGraph: vi.fn(async () => undefined),
      deferChunkForCredits: vi.fn(async () => undefined),
      failChunk: vi.fn(async () => undefined),
    };
    // ClsService.run is overloaded; the processor only calls the callback form.
    const cls: {
      run: Mock<(fn: () => Promise<void>) => Promise<void>>;
      set: Mock<(key: string, value: unknown) => void>;
    } = { run: vi.fn(async (fn: () => Promise<void>) => fn()), set: vi.fn() };
    const config: Mocked<Pick<ConfigService, "get">> = { get: vi.fn(() => undefined) };
    // SecurityService.runAsSystem is generic, which a Mock cannot carry; the processor passes a void callback.
    const securityService: { runAsSystem: Mock<(fn: () => Promise<unknown>) => Promise<unknown>> } = {
      runAsSystem: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    };
    const logger: Mocked<Pick<AppLoggingService, "debug" | "error">> = { debug: vi.fn(), error: vi.fn() };
    const providers: Provider[] = [
      ChunkProcessor,
      { provide: AppLoggingService, useValue: logger },
      { provide: TracingService, useValue: {} },
      { provide: ClsService, useValue: cls },
      { provide: ChunkService, useValue: chunkService },
      { provide: SecurityService, useValue: securityService },
      { provide: ConfigService, useValue: config },
    ];
    if (creditValidator) providers.push({ provide: CREDIT_VALIDATOR, useValue: creditValidator });
    const moduleRef = await Test.createTestingModule({ providers }).compile();
    const processor = moduleRef.get(ChunkProcessor);
    return { processor, chunkService, cls, securityService, logger };
  };

  const job = (data: Record<string, unknown>): ChunkJob => ({
    id: "job-1",
    failedReason: "",
    name: "process_chunk",
    data: {
      chunkId: "ch-1",
      contentId: "item-1",
      contentType: "ScopedItem",
      companyId: "c-1",
      userId: "u-1",
      ...data,
    },
  });

  it("finalises the content by default", async () => {
    const { processor, chunkService } = await build();

    await processor.process(job({}));

    expect(chunkService.generateGraph).toHaveBeenCalledWith({
      companyId: "c-1",
      userId: "u-1",
      chunkId: "ch-1",
      id: "item-1",
      type: "ScopedItem",
      finalise: true,
    });
  });

  it("runs the work as system, after the job's CLS values are set", async () => {
    const { processor, chunkService, cls, securityService } = await build();
    securityService.runAsSystem.mockImplementation(async (fn: () => Promise<unknown>) => {
      expect(chunkService.generateGraph).not.toHaveBeenCalled();
      const result = await fn();
      expect(chunkService.generateGraph).toHaveBeenCalledTimes(1);
      return result;
    });

    await processor.process(job({}));

    expect(securityService.runAsSystem).toHaveBeenCalledTimes(1);
    expect(cls.set).toHaveBeenCalledWith("companyId", "c-1");
    expect(cls.set).toHaveBeenCalledWith("userId", "u-1");
    expect(Math.max(...cls.set.mock.invocationCallOrder)).toBeLessThan(
      securityService.runAsSystem.mock.invocationCallOrder[0],
    );
  });

  it("puts the payload's language in CLS and forwards it to the content's finalisation", async () => {
    const { processor, chunkService, cls } = await build();

    await processor.process(job({ language: "fr" }));

    expect(cls.set).toHaveBeenCalledWith("language", "fr");
    expect(chunkService.generateGraph).toHaveBeenCalledWith(expect.objectContaining({ language: "fr" }));
  });

  it("leaves the CLS language alone when the payload carries none", async () => {
    const { processor, cls } = await build();

    await processor.process(job({}));

    expect(cls.set).not.toHaveBeenCalledWith("language", expect.anything());
  });

  it("forwards finalise: false from the job payload", async () => {
    const { processor, chunkService } = await build();

    await processor.process(job({ finalise: false }));

    expect(chunkService.generateGraph).toHaveBeenCalledWith(expect.objectContaining({ finalise: false }));
  });

  it("indexes platform content (no company) without running the company gates", async () => {
    // A platform administrator's reindex queues how-to chunks with no companyId.
    // The app's validator looks the company up by id, which throws without one.
    const creditValidator = {
      validateCredits: vi.fn(async () => {
        throw new Error("Neo4j Read Error: Expected parameter(s): companyId");
      }),
      isAiEnabled: vi.fn(async () => false),
    };
    const { processor, chunkService } = await build(creditValidator);

    await processor.process(job({ companyId: undefined }));

    expect(creditValidator.isAiEnabled).not.toHaveBeenCalled();
    expect(creditValidator.validateCredits).not.toHaveBeenCalled();
    expect(chunkService.generateGraph).toHaveBeenCalledWith(expect.objectContaining({ companyId: undefined }));
  });

  it("still gates company content on the company's plan", async () => {
    const creditValidator = { validateCredits: vi.fn(async () => undefined), isAiEnabled: vi.fn(async () => false) };
    const { processor, chunkService } = await build(creditValidator);

    await processor.process(job({}));

    expect(creditValidator.isAiEnabled).toHaveBeenCalledWith({ companyId: "c-1" });
    expect(chunkService.generateGraph).not.toHaveBeenCalled();
  });

  it("defers the chunk and its owner through the service when the company has no credits", async () => {
    const creditValidator = {
      validateCredits: vi.fn(async () => {
        throw new HttpException("no credits", HttpStatus.PAYMENT_REQUIRED);
      }),
      isAiEnabled: vi.fn(async () => true),
    };
    const { processor, chunkService } = await build(creditValidator);

    await processor.process(job({}));

    expect(chunkService.deferChunkForCredits).toHaveBeenCalledWith({
      chunkId: "ch-1",
      contentId: "item-1",
      contentType: "ScopedItem",
    });
    expect(chunkService.generateGraph).not.toHaveBeenCalled();
  });

  it("defers nothing when the company has credits", async () => {
    const creditValidator = { validateCredits: vi.fn(async () => undefined), isAiEnabled: vi.fn(async () => true) };
    const { processor, chunkService } = await build(creditValidator);

    await processor.process(job({}));

    expect(chunkService.deferChunkForCredits).not.toHaveBeenCalled();
    expect(chunkService.generateGraph).toHaveBeenCalledTimes(1);
  });

  it("marks the run an automated job in CLS", async () => {
    const { processor, cls } = await build();

    await processor.process(job({}));

    expect(cls.set).toHaveBeenCalledWith("isAutomatedJob", true);
  });

  it("fails the chunk through the service and returns when the work throws", async () => {
    const { processor, chunkService, logger } = await build();
    chunkService.generateGraph.mockRejectedValueOnce(new Error("graph creator down"));

    await expect(processor.process(job({}))).resolves.toBeUndefined();

    expect(chunkService.failChunk).toHaveBeenCalledExactlyOnceWith({ chunkId: "ch-1" });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("graph creator down"));
  });

  it("fails the chunk when the credit deferral throws", async () => {
    const creditValidator = {
      validateCredits: vi.fn(async () => {
        throw new HttpException("no credits", HttpStatus.PAYMENT_REQUIRED);
      }),
      isAiEnabled: vi.fn(async () => true),
    };
    const { processor, chunkService } = await build(creditValidator);
    chunkService.deferChunkForCredits.mockRejectedValueOnce(new Error("bindRequestContext: false"));

    await expect(processor.process(job({}))).resolves.toBeUndefined();

    expect(chunkService.failChunk).toHaveBeenCalledExactlyOnceWith({ chunkId: "ch-1" });
  });

  it("returns without rethrowing when failing the chunk throws too", async () => {
    const { processor, chunkService, logger } = await build();
    chunkService.generateGraph.mockRejectedValueOnce(new Error("graph creator down"));
    chunkService.failChunk.mockRejectedValueOnce(new Error("database down"));

    await expect(processor.process(job({}))).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("database down"));
  });

  it("does not fail the chunk when the work succeeds", async () => {
    const { processor, chunkService } = await build();

    await processor.process(job({}));

    expect(chunkService.failChunk).not.toHaveBeenCalled();
  });

  describe("failed event (a job that failed outside process(), e.g. stalled)", () => {
    it("fails the chunk in the job's own CLS context", async () => {
      const { processor, chunkService, cls } = await build();

      await processor.onError(job({}));

      expect(cls.run).toHaveBeenCalledTimes(1);
      expect(cls.set).toHaveBeenCalledWith("companyId", "c-1");
      expect(cls.set).toHaveBeenCalledWith("userId", "u-1");
      expect(cls.set).toHaveBeenCalledWith("isAutomatedJob", true);
      expect(chunkService.failChunk).toHaveBeenCalledExactlyOnceWith({ chunkId: "ch-1" });
    });

    it("never throws, even when failing the chunk does", async () => {
      const { processor, chunkService, logger } = await build();
      chunkService.failChunk.mockRejectedValueOnce(new Error("database down"));

      await expect(processor.onError(job({}))).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("database down"));
    });

    it("does nothing more than log for a job with no chunk", async () => {
      const { processor, chunkService } = await build();

      await expect(processor.onError(job({ chunkId: undefined }))).resolves.toBeUndefined();

      expect(chunkService.failChunk).not.toHaveBeenCalled();
    });
  });

  // The job bills a model call: a stalled job is failed, never run a second time.
  it("worker options", () => {
    expect(Reflect.getMetadata("bullmq:worker_metadata", ChunkProcessor)).toEqual({
      concurrency: CHUNK_QUEUE_CONCURRENCY,
      lockDuration: 60_000,
      maxStalledCount: 0,
    });
  });
});

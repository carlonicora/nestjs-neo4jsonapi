import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock, Mocked } from "vitest";
import { AiCallError, AiConfigurationError } from "../../errors/ai-call.error";
import { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";
import { AiAttemptOutcome, AiChainOptions, runAiChain } from "../ai-chain-runner";
import type { ModelService } from "../model.service";

const makeLink = (connectionId: string, overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate => ({
  source: "db",
  connectionId,
  connectionType: "image",
  provider: "openrouter",
  apiKey: "key",
  model: `model-${connectionId}`,
  url: "https://example.test",
  ...overrides,
});

const success = (value: string): AiAttemptOutcome<string> => ({ kind: "success", value });
const failure = (status: number, detail = `status ${status}`): AiAttemptOutcome<string> => ({
  kind: "failure",
  failureClass: status === 429 || status >= 500 ? "retryable" : status >= 401 && status <= 404 ? "broken" : "rejected",
  status,
  detail,
});

/** Settles a promise under fake timers, returning its value or error. */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const wrapped = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return wrapped;
}

describe("runAiChain", () => {
  let chain: ResolvedAiCandidate[];
  let modelService: Mocked<Pick<ModelService, "getCandidatesForType" | "notifyCandidateFailure">>;
  let logger: Logger;
  let warn: Mock<(message: string) => void>;
  let error: Mock<(message: string) => void>;
  let sleep: Mock<(ms: number) => Promise<void>>;

  const run = (attempt: AiChainOptions<string>["attempt"], overrides: Partial<AiChainOptions<string>> = {}) =>
    runAiChain<string>(
      modelService as unknown as ModelService,
      { type: "image", label: "Test call", timeoutMs: 1000, attempt, ...overrides },
      logger,
      sleep as unknown as (ms: number) => Promise<void>,
    );

  /** An attempt that answers from a per-connection script, one entry per call. */
  const scripted = (script: Record<string, AiAttemptOutcome<string>[]>) =>
    vi.fn(async (link: ResolvedAiCandidate, _ctx?: { isSameLinkRetry: boolean; signal: AbortSignal }) => {
      const outcomes = script[link.connectionId];
      const next = outcomes.shift();
      if (!next) throw new Error(`no scripted outcome left for ${link.connectionId}`);
      return next;
    });

  const calledLinks = (attempt: Mock) =>
    attempt.mock.calls.map((call) => (call[0] as ResolvedAiCandidate).connectionId);

  beforeEach(() => {
    vi.useFakeTimers();
    chain = [makeLink("c1")];
    modelService = {
      getCandidatesForType: vi.fn(() => chain),
      notifyCandidateFailure: vi.fn(),
    } as unknown as Mocked<Pick<ModelService, "getCandidatesForType" | "notifyCandidateFailure">>;
    warn = vi.fn();
    error = vi.fn();
    logger = { warn, error, log: vi.fn(), debug: vi.fn() } as unknown as Logger;
    sleep = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runner: 429 on link 1, 200 on link 2", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = scripted({ c1: [failure(429)], c2: [success("two")] });

    const { value } = await settle(run(attempt));

    expect(value).toMatchObject({ value: "two", attempts: 2 });
    expect(value?.link.connectionId).toBe("c2");
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(chain[0]);
  });

  it("runner: one link, 503, 503, 200", async () => {
    const attempt = scripted({ c1: [failure(503), failure(503), success("ok")] });

    const { value } = await settle(run(attempt));

    expect(value).toMatchObject({ value: "ok", attempts: 3 });
    expect(sleep).toHaveBeenCalledTimes(2);
    const [first, second] = sleep.mock.calls.map((call) => call[0] as number);
    expect(first).toBeGreaterThanOrEqual(1000);
    expect(first).toBeLessThanOrEqual(1500);
    expect(second).toBeGreaterThanOrEqual(2000);
    expect(second).toBeLessThanOrEqual(2500);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    expect(attempt.mock.calls.map((call) => call[1]!.isSameLinkRetry)).toEqual([false, true, true]);
  });

  it("runner: 401 on the only link", async () => {
    const attempt = scripted({ c1: [failure(401)] });

    const { error: thrown } = await settle(run(attempt));

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(AiCallError);
    expect((thrown as AiCallError).details).toMatchObject({
      type: "image",
      status: 401,
      attempts: 1,
      connectionId: "c1",
      provider: "openrouter",
      model: "model-c1",
    });
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(chain[0]);
  });

  it("runner: 400 on the only link", async () => {
    const attempt = scripted({ c1: [failure(400)] });

    const { error: thrown } = await settle(run(attempt));

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(AiCallError);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("runner: fatal on link 1 of 2", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const fatal = new Error("moderated");
    const attempt = scripted({ c1: [{ kind: "fatal", error: fatal }], c2: [success("two")] });

    const { error: thrown } = await settle(run(attempt));

    expect(thrown).toBe(fatal);
    expect(calledLinks(attempt)).toEqual(["c1"]);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("fatal error is rethrown as the same object", async () => {
    const fatal = { anything: true };
    const attempt = scripted({ c1: [{ kind: "fatal", error: fatal }] });

    const { error: thrown } = await settle(run(attempt));

    expect(thrown).toBe(fatal);
  });

  it("runner: timeout with coolOnTimeout false", async () => {
    let calls = 0;
    const attempt = vi.fn(
      () =>
        new Promise<AiAttemptOutcome<string>>((resolve) => {
          calls++;
          if (calls === 2) resolve(success("late but fine"));
        }),
    );

    const { value } = await settle(run(attempt, { timeoutMs: 100, coolOnTimeout: false }));

    expect(value).toMatchObject({ value: "late but fine", attempts: 2 });
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("runner: timeout with timeoutIsRetryable false on a single link", async () => {
    const attempt = vi.fn(() => new Promise<AiAttemptOutcome<string>>(() => undefined));

    const { error: thrown } = await settle(run(attempt, { timeoutMs: 100, timeoutIsRetryable: false }));

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(thrown).toBeInstanceOf(AiCallError);
    expect((thrown as AiCallError).details.status).toBeUndefined();
    expect((thrown as AiCallError).details.detail).toMatch(/^timed out/);
  });

  it("runner: chain of 4 links, maxAttempts 3, all fail", async () => {
    chain = [makeLink("c1"), makeLink("c2"), makeLink("c3"), makeLink("c4")];
    const attempt = vi.fn(async () => failure(503));

    const { error: thrown } = await settle(run(attempt));

    expect(calledLinks(attempt)).toEqual(["c1", "c2", "c3"]);
    expect((thrown as AiCallError).details).toMatchObject({ connectionId: "c3", attempts: 3, status: 503 });
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(3);
  });

  it("runner: 400 on link 1 of 2", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = scripted({ c1: [failure(400)], c2: [success("two")] });

    const { value } = await settle(run(attempt));

    expect(calledLinks(attempt)).toEqual(["c1", "c2"]);
    expect(value?.value).toBe("two");
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("runner: 503 on link 1, fatal on link 2", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const fatal = new Error("ffmpeg died");
    const attempt = scripted({ c1: [failure(503)], c2: [{ kind: "fatal", error: fatal }] });

    const { error: thrown } = await settle(run(attempt));

    expect(thrown).toBe(fatal);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(chain[0]);
  });

  it("runner: chain given with one unusable link", async () => {
    const explicit = [makeLink("unusable", { model: "" }), makeLink("good")];
    const attempt = scripted({ good: [success("ok")] });

    const { value } = await settle(
      run(attempt, { type: "audio", chain: explicit, usable: (link) => link.model.length > 0 }),
    );

    expect(value?.value).toBe("ok");
    expect(calledLinks(attempt)).toEqual(["good"]);
    expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
  });

  it("runner: timeoutIsRetryable false, coolOnTimeout true, 2 links", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = vi.fn((link: ResolvedAiCandidate) =>
      link.connectionId === "c1"
        ? new Promise<AiAttemptOutcome<string>>(() => undefined)
        : Promise.resolve(success("two")),
    );

    const { value } = await settle(run(attempt, { timeoutMs: 100, timeoutIsRetryable: false, coolOnTimeout: true }));

    expect(calledLinks(attempt)).toEqual(["c1", "c2"]);
    expect(value?.value).toBe("two");
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(chain[0]);
  });

  it("runner: 2 links, 503 on both then 200", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = scripted({ c1: [failure(503)], c2: [failure(503), success("ok")] });

    const { value } = await settle(run(attempt));

    expect(value).toMatchObject({ value: "ok", attempts: 3 });
    expect(calledLinks(attempt)).toEqual(["c1", "c2", "c2"]);
    // No wait before link 2; one same-link wait of 1 s (+ jitter) before its retry.
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0][0]).toBeGreaterThanOrEqual(1000);
    expect(sleep.mock.calls[0][0]).toBeLessThanOrEqual(1500);
  });

  it("runner: empty chain after usable", async () => {
    chain = [];
    const attempt = vi.fn();

    const { error: thrown } = await settle(run(attempt, { usable: () => false }));

    expect(thrown).toBeInstanceOf(AiConfigurationError);
    expect((thrown as AiConfigurationError).type).toBe("image");
    expect((thrown as Error).message).toBe("No usable image AI connection configured");
    expect(attempt).not.toHaveBeenCalled();
    expect(modelService.getCandidatesForType).toHaveBeenCalledWith("image", expect.any(Function));
  });

  it("runner: detail of 2 000 characters with a signed URL", async () => {
    const detail = `${"x".repeat(50)} https://s3.example/x.png?X-Amz-Signature=abc ${"y".repeat(1950)}`;
    const attempt = scripted({ c1: [failure(400, detail)] });

    const { error: thrown } = await settle(run(attempt));

    const warnLine = warn.mock.calls[0][0] as string;
    const errorLine = error.mock.calls[0][0] as string;
    const message = (thrown as AiCallError).message;
    for (const text of [warnLine, errorLine, message]) {
      const printed = text.slice(text.indexOf("x".repeat(50)));
      expect(printed.length).toBeLessThanOrEqual(500);
      expect(text).toContain("https://s3.example/x.png");
      expect(text).not.toContain("X-Amz-Signature");
    }
  });

  it("runner keeps the resolved link for the whole call", async () => {
    const attempt = scripted({ c1: [failure(503), failure(503), success("ok")] });

    await settle(run(attempt));

    expect(modelService.getCandidatesForType).toHaveBeenCalledTimes(1);
  });

  it("late success after timeout is a timeout", async () => {
    const attempt = vi.fn(
      () => new Promise<AiAttemptOutcome<string>>((resolve) => setTimeout(() => resolve(success("late")), 150)),
    );

    const { error: thrown } = await settle(run(attempt, { timeoutMs: 100, maxAttempts: 1 }));

    expect(thrown).toBeInstanceOf(AiCallError);
    expect((thrown as AiCallError).details.detail).toBe("timed out after 100 ms");
    expect(warn.mock.calls[0][0]).toContain("(retryable)");
  });

  it("passes an abort signal that fires at the timeout", async () => {
    let seen: AbortSignal | undefined;
    const attempt = vi.fn((_link: ResolvedAiCandidate, ctx: { signal: AbortSignal }) => {
      seen = ctx.signal;
      return new Promise<AiAttemptOutcome<string>>(() => undefined);
    });

    const promise = run(attempt, { timeoutMs: 100, maxAttempts: 1 }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(99);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen?.aborted).toBe(true);
    expect(await promise).toBeInstanceOf(AiCallError);
  });

  it("attempt that ignores the signal", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = vi.fn((link: ResolvedAiCandidate) =>
      link.connectionId === "c1"
        ? new Promise<AiAttemptOutcome<string>>(() => undefined)
        : Promise.resolve(success("two")),
    );

    const promise = run(attempt, { timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(99);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    await expect(promise).resolves.toMatchObject({ value: "two" });
  });

  it("thrown SDK timeout counts as a timeout", async () => {
    const sdkTimeout = () => Promise.reject({ name: "TimeoutError" });

    const retried = await settle(run(vi.fn(sdkTimeout), { timeoutMs: 100 }));
    expect((retried.error as AiCallError).details).toMatchObject({ attempts: 3, detail: "timed out after 100 ms" });
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);

    modelService.notifyCandidateFailure.mockClear();
    const notRetried = await settle(
      run(vi.fn(sdkTimeout), { timeoutMs: 100, timeoutIsRetryable: false, coolOnTimeout: false }),
    );
    expect((notRetried.error as AiCallError).details.attempts).toBe(1);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("a thrown error with an HTTP status is classified by it, even when its text says timeout", async () => {
    const gatewayTimeout = () => Promise.reject(Object.assign(new Error("504 Gateway Timeout"), { status: 504 }));

    const { error: thrown } = await settle(run(vi.fn(gatewayTimeout), { coolOnTimeout: false }));

    expect((thrown as AiCallError).details).toMatchObject({ status: 504, detail: "504 Gateway Timeout", attempts: 3 });
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
  });

  it("a thrown ETIMEDOUT network error is a retryable transient failure, not a timeout", async () => {
    const etimedout = () =>
      Promise.reject(Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:443"), { code: "ETIMEDOUT" }));

    const { error: thrown } = await settle(run(vi.fn(etimedout), { coolOnTimeout: false, timeoutIsRetryable: false }));

    expect((thrown as AiCallError).details).toMatchObject({ detail: "connect ETIMEDOUT 10.0.0.1:443", attempts: 3 });
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
  });

  it("refuses a maxAttempts below 1 before any attempt", async () => {
    const attempt = vi.fn(async () => success("never"));

    await expect(run(attempt, { maxAttempts: 0 })).rejects.toThrow("maxAttempts must be an integer of 1 or more");
    expect(attempt).not.toHaveBeenCalled();
  });

  it("a thrown error is classified with classifyError", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = vi.fn(async (link: ResolvedAiCandidate) => {
      if (link.connectionId === "c1") throw Object.assign(new Error("payment required"), { status: 402 });
      throw new Error("boom");
    });

    const { error: thrown } = await settle(run(attempt));

    expect(warn.mock.calls[0][0]).toContain("(broken)");
    expect(warn.mock.calls[1][0]).toContain("(rejected)");
    expect((thrown as AiCallError).details).toMatchObject({ connectionId: "c2", detail: "boom", attempts: 2 });
    expect((thrown as AiCallError).details.status).toBeUndefined();
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(chain[0]);
  });

  it("noCooldown failure", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = scripted({
      c1: [{ kind: "failure", failureClass: "retryable", detail: "no image", noCooldown: true }],
      c2: [success("two")],
    });

    const { value } = await settle(run(attempt));

    expect(value?.value).toBe("two");
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("full detail kept", async () => {
    const detail = "z".repeat(3000);
    const attempt = scripted({ c1: [failure(400, detail)] });

    const { error: thrown } = await settle(run(attempt));

    expect((thrown as AiCallError).details.detail.length).toBe(3000);
    const message = (thrown as AiCallError).message;
    expect(message.slice(message.indexOf("z")).length).toBeLessThanOrEqual(500);
  });

  it("hooks replace the runner's own lines", async () => {
    const onAttemptFailed = vi.fn();
    const onCallFailed = vi.fn();
    const attempt = scripted({ c1: [failure(400)] });

    await settle(run(attempt, { hooks: { onAttemptFailed, onCallFailed } }));

    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(onAttemptFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        link: chain[0],
        attempt: 1,
        maxAttempts: 3,
        failureClass: "rejected",
        status: 400,
        detail: "status 400",
      }),
    );
    expect(onCallFailed).toHaveBeenCalledWith(
      expect.objectContaining({ link: chain[0], attempts: 1, status: 400, detail: "status 400" }),
    );
  });

  it("logs one warn per failed attempt and one error per failed call", async () => {
    chain = [makeLink("c1"), makeLink("c2")];
    const attempt = vi.fn(async () => failure(400));

    await settle(run(attempt));

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain("Test call");
    expect(warn.mock.calls[0][0]).toContain("connection=c1");
    expect(warn.mock.calls[1][0]).toContain("connection=c2");
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain("Test call");
    expect(error.mock.calls[0][0]).toContain("connection=c2");
  });
});

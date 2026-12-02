import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import type { BaseConfigInterface } from "../../../../config/interfaces";
import type { TokenUsageService } from "../../../../foundations/tokenusage/services/tokenusage.service";
import { DecisionCallError } from "../../errors/decision-call.error";
import type { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";
import { DecisionLLMService } from "../decision.llm.service";
import type { ModelService } from "../model.service";

/**
 * Spec § "Cases the tests must cover", row "Decision: 3 000-character error body":
 * the full provider body reaches `DecisionCallError.details.detail`, while log
 * lines carry at most 500 characters of it with URL query strings removed.
 */
describe("DecisionLLMService long error body", () => {
  let warnSpy: Mock;
  let errorSpy: Mock;
  let service: DecisionLLMService;

  const link: ResolvedAiCandidate = {
    source: "db",
    connectionId: "c1",
    connectionType: "decision",
    provider: "openrouter",
    apiKey: "sk-test",
    model: "m1",
    url: "https://router.test/api/alpha",
  } as ResolvedAiCandidate;

  const longBody = `bad request https://s3.example/x.png?X-Amz-Signature=secret ${"x".repeat(3000)}`.slice(0, 3000);

  beforeEach(() => {
    vi.useFakeTimers();
    const modelService = {
      getCandidatesForType: vi.fn((_type: string, usable?: (c: ResolvedAiCandidate) => boolean) =>
        usable ? [link].filter(usable) : [link],
      ),
      notifyCandidateFailure: vi.fn(),
    } as unknown as Mocked<ModelService>;
    const tokenUsageService = { recordTokenUsage: vi.fn() } as unknown as Mocked<TokenUsageService>;
    const config = {
      get: vi.fn((key: string) => (key === "ai" ? { mock: false } : undefined)),
    } as unknown as Mocked<ConfigService<BaseConfigInterface>>;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(longBody),
      } as unknown as Response),
    );
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined) as unknown as Mock;
    errorSpy = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined) as unknown as Mock;
    service = new DecisionLLMService(modelService, config, tokenUsageService);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the full 3 000-character body on the error and caps the log lines", async () => {
    const result = service.decide({ input: "text", questions: { q: { type: "yesNo", instructions: "x" } } }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();
    const error = await result;

    expect(error).toBeInstanceOf(DecisionCallError);
    expect((error as DecisionCallError).details.detail).toBe(longBody);
    expect(longBody).toHaveLength(3000);
    // With a status the message carries the status, then the capped detail.
    const message = (error as DecisionCallError).message;
    const afterModel = message.slice(message.indexOf("m1 ") + 3);
    expect(afterModel.startsWith("400 bad request https://s3.example/x.png")).toBe(true);
    expect(afterModel.length).toBeLessThanOrEqual(504);
    expect(afterModel).not.toContain("X-Amz-Signature");

    const lines = [...warnSpy.mock.calls, ...errorSpy.mock.calls].map((call) => String(call[0]));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const detail = line.slice(line.indexOf("detail=") + "detail=".length);
      expect(detail.length).toBeLessThanOrEqual(500);
      expect(detail).toContain("https://s3.example/x.png");
      expect(detail).not.toContain("X-Amz-Signature");
    }
  });
  it("caps the detail in the message when the failure has no status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error(longBody)));

    const result = service.decide({ input: "text", questions: { q: { type: "yesNo", instructions: "x" } } }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();
    const error = (await result) as DecisionCallError;

    expect(error).toBeInstanceOf(DecisionCallError);
    expect(error.details.status).toBeUndefined();
    expect(error.details.detail).toBe(longBody);
    const detailInMessage = error.message.slice(error.message.indexOf("m1 ") + 3);
    expect(detailInMessage.length).toBeLessThanOrEqual(500);
    expect(detailInMessage).toContain("https://s3.example/x.png");
    expect(detailInMessage).not.toContain("X-Amz-Signature");
  });
});

import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import type { TokenUsageRecorderInterface } from "../../../../common/tokens";
import type { BaseConfigInterface } from "../../../../config/interfaces";
import type { TokenUsageService } from "../../../../foundations/tokenusage/services/tokenusage.service";
import { DecisionCallError, DecisionConfigurationError } from "../../errors/decision-call.error";
import type { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";
import type { DecisionRequest } from "../../interfaces/decision.interface";
import { DecisionLLMService } from "../decision.llm.service";
import type { ModelService } from "../model.service";

/** One link of the "decision" chain. Defaults to a usable OpenRouter admin link. */
const makeLink = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate =>
  ({
    source: "db",
    connectionId: "c1",
    connectionType: "decision",
    provider: "openrouter",
    apiKey: "sk-test",
    model: "m1",
    url: "https://router.test/api/alpha",
    ...overrides,
  }) as ResolvedAiCandidate;

const okResponse = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  }) as unknown as Response;

const rawOkResponse = (text: string) =>
  ({
    ok: true,
    status: 200,
    json: () => Promise.reject(new SyntaxError("bad json")),
    text: () => Promise.resolve(text),
  }) as unknown as Response;

const errorResponse = (status: number, text = `status ${status}`) =>
  ({
    ok: false,
    status,
    json: () => Promise.resolve({}),
    text: () => Promise.resolve(text),
  }) as unknown as Response;

/** A fetch that never answers until its AbortSignal fires. */
const hangingFetch = (_url: string, init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
  });

/** OpenRouter answer body for the single yesNo question "q". */
const yesNoBody = (
  usage: Record<string, unknown> = { input_tokens: 10 },
  extraAnswers: Record<string, unknown> = {},
) => ({
  answers: { q: { type: "noul", noul: 0.7, confidence: 0.9 }, ...extraAnswers },
  usage,
});

const yesNoRequest = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => ({
  input: "The tavern is on fire.",
  questions: { q: { type: "yesNo", instructions: "Is there danger?" } },
  ...overrides,
});

/** Runs a decide() call to completion under fake timers. */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const wrapped = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return wrapped;
}

describe("DecisionLLMService", () => {
  let modelService: Mocked<ModelService>;
  let tokenUsageService: Mocked<TokenUsageService>;
  let config: Mocked<ConfigService<BaseConfigInterface>>;
  let fetchMock: Mock;
  let chain: ResolvedAiCandidate[];
  let cooling: Set<string>;
  let aiMock: boolean;
  let logSpy: Mock;
  let debugSpy: Mock;
  let warnSpy: Mock;
  let errorSpy: Mock;
  let service: DecisionLLMService;

  const bodyOf = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body as string);

  beforeEach(() => {
    vi.useFakeTimers();
    chain = [makeLink()];
    cooling = new Set();
    aiMock = false;

    // Mirrors the resolver: `usable` first, then the cooling filter
    // (healthy when any, otherwise the whole filtered chain).
    modelService = {
      getCandidatesForType: vi.fn((_type: string, usable?: (c: ResolvedAiCandidate) => boolean) => {
        const filtered = usable ? chain.filter(usable) : chain;
        const healthy = filtered.filter((c) => !cooling.has(c.connectionId));
        return healthy.length > 0 ? healthy : filtered;
      }),
      notifyCandidateFailure: vi.fn(),
    } as unknown as Mocked<ModelService>;

    tokenUsageService = {
      recordTokenUsage: vi.fn().mockResolvedValue(undefined),
    } as unknown as Mocked<TokenUsageService>;
    config = {
      get: vi.fn((key: string) => (key === "ai" ? { mock: aiMock } : undefined)),
    } as unknown as Mocked<ConfigService<BaseConfigInterface>>;

    fetchMock = vi.fn().mockResolvedValue(okResponse(yesNoBody()));
    vi.stubGlobal("fetch", fetchMock);

    logSpy = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined) as unknown as Mock;
    debugSpy = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined) as unknown as Mock;
    warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined) as unknown as Mock;
    errorSpy = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined) as unknown as Mock;

    service = new DecisionLLMService(modelService, config, tokenUsageService);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("validation", () => {
    const q = (question: unknown) => ({ input: "text", questions: { k: question } }) as unknown as DecisionRequest;
    const manyQuestions = Object.fromEntries(
      Array.from({ length: 401 }, (_, i) => [`k${i}`, { type: "yesNo", instructions: "x" }]),
    );

    it.each([
      ["no questions", { input: "text", questions: {} }],
      ["more than 400 questions", { input: "text", questions: manyQuestions }],
      ["question key with a space", { input: "text", questions: { "a b": { type: "yesNo", instructions: "x" } } }],
      [
        "question key longer than 64",
        { input: "text", questions: { ["a".repeat(65)]: { type: "yesNo", instructions: "x" } } },
      ],
      ["pickOne option key with a space", q({ type: "pickOne", instructions: "x", options: { "a b": "A", c: "C" } })],
      ["pickOne with one option", q({ type: "pickOne", instructions: "x", options: { a: "A" } })],
      ["score with one level", q({ type: "score", instructions: "x", levels: ["low"] })],
      [
        "score with eleven levels",
        q({ type: "score", instructions: "x", levels: Array.from({ length: 11 }, (_, i) => `l${i}`) }),
      ],
      ["blank input", { input: "   ", questions: { k: { type: "yesNo", instructions: "x" } } }],
      [
        "blank input with an image",
        { input: "", image: "data:image/png;base64,AAA", questions: { k: { type: "yesNo", instructions: "x" } } },
      ],
      ["blank instructions", q({ type: "yesNo", instructions: " " })],
      ["blank option description", q({ type: "pickOne", instructions: "x", options: { a: "A", b: " " } })],
      ["blank level label", q({ type: "score", instructions: "x", levels: ["low", " "] })],
      ["blank trueMeans", q({ type: "yesNo", instructions: "x", trueMeans: "" })],
      ["blank falseMeans", q({ type: "yesNo", instructions: "x", falseMeans: "  " })],
      ["duplicate level labels", q({ type: "score", instructions: "x", levels: ["low", "low"] })],
      ["unknown question type", q({ type: "box", instructions: "x" })],
      ["image that is not an inline data URL", { ...yesNoRequest(), image: "https://example.test/a.png" }],
    ])("rejects %s before any call", async (_label, request) => {
      const { error } = await settle(service.decide(request as DecisionRequest));
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(DecisionConfigurationError);
      expect(error).not.toBeInstanceOf(DecisionCallError);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
    });

    it("still rejects an invalid request under MOCK_AI", async () => {
      aiMock = true;
      const { error } = await settle(service.decide({ input: "text", questions: {} }));
      expect(error).toBeInstanceOf(Error);
    });

    it("accepts an inline image data URL", async () => {
      const { value } = await settle(service.decide({ ...yesNoRequest(), image: "data:image/png;base64,AAA" }));
      expect(value?.answers.q).toEqual({ type: "yesNo", probability: 0.7 });
    });
  });

  describe("MOCK_AI", () => {
    beforeEach(() => {
      aiMock = true;
      chain = [];
    });

    it("returns fixed answers with nothing configured and records nothing", async () => {
      const { value, error } = await settle(
        service.decide({
          input: "text",
          questions: {
            yn: { type: "yesNo", instructions: "x" },
            pick: { type: "pickOne", instructions: "x", options: { b: "B", a: "A" } },
            sc: { type: "score", instructions: "x", levels: ["l0", "l1", "l2", "l3"] },
          },
          relationshipId: "r1",
          relationshipType: "Campaign",
        }),
      );
      expect(error).toBeUndefined();
      expect(value?.answers.yn).toEqual({ type: "yesNo", probability: 0.5 });
      expect(value?.answers.pick).toEqual({ type: "pickOne", choice: "b", probabilities: { b: 0.5, a: 0.5 } });
      expect(value?.answers.sc).toEqual({ type: "score", score: 1, level: 1, probabilities: [0, 1, 0, 0] });
      expect(value?.provider).toBe("mock");
      expect(value?.model).toBe("mock");
      expect(value?.connectionId).toBe("mock");
      expect(value?.usage).toEqual({ input: 0, cached: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
    });
  });

  describe("chain", () => {
    it("asks for the decision chain with a usable predicate", async () => {
      await settle(service.decide(yesNoRequest()));
      expect(modelService.getCandidatesForType).toHaveBeenCalledWith("decision", expect.any(Function));
      const usable = modelService.getCandidatesForType.mock.calls[0][1] as (c: ResolvedAiCandidate) => boolean;

      errorSpy.mockClear();
      expect(usable(makeLink())).toBe(true);
      expect(usable(makeLink({ provider: "openai" }))).toBe(true);
      expect(usable(makeLink({ model: "" }))).toBe(false);
      expect(usable(makeLink({ apiKey: "" }))).toBe(false);
      expect(usable(makeLink({ provider: "" }))).toBe(false);
      expect(errorSpy).not.toHaveBeenCalled();

      expect(usable(makeLink({ provider: "azure", connectionId: "az-1" }))).toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const line = String(errorSpy.mock.calls[0][0]);
      expect(line).toContain("az-1");
      expect(line).toContain("azure");
    });

    it("throws DecisionConfigurationError when no link is usable", async () => {
      chain = [
        makeLink({ model: "" }),
        makeLink({ connectionId: "env:decision", source: "env", provider: "", apiKey: "" }),
      ];
      const { error } = await settle(service.decide(yesNoRequest()));
      expect(error).toBeInstanceOf(DecisionConfigurationError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("uses the provider default url when the link has none", async () => {
      chain = [makeLink({ url: "" })];
      await settle(service.decide(yesNoRequest()));
      expect(fetchMock.mock.calls[0][0]).toBe("https://openrouter.ai/api/alpha/decisions");
    });

    it("strips a trailing slash before /decisions and sends the key", async () => {
      chain = [makeLink({ url: "https://router.test/api/alpha/" })];
      await settle(service.decide(yesNoRequest()));
      expect(fetchMock.mock.calls[0][0]).toBe("https://router.test/api/alpha/decisions");
      expect(fetchMock.mock.calls[0][1].method).toBe("POST");
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-test");
    });

    it("reaches a cooling admin link when the env placeholder is empty", async () => {
      const admin = makeLink({ connectionId: "admin-1", url: "https://admin.test/api/alpha" });
      chain = [
        admin,
        makeLink({ source: "env", connectionId: "env:decision", provider: "", apiKey: "", model: "", url: "" }),
      ];
      cooling.add("admin-1");
      const { value } = await settle(service.decide(yesNoRequest()));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe("https://admin.test/api/alpha/decisions");
      expect(value?.connectionId).toBe("admin-1");
    });
  });

  describe("failures", () => {
    type Setup = (mock: Mock) => void;
    const cases: Array<[string, "retryable" | "broken" | "rejected", Setup]> = [
      ["408", "retryable", (m) => m.mockResolvedValueOnce(errorResponse(408))],
      ["429", "retryable", (m) => m.mockResolvedValueOnce(errorResponse(429))],
      ["500", "retryable", (m) => m.mockResolvedValueOnce(errorResponse(500))],
      ["503", "retryable", (m) => m.mockResolvedValueOnce(errorResponse(503))],
      ["timeout", "retryable", (m) => m.mockImplementationOnce(hangingFetch)],
      ["network error", "retryable", (m) => m.mockRejectedValueOnce(new TypeError("fetch failed"))],
      ["unreadable 200", "retryable", (m) => m.mockResolvedValueOnce(rawOkResponse("<html>not json</html>"))],
      ["401", "broken", (m) => m.mockResolvedValueOnce(errorResponse(401))],
      ["402", "broken", (m) => m.mockResolvedValueOnce(errorResponse(402))],
      ["403", "broken", (m) => m.mockResolvedValueOnce(errorResponse(403))],
      ["404", "broken", (m) => m.mockResolvedValueOnce(errorResponse(404))],
      ["400", "rejected", (m) => m.mockResolvedValueOnce(errorResponse(400))],
      ["413", "rejected", (m) => m.mockResolvedValueOnce(errorResponse(413))],
      ["422", "rejected", (m) => m.mockResolvedValueOnce(errorResponse(422))],
    ];

    it.each(cases)("%s on link 1 (%s) moves to link 2", async (_label, kind, setup) => {
      const link1 = makeLink({ connectionId: "c1", url: "https://one.test" });
      const link2 = makeLink({ connectionId: "c2", url: "https://two.test" });
      chain = [link1, link2];
      setup(fetchMock);
      fetchMock.mockImplementationOnce(async () => {
        // Cooldowns are applied only once decide() settles.
        expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
        return okResponse(yesNoBody());
      });

      const { value, error } = await settle(service.decide(yesNoRequest()));
      expect(error).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][0]).toBe("https://one.test/decisions");
      expect(fetchMock.mock.calls[1][0]).toBe("https://two.test/decisions");
      expect(value?.connectionId).toBe("c2");

      if (kind === "rejected") {
        expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
      } else {
        expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
        expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(link1);
      }
    });

    it("times out an attempt after exactly 30 s", async () => {
      chain = [makeLink({ connectionId: "c1" }), makeLink({ connectionId: "c2" })];
      fetchMock.mockImplementationOnce(hangingFetch);
      const promise = service.decide(yesNoRequest());
      await vi.advanceTimersByTimeAsync(29_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await expect(promise).resolves.toMatchObject({ connectionId: "c2" });
    });

    it("chain of one retries a retryable failure with 1 s then 2 s delays", async () => {
      const times: number[] = [];
      fetchMock.mockImplementation(async () => {
        times.push(Date.now());
        return times.length < 3 ? errorResponse(503) : okResponse(yesNoBody());
      });
      const { value, error } = await settle(service.decide(yesNoRequest()));
      expect(error).toBeUndefined();
      expect(value?.connectionId).toBe("c1");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(times[1] - times[0]).toBeGreaterThanOrEqual(1000);
      expect(times[1] - times[0]).toBeLessThanOrEqual(1500);
      expect(times[2] - times[1]).toBeGreaterThanOrEqual(2000);
      expect(times[2] - times[1]).toBeLessThanOrEqual(2500);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    });

    it("chain of one does not retry a broken link", async () => {
      fetchMock.mockResolvedValue(errorResponse(401, "bad key"));
      const { error } = await settle(service.decide(yesNoRequest()));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(DecisionCallError);
      expect((error as DecisionCallError).details).toMatchObject({ attempts: 1, status: 401, connectionId: "c1" });
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    });

    it("chain of one does not retry a rejected request", async () => {
      fetchMock.mockResolvedValue(errorResponse(400, "bad request"));
      const { error } = await settle(service.decide(yesNoRequest()));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((error as DecisionCallError).details).toMatchObject({ attempts: 1, status: 400, detail: "bad request" });
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("an unreadable 2xx carries the response body as the error detail", async () => {
      fetchMock.mockResolvedValue(rawOkResponse("<html>not json</html>"));
      const { error } = await settle(service.decide(yesNoRequest()));
      expect((error as DecisionCallError).details).toMatchObject({ status: 200, detail: "<html>not json</html>" });

      fetchMock.mockResolvedValue(okResponse({ unexpected: true }));
      const second = await settle(service.decide(yesNoRequest()));
      expect((second.error as DecisionCallError).details.detail).toBe(JSON.stringify({ unexpected: true }));
    });

    it("chain of four stops after three attempts and reports link 3", async () => {
      chain = [1, 2, 3, 4].map((n) =>
        makeLink({
          connectionId: `c${n}`,
          model: `m${n}`,
          provider: n === 3 ? "openai" : "openrouter",
          url: `https://l${n}.test`,
        }),
      );
      fetchMock.mockResolvedValue(errorResponse(503));
      const { error } = await settle(service.decide(yesNoRequest()));
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
        "https://l1.test/decisions",
        "https://l2.test/decisions",
        "https://l3.test/decisions",
      ]);
      expect(error).toBeInstanceOf(DecisionCallError);
      expect((error as DecisionCallError).details).toMatchObject({
        provider: "openai",
        model: "m3",
        connectionId: "c3",
        status: 503,
        attempts: 3,
      });
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(3);
    });

    it("a timeout carries no status and the timeout detail", async () => {
      fetchMock.mockImplementation(hangingFetch);
      const { error } = await settle(service.decide(yesNoRequest()));
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect((error as DecisionCallError).details.status).toBeUndefined();
      expect((error as DecisionCallError).details.detail).toBeTruthy();
    });

    it("a call that ends in DecisionCallError records nothing and logs one error line", async () => {
      fetchMock.mockResolvedValue(errorResponse(400));
      const { error } = await settle(
        service.decide(yesNoRequest({ relationshipId: "r1", relationshipType: "Campaign" })),
      );
      expect(error).toBeInstanceOf(DecisionCallError);
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("whole-request refusal", () => {
    it("marks every key refused, does not cool down and records usage", async () => {
      fetchMock.mockResolvedValue(
        okResponse({ error: { code: "content_filter", message: "declined" }, usage: { input_tokens: 12 } }),
      );
      const { value, error } = await settle(
        service.decide({
          input: "text",
          questions: {
            a: { type: "yesNo", instructions: "x" },
            b: { type: "score", instructions: "x", levels: ["l", "h"] },
          },
          relationshipId: "r1",
          relationshipType: "Campaign",
        }),
      );
      expect(error).toBeUndefined();
      expect(value?.answers).toEqual({
        a: { type: "notAnswered", reason: "refused" },
        b: { type: "notAnswered", reason: "refused" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
      expect(tokenUsageService.recordTokenUsage).toHaveBeenCalledTimes(1);
      expect(tokenUsageService.recordTokenUsage.mock.calls[0][0].tokens).toEqual({ input: 12, output: 0, cached: 0 });
    });

    // OpenRouter reports a model refusing ONE question as a 502 for the whole request.
    const questionRefusal502 = () =>
      errorResponse(502, JSON.stringify({ error: { message: 'OpenAI refused to answer question "b"', code: 502 } }));
    const twoQuestions: DecisionRequest = {
      input: "text",
      questions: {
        a: { type: "yesNo", instructions: "x" },
        b: { type: "pickOne", instructions: "x", options: { r: "red", g: "green" } },
      },
      relationshipId: "r1",
      relationshipType: "Campaign",
    };

    it("an OpenRouter 502 question refusal marks every key refused, with no retry, cooldown or usage", async () => {
      fetchMock.mockResolvedValue(questionRefusal502());
      const { value, error } = await settle(service.decide(twoQuestions));
      expect(error).toBeUndefined();
      expect(value?.answers).toEqual({
        a: { type: "notAnswered", reason: "refused" },
        b: { type: "notAnswered", reason: "refused" },
      });
      expect(value?.connectionId).toBe("c1");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("an OpenRouter 502 question refusal on link 1 does not move on to link 2", async () => {
      chain = [makeLink(), makeLink({ connectionId: "c2" })];
      fetchMock.mockResolvedValue(questionRefusal502());
      const { value } = await settle(service.decide(twoQuestions));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(value?.connectionId).toBe("c1");
    });

    it("an OpenAI 502 with the same message stays a retryable failure", async () => {
      chain = [makeLink({ provider: "openai" })];
      fetchMock.mockResolvedValue(questionRefusal502());
      const { error } = await settle(service.decide(twoQuestions));
      expect(error).toBeInstanceOf(DecisionCallError);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    });
  });

  describe("usage", () => {
    const withRelationship = { relationshipId: "r1", relationshipType: "Campaign" };

    it("uses the provider cost as costOverride", async () => {
      fetchMock.mockResolvedValue(
        okResponse(yesNoBody({ input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, cost: 0.002 })),
      );
      const { value } = await settle(service.decide(yesNoRequest(withRelationship)));
      expect(value?.usage).toEqual({ input: 100, cached: 20, cost: 0.002 });
      expect(tokenUsageService.recordTokenUsage).toHaveBeenCalledWith({
        tokens: { input: 100, output: 0, cached: 20 },
        type: "decision",
        relationshipId: "r1",
        relationshipType: "Campaign",
        model: "m1",
        provider: "openrouter",
        applyMinimum: false,
        costOverride: 0.002,
      });
    });

    it("records a reported cost of 0 as costOverride 0", async () => {
      fetchMock.mockResolvedValue(okResponse(yesNoBody({ input_tokens: 50, cost: 0 })));
      await settle(service.decide(yesNoRequest(withRelationship)));
      expect(tokenUsageService.recordTokenUsage.mock.calls[0][0]).toMatchObject({
        costOverride: 0,
        applyMinimum: false,
      });
    });

    it("prices with the serving link's rates when no cost is reported", async () => {
      chain = [makeLink({ provider: "openai", model: "gpt-dec", inputCostPer1MTokens: 0.1 })];
      fetchMock.mockResolvedValue(
        okResponse({
          answers: [{ type: "predicate", name: "q", probability: 0.7 }],
          usage: { input_tokens: 40 },
        }),
      );
      await settle(service.decide(yesNoRequest({ ...withRelationship, tokenUsageType: "selector" })));
      const record = tokenUsageService.recordTokenUsage.mock.calls[0][0] as Record<string, unknown>;
      expect(record).toMatchObject({
        tokens: { input: 40, output: 0, cached: 0 },
        type: "selector",
        model: "gpt-dec",
        provider: "openai",
        applyMinimum: false,
        rates: { inputCostPer1MTokens: 0.1, cachedInputCostPer1MTokens: 0, outputCostPer1MTokens: 0 },
      });
      expect(record).not.toHaveProperty("costOverride");
    });

    it("records nothing without a relationship", async () => {
      await settle(service.decide(yesNoRequest()));
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
    });

    it("records nothing and warns once with only relationshipId", async () => {
      await settle(service.decide(yesNoRequest({ relationshipId: "r1" })));
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it("records nothing with zero tokens and no cost", async () => {
      fetchMock.mockResolvedValue(okResponse(yesNoBody({ input_tokens: 0 })));
      await settle(service.decide(yesNoRequest(withRelationship)));
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
    });

    it("still resolves when the recorder rejects", async () => {
      tokenUsageService.recordTokenUsage.mockRejectedValue(new Error("db down"));
      const { value, error } = await settle(service.decide(yesNoRequest(withRelationship)));
      expect(error).toBeUndefined();
      expect(value?.answers.q).toEqual({ type: "yesNo", probability: 0.7 });
    });

    it("writes through the application recorder when one is bound", async () => {
      const recorder = {
        recordTokenUsage: vi.fn().mockResolvedValue(undefined),
      } as Mocked<TokenUsageRecorderInterface>;
      service = new DecisionLLMService(modelService, config, tokenUsageService, recorder);
      await settle(service.decide(yesNoRequest(withRelationship)));
      expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
      expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
    });
  });

  describe("OpenRouter routing", () => {
    it("escalates allow_fallbacks on a retry of the same link", async () => {
      chain = [makeLink({ region: "openai", allowFallbacks: false })];
      fetchMock.mockResolvedValueOnce(errorResponse(503)).mockResolvedValueOnce(okResponse(yesNoBody()));
      await settle(service.decide(yesNoRequest()));
      expect(bodyOf(0).provider.allow_fallbacks).toBe(false);
      expect(bodyOf(1).provider.allow_fallbacks).toBe(true);
      expect(bodyOf(0).provider.order).toEqual(["openai"]);
    });

    it("a different link starts from its own setting", async () => {
      chain = [
        makeLink({ connectionId: "c1", region: "openai", allowFallbacks: true }),
        makeLink({ connectionId: "c2", region: "openai", allowFallbacks: false }),
      ];
      fetchMock.mockResolvedValueOnce(errorResponse(503)).mockResolvedValueOnce(okResponse(yesNoBody()));
      await settle(service.decide(yesNoRequest()));
      expect(bodyOf(0).provider.allow_fallbacks).toBe(true);
      expect(bodyOf(1).provider.allow_fallbacks).toBe(false);
    });

    it("sends no provider block without a region", async () => {
      await settle(service.decide(yesNoRequest()));
      expect(bodyOf(0)).not.toHaveProperty("provider");
      expect(bodyOf(0).model).toBe("m1");
    });
  });

  describe("answers and logging", () => {
    it("drops an unrequested answer key and logs it at debug", async () => {
      fetchMock.mockResolvedValue(
        okResponse(yesNoBody({ input_tokens: 5 }, { stray_key: { type: "noul", noul: 0.1 } })),
      );
      const { value } = await settle(service.decide(yesNoRequest()));
      expect(value?.answers).not.toHaveProperty("stray_key");
      expect(debugSpy.mock.calls.some((c) => String(c[0]).includes("stray_key"))).toBe(true);
    });

    it("logs one debug line per answer with its probability", async () => {
      await settle(service.decide(yesNoRequest()));
      expect(debugSpy.mock.calls.some((c) => String(c[0]).includes("q") && String(c[0]).includes("0.7"))).toBe(true);
    });

    it("prints the caller metadata in the info line", async () => {
      await settle(service.decide(yesNoRequest({ metadata: { agentName: "selector", nodeName: "shortlist" } })));
      const infoLines = logSpy.mock.calls.map((c) => String(c[0]));
      expect(infoLines.some((l) => l.includes("selector") && l.includes("shortlist"))).toBe(true);
    });

    it("prints the caller metadata in the error line", async () => {
      fetchMock.mockResolvedValue(errorResponse(400));
      await settle(service.decide(yesNoRequest({ metadata: { agentName: "selector", nodeName: "shortlist" } })));
      const line = String(errorSpy.mock.calls[0][0]);
      expect(line).toContain("selector");
      expect(line).toContain("shortlist");
      expect(line).toContain("400");
    });
  });
});

import { OutputParserException } from "@langchain/core/output_parsers";
import { Logger } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type Mocked } from "vitest";
import { z } from "zod";
import type { BaseConfigInterface } from "../../../../config/interfaces";
import type { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";
import { MOCK_SERVED_BY } from "../../interfaces/ai-served-by.interface";
import type { ModelService } from "../model.service";
import { ContentModerationError, VisionLLMService } from "../vision.llm.service";

const outputSchema = z.object({ caption: z.string(), score: z.number() });
const GOOD = { caption: "a cat", score: 7 };

const makeLink = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate => ({
  source: "db",
  connectionId: "conn-1",
  connectionType: "vision",
  provider: "openrouter",
  apiKey: "sk-1",
  model: "openai/gpt-4o",
  url: "https://openrouter.ai/api/v1",
  inputCostPer1MTokens: 2.5,
  outputCostPer1MTokens: 10,
  ...overrides,
});

/** An error carrying an HTTP status, the way provider SDKs throw them. */
const httpError = (status: number, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

/** A structured-output answer as LangChain returns it with `includeRaw: true`. */
const structured = (parsed: unknown, content = "", input = 11, output = 22) => ({
  parsed,
  raw: { content, usage_metadata: { input_tokens: input, output_tokens: output } },
});

/** An invoke that settles only when the runner's signal aborts (a hung provider). */
const hangUntilAbort = (_messages: unknown, opts: { signal: AbortSignal }) =>
  new Promise((_resolve, reject) => {
    opts.signal.addEventListener("abort", () => reject(new Error("This operation was aborted")));
  });

interface StubModel {
  withStructuredOutput: Mock;
  structuredInvoke: Mock;
  invoke: Mock;
}

const makeModel = (): StubModel => {
  const structuredInvoke = vi.fn();
  return {
    structuredInvoke,
    withStructuredOutput: vi.fn(() => ({ invoke: structuredInvoke })),
    invoke: vi.fn(),
  };
};

describe("VisionLLMService", () => {
  let chain: ResolvedAiCandidate[];
  let models: Record<string, StubModel>;
  let modelService: Mocked<
    Pick<ModelService, "getCandidatesForType" | "notifyCandidateFailure" | "buildChatModelForCandidate">
  >;
  let aiConfig: Record<string, unknown>;
  let service: VisionLLMService;

  const model = (connectionId: string) => (models[connectionId] ??= makeModel());

  const call = () => service.call({ image: "https://cdn.example.com/cat.png", systemPrompt: "Describe", outputSchema });

  /** Runs a call to completion while fake time advances; returns the outcome. */
  const settle = async <T>(promise: Promise<T>, ms = 1_000_000): Promise<{ value?: T; error?: unknown }> => {
    const outcome = promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return outcome;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);

    chain = [makeLink()];
    models = {};
    modelService = {
      getCandidatesForType: vi.fn((_type: string, usable?: (c: ResolvedAiCandidate) => boolean) =>
        usable ? chain.filter(usable) : chain,
      ),
      notifyCandidateFailure: vi.fn(),
      // The stub answers the two calls the service makes (structured and plain invoke).
      buildChatModelForCandidate: vi.fn(
        (link: ResolvedAiCandidate) =>
          model(link.connectionId) as unknown as ReturnType<ModelService["buildChatModelForCandidate"]>,
      ),
    };
    aiConfig = {
      mock: false,
      vision: { provider: "openai", model: "gpt-4o", apiKey: "sk-env", url: "" },
    };
    const config = { get: vi.fn(() => aiConfig) } as unknown as ConfigService<BaseConfigInterface>;
    service = new VisionLLMService(modelService as unknown as ModelService, config);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("returns the parsed answer with tokenUsage.servedBy naming the serving link and its rates", async () => {
    model("conn-1").structuredInvoke.mockResolvedValue(structured(GOOD));

    const { value } = await settle(call());

    expect(value).toEqual({
      ...GOOD,
      tokenUsage: {
        input: 11,
        output: 22,
        servedBy: {
          connectionId: "conn-1",
          provider: "openrouter",
          model: "openai/gpt-4o",
          inputCostPer1MTokens: 2.5,
          outputCostPer1MTokens: 10,
        },
      },
    });
    expect(modelService.buildChatModelForCandidate).toHaveBeenCalledWith(chain[0], {
      temperature: 0.1,
      purpose: "vision",
      timeoutMs: 120000,
    });
  });

  it("passes the image URL through unchanged and the runner's signal to invoke", async () => {
    model("conn-1").structuredInvoke.mockResolvedValue(structured(GOOD));

    await settle(call());

    const [messages, opts] = model("conn-1").structuredInvoke.mock.calls[0];
    const content = messages[0].content as Array<{ type: string; image_url?: { url: string } }>;
    expect(content.find((p) => p.type === "image_url")?.image_url?.url).toBe("https://cdn.example.com/cat.png");
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it("applies Gemini schema sanitising when an admin Gemini link serves and .env is OpenAI", async () => {
    chain = [makeLink({ provider: "vertex", model: "gemini-2.5-flash" })];
    model("conn-1").structuredInvoke.mockResolvedValue(structured(GOOD));

    await settle(call());

    const schemaArg = model("conn-1").withStructuredOutput.mock.calls[0][0];
    expect(schemaArg).not.toBe(outputSchema);
    expect(schemaArg).not.toHaveProperty("$schema");
    expect(schemaArg).toHaveProperty("properties");
  });

  it("skips links without provider or model", async () => {
    chain = [makeLink({ connectionId: "blank", provider: "" }), makeLink({ connectionId: "conn-2" })];
    model("conn-2").structuredInvoke.mockResolvedValue(structured(GOOD));

    const { value } = await settle(call());

    expect(value?.tokenUsage.servedBy?.connectionId).toBe("conn-2");
    expect(modelService.buildChatModelForCandidate).toHaveBeenCalledTimes(1);
  });

  it("429 on link 1 moves to link 2", async () => {
    chain = [makeLink(), makeLink({ connectionId: "conn-2" })];
    model("conn-1").structuredInvoke.mockRejectedValue(httpError(429, "Too many requests"));
    model("conn-2").structuredInvoke.mockResolvedValue(structured(GOOD));

    const { value } = await settle(call());

    expect(value?.tokenUsage.servedBy?.connectionId).toBe("conn-2");
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(chain[0]);
  });

  it("makes 5 attempts on one link with 1/2/4/8 s between them", async () => {
    const invoke = model("conn-1").structuredInvoke;
    invoke.mockRejectedValue(httpError(503, "Service unavailable"));

    const outcome = call().then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);

    for (const [delay, expected] of [
      [1000, 2],
      [2000, 3],
      [4000, 4],
      [8000, 5],
    ] as const) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(invoke).toHaveBeenCalledTimes(expected - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(expected);
    }

    const error = (await outcome) as Error;
    expect(error.message).toMatch(/^Vision LLM service error: /);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it("retries a timeout and does not cool the link down", async () => {
    const invoke = model("conn-1").structuredInvoke;
    invoke.mockImplementationOnce(hangUntilAbort).mockResolvedValue(structured(GOOD));

    const { value, error } = await settle(call());

    expect(error).toBeUndefined();
    expect(value).toMatchObject(GOOD);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("last attempt timed out: message is the prefix plus the timeout detail", async () => {
    model("conn-1").structuredInvoke.mockImplementation(hangUntilAbort);

    const { error } = await settle(call());

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/^Vision LLM service error: timed out/);
    expect(model("conn-1").structuredInvoke).toHaveBeenCalledTimes(5);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("all attempts failed: message starts with the Vision prefix and carries the AiCallError as cause", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(httpError(400, "Bad request: image too large"));

    const { error } = await settle(call());

    expect((error as Error).message).toBe("Vision LLM service error: Bad request: image too large");
    expect((error as Error).cause).toBeDefined();
    expect(model("conn-1").structuredInvoke).toHaveBeenCalledTimes(1);
  });

  it("no usable link: Vision prefix with the configuration message, no model built", async () => {
    chain = [makeLink({ model: "" })];

    const { error } = await settle(call());

    expect((error as Error).message).toBe("Vision LLM service error: No usable vision AI connection configured");
    expect(modelService.buildChatModelForCandidate).not.toHaveBeenCalled();
  });

  it("structured parse fails, fallback succeeds on the same link with real token usage", async () => {
    chain = [makeLink(), makeLink({ connectionId: "conn-2" })];
    model("conn-1").structuredInvoke.mockRejectedValue(new OutputParserException("Failed to parse"));
    model("conn-1").invoke.mockResolvedValue({
      content: "```json\n" + JSON.stringify(GOOD) + "\n```",
      usage_metadata: { input_tokens: 33, output_tokens: 44 },
    });

    const { value } = await settle(call());

    expect(value).toMatchObject({ ...GOOD, tokenUsage: { input: 33, output: 44 } });
    expect(value?.tokenUsage.servedBy?.connectionId).toBe("conn-1");
    expect(model("conn-1").invoke.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(modelService.buildChatModelForCandidate.mock.calls.every(([l]) => l.connectionId === "conn-1")).toBe(true);
  });

  it("a 'Cannot read properties of undefined' error other than 'message' triggers the fallback", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(
      new TypeError("Cannot read properties of undefined (reading 'tool_calls')"),
    );
    model("conn-1").invoke.mockResolvedValue({ content: JSON.stringify(GOOD), usage_metadata: {} });

    const { value } = await settle(call());

    expect(value).toMatchObject(GOOD);
    expect(model("conn-1").invoke).toHaveBeenCalledTimes(1);
  });

  it("a wrapped 'Cannot read properties of undefined' error also triggers the fallback", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(
      new Error("Failed to parse: Cannot read properties of undefined (reading 'tool_calls')"),
    );
    model("conn-1").invoke.mockResolvedValue({ content: JSON.stringify(GOOD), usage_metadata: {} });

    const { value } = await settle(call());

    expect(value).toMatchObject(GOOD);
    expect(model("conn-1").invoke).toHaveBeenCalledTimes(1);
  });

  it("'Cannot map the response' is not a parsing error", async () => {
    chain = [makeLink(), makeLink({ connectionId: "conn-2" })];
    model("conn-1").structuredInvoke.mockRejectedValue(new Error("Cannot map the response"));
    model("conn-2").structuredInvoke.mockResolvedValue(structured(GOOD));

    const { value } = await settle(call());

    expect(model("conn-1").invoke).not.toHaveBeenCalled();
    expect(value?.tokenUsage.servedBy?.connectionId).toBe("conn-2");
  });

  it("'message queue full' is not a ContentModerationError", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(new Error("message queue full"));

    const { error } = await settle(call());

    expect(error).not.toBeInstanceOf(ContentModerationError);
    expect((error as Error).message).toMatch(/^Vision LLM service error: message queue full/);
    expect(model("conn-1").invoke).not.toHaveBeenCalled();
  });

  it("'Cannot read properties of undefined (reading 'message')' is a ContentModerationError with no fallback", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(
      new TypeError("Cannot read properties of undefined (reading 'message')"),
    );

    const { error } = await settle(call());

    expect(error).toBeInstanceOf(ContentModerationError);
    expect(model("conn-1").invoke).not.toHaveBeenCalled();
  });

  it("moderation error on link 1 of 2: ContentModerationError, link 2 never called, no cooldown", async () => {
    chain = [makeLink(), makeLink({ connectionId: "conn-2" })];
    model("conn-1").structuredInvoke.mockRejectedValue(new Error("Response blocked by SAFETY filter"));

    const { error } = await settle(call());

    expect(error).toBeInstanceOf(ContentModerationError);
    expect(modelService.buildChatModelForCandidate).not.toHaveBeenCalledWith(chain[1], expect.anything());
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("a moderation error from the fallback call is a ContentModerationError", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(new OutputParserException("Failed to parse"));
    model("conn-1").invoke.mockRejectedValue(new Error("HARM_CATEGORY_DANGEROUS"));

    const { error } = await settle(call());

    expect(error).toBeInstanceOf(ContentModerationError);
  });

  it("fallback output fails Zod on every attempt: Vision error after 5 attempts, no link cooled", async () => {
    model("conn-1").structuredInvoke.mockRejectedValue(new OutputParserException("Failed to parse"));
    model("conn-1").invoke.mockResolvedValue({ content: JSON.stringify({ wrong: 1 }), usage_metadata: {} });

    const { error } = await settle(call());

    expect((error as Error).message).toMatch(/^Vision LLM service error: /);
    expect(model("conn-1").invoke).toHaveBeenCalledTimes(5);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("parsed is null and raw content fails Zod on every attempt: Vision error after 5 attempts, no link cooled", async () => {
    model("conn-1").structuredInvoke.mockResolvedValue(structured(null, JSON.stringify({ wrong: true })));

    const { error } = await settle(call());

    expect((error as Error).message).toMatch(/^Vision LLM service error: /);
    expect(model("conn-1").structuredInvoke).toHaveBeenCalledTimes(5);
    expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
  });

  it("parsed is null and raw content parses: success with its token usage and servedBy", async () => {
    model("conn-1").structuredInvoke.mockResolvedValue(structured(null, JSON.stringify(GOOD), 5, 6));

    const { value } = await settle(call());

    expect(value).toMatchObject({ ...GOOD, tokenUsage: { input: 5, output: 6 } });
    expect(value?.tokenUsage.servedBy?.connectionId).toBe("conn-1");
  });

  it("MOCK_AI with an empty chain: mock fields, zero usage with MOCK_SERVED_BY, no model built", async () => {
    aiConfig.mock = true;
    chain = [];

    const { value } = await settle(call());

    expect(value).toMatchObject({ tokenUsage: { input: 0, output: 0, servedBy: MOCK_SERVED_BY } });
    expect(outputSchema.safeParse(value).success).toBe(true);
    expect(modelService.buildChatModelForCandidate).not.toHaveBeenCalled();
    expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
  });
});

import { Logger } from "@nestjs/common";
import { encodingForModel } from "js-tiktoken";
import { afterEach, beforeEach, describe, expect, it, type Mocked, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import type { TokenUsageRecorderInterface } from "../../../../common/tokens";
import type { BaseConfigInterface } from "../../../../config/interfaces";
import type { ModelService } from "../model.service";
import { EmbedderService } from "../embedder.service";
import { EmbedderBucketStarvedError } from "../rate-limited-embedder";

/**
 * The REAL js-tiktoken, memoised per model name. Building an encoder parses
 * the whole BPE rank table (~200-400ms), and every test builds a fresh service
 * that builds its own — enough to time out under a full parallel run. Unknown
 * model names still throw from the real implementation, so the service's
 * raw-then-normalised lookup and its heuristic fallback are still exercised.
 */
vi.mock("js-tiktoken", async () => {
  const actual = await vi.importActual<typeof import("js-tiktoken")>("js-tiktoken");
  const cache = new Map<string, ReturnType<typeof actual.encodingForModel>>();
  const encodingForModel = ((model: Parameters<typeof actual.encodingForModel>[0], ...rest: unknown[]) => {
    if (rest.length > 0) return (actual.encodingForModel as (...args: unknown[]) => unknown)(model, ...rest);
    let encoder = cache.get(model);
    if (!encoder) {
      encoder = actual.encodingForModel(model);
      cache.set(model, encoder);
    }
    return encoder;
  }) as typeof actual.encodingForModel;
  return { ...actual, encodingForModel };
});

/**
 * EmbedderService writes ONE token-usage record per invocation, and only when
 * the caller opts in with an attribution. Billing must be PRECISE, so tokens
 * are counted with the embedder model's own tiktoken tokenizer; the
 * chars-per-token heuristic is the fallback for models tiktoken does not know.
 *
 * Every test builds a FRESH service: the tokenizer is memoised per instance
 * (the underlying js-tiktoken encoder is shared across tests, see the mock).
 */

/** A literal whose tiktoken count (10) differs from the heuristic (ceil(44/4) = 11). */
const FOX = "The quick brown fox jumps over the lazy dog.";
const FOX_TIKTOKEN_TOKENS = 10;

const ATTRIBUTION = { relationshipId: "entity-id", relationshipType: "Document" };

function makeEmbedder(failWith?: Error) {
  if (failWith)
    return {
      embedQuery: vi.fn(async () => {
        throw failWith;
      }),
      embedDocuments: vi.fn(async (_texts: string[]) => {
        throw failWith;
      }),
    };
  return {
    embedQuery: vi.fn(async () => [0.1, 0.2]),
    embedDocuments: vi.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2])),
  };
}

/**
 * Provider hard cap is 8192 tokens per input; the service slices below 8000.
 * The tests measure with the real tokenizer rather than trusting a literal.
 */
const MAX_EMBED_INPUT_TOKENS = 8000;
const encoder = encodingForModel("text-embedding-3-large");
const tokensOf = (text: string): number => encoder.encode(text).length;

/** ~20k tokens of real words — the shape of input that lost a document in production. */
const HUGE = Array.from({ length: 20_000 }, () => "token").join(" ");

/** Element-wise mean, L2-normalized — the assertion oracle for mean-pooling. */
function poolOf(vectors: number[][]): number[] {
  const dims = vectors[0].length;
  const mean = new Array<number>(dims).fill(0);
  for (const vector of vectors) for (let i = 0; i < dims; i++) mean[i] += vector[i];
  for (let i = 0; i < dims; i++) mean[i] /= vectors.length;
  const norm = Math.sqrt(mean.reduce((sum, value) => sum + value * value, 0));
  return mean.map((value) => value / norm);
}

/**
 * Returns a vector DERIVED from the input, so a returned vector identifies the
 * text it came from whatever order the service calls the provider in.
 */
const vectorFor = (text: string): number[] => [text.length, 1, -1];

function makeTextEmbedder() {
  return {
    embedQuery: vi.fn(async (text: string) => vectorFor(text)),
    embedDocuments: vi.fn(async (texts: string[]) => texts.map(vectorFor)),
  };
}

function makeService(params: {
  model?: string;
  inputCostPer1MTokens?: number;
  charsPerToken?: number;
  recorder?: { recordTokenUsage: ReturnType<typeof vi.fn> };
  tokenUsageService?: { recordTokenUsage: ReturnType<typeof vi.fn> };
  embedder?: ReturnType<typeof makeTextEmbedder>;
  /** Makes the underlying embedder reject, as RateLimitedEmbedder does when the provider errors. */
  embedderError?: Error;
}) {
  const embedder =
    params.embedder ?? (makeEmbedder(params.embedderError) as unknown as ReturnType<typeof makeTextEmbedder>);
  // No resolved chain: the service prices with the .env embedder block, as before chains existed.
  const modelService: Mocked<Pick<ModelService, "getEmbedder" | "getCandidatesForType">> = {
    getEmbedder: vi.fn(() => embedder) as unknown as Mocked<ModelService>["getEmbedder"],
    getCandidatesForType: vi.fn(() => []),
  };
  const aiConfig = {
    embedder: {
      provider: "azure",
      model: params.model ?? "text-embedding-3-large",
      inputCostPer1MTokens: params.inputCostPer1MTokens,
      rateLimit: params.charsPerToken === undefined ? undefined : { charsPerToken: params.charsPerToken },
    },
  };
  const configService = { get: vi.fn((key: string) => (key === "ai" ? aiConfig : undefined)) } as any;
  const service = new EmbedderService(
    modelService as unknown as ModelService,
    configService,
    params.tokenUsageService as any,
    params.recorder as any,
  );
  return { service, embedder };
}

describe("EmbedderService usage recording", () => {
  let recorder: { recordTokenUsage: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    recorder = { recordTokenUsage: vi.fn(async () => undefined) };
  });

  it("records nothing when the caller passes no attribution", async () => {
    const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder });

    await service.vectoriseText({ text: FOX });

    expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
  });

  it("records nothing when the attribution is incomplete", async () => {
    const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder });

    await service.vectoriseText({ text: FOX, attribution: { relationshipId: "entity-id" } as any });

    expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
  });

  it("records nothing when the embedder rate is 0 or unset", async () => {
    const zeroRate = makeService({ inputCostPer1MTokens: 0, recorder });
    await zeroRate.service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });
    expect(recorder.recordTokenUsage).not.toHaveBeenCalled();

    const noRate = makeService({ recorder });
    await noRate.service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });
    expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
  });

  it("records one floor-exempt record with the embedder-rate cost override", async () => {
    const rate = 0.13;
    const { service } = makeService({ inputCostPer1MTokens: rate, recorder });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
    expect(recorder.recordTokenUsage).toHaveBeenCalledWith({
      tokens: { input: FOX_TIKTOKEN_TOKENS, output: 0 },
      type: "embedding",
      relationshipId: "entity-id",
      relationshipType: "Document",
      applyMinimum: false,
      costOverride: (FOX_TIKTOKEN_TOKENS * rate) / 1_000_000,
      // Because the cost is overridden with the EMBEDDER rate, the recorder
      // cannot infer the tier from useVisionCosts/modelWeight — it would fall
      // back to the base LLM and attribute an embedding call to a model that
      // never ran. The embedder must name itself.
      model: "text-embedding-3-large",
      provider: "azure",
    });
  });

  it("honours an explicit tokenUsageType", async () => {
    const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder });

    await service.vectoriseText({
      text: FOX,
      attribution: { ...ATTRIBUTION, tokenUsageType: "graph_creator" },
    });

    expect(recorder.recordTokenUsage.mock.calls[0][0].type).toBe("graph_creator");
  });

  it("writes ONE record for a batch, summing the per-text token counts", async () => {
    // Also pins model-name normalisation: the provider-prefixed form still
    // resolves to the text-embedding-3-large tokenizer.
    const rate = 0.13;
    const { service } = makeService({
      model: "azure/openai/text-embedding-3-large@francecentral",
      inputCostPer1MTokens: rate,
      recorder,
    });
    const texts = ["alpha", "beta gamma", FOX];
    const expected = texts.reduce((sum, t) => sum + encodingForModel("text-embedding-3-large").encode(t).length, 0);

    await service.vectoriseTextBatch(texts, ATTRIBUTION);

    expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
    const call = recorder.recordTokenUsage.mock.calls[0][0];
    expect(call.tokens).toEqual({ input: expected, output: 0 });
    expect(call.costOverride).toBe((expected * rate) / 1_000_000);
  });

  it("counts tokens with the model tokenizer, not the chars-per-token heuristic", async () => {
    const { service } = makeService({
      model: "text-embedding-3-large",
      inputCostPer1MTokens: 0.13,
      charsPerToken: 4,
      recorder,
    });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    const exact = encodingForModel("text-embedding-3-large").encode(FOX).length;
    expect(exact).toBe(FOX_TIKTOKEN_TOKENS);
    expect(recorder.recordTokenUsage.mock.calls[0][0].tokens.input).toBe(exact);
    // The heuristic would have produced a different (wrong) figure.
    expect(exact).not.toBe(Math.ceil(FOX.length / 4));
  });

  it("falls back to the chars-per-token heuristic for a model tiktoken does not know", async () => {
    const { service } = makeService({
      model: "unknown-model",
      inputCostPer1MTokens: 0.13,
      charsPerToken: 4,
      recorder,
    });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    expect(recorder.recordTokenUsage.mock.calls[0][0].tokens.input).toBe(Math.ceil(FOX.length / 4));
  });

  it("falls back to the module-local TokenUsageService when no recorder is bound", async () => {
    const tokenUsageService = { recordTokenUsage: vi.fn(async () => undefined) };
    const { service } = makeService({ inputCostPer1MTokens: 0.13, tokenUsageService });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    expect(tokenUsageService.recordTokenUsage).toHaveBeenCalledTimes(1);
  });

  it("does not reject the vectorise call when the recorder throws", async () => {
    recorder.recordTokenUsage.mockRejectedValue(new Error("neo4j down"));
    const { service, embedder } = makeService({ inputCostPer1MTokens: 0.13, recorder });

    await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).resolves.toEqual([0.1, 0.2]);
    expect(embedder.embedQuery).toHaveBeenCalledTimes(1);
    expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
  });

  /**
   * A FAILED call bills ONLY when the rejection is evidence the provider did
   * work — a 5xx it reported. Everything else records nothing: the token counts
   * here are computed locally with tiktoken, so they exist even when nothing was
   * ever sent, and billing them would charge the customer for OUR outages. These
   * calls run inside BullMQ jobs with `attempts: 3`, so a single transient local
   * failure could otherwise bill the same batch four times.
   */
  describe("failed embedding calls", () => {
    /** A rejection carrying a provider-reported HTTP status, as the OpenAI/Azure client raises. */
    const providerError = (status: number, message = `provider ${status}`) =>
      Object.assign(new Error(message), { status });

    describe("provider-side faults (5xx) — the provider served part of the batch", () => {
      it("bills what a failed batch already burned and rethrows", async () => {
        // A large batch whose last provider sub-batch 500s: the provider charged
        // for every sub-batch it served, so recording nothing understates spend.
        const rate = 0.13;
        const { service } = makeService({
          inputCostPer1MTokens: rate,
          recorder,
          embedderError: providerError(500),
        });
        const texts = ["alpha", "beta gamma", FOX];
        const expected = texts.reduce((sum, t) => sum + encodingForModel("text-embedding-3-large").encode(t).length, 0);

        await expect(service.vectoriseTextBatch(texts, ATTRIBUTION)).rejects.toThrow("provider 500");

        expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
        const call = recorder.recordTokenUsage.mock.calls[0][0];
        expect(call.tokens).toEqual({ input: expected, output: 0 });
        expect(call.relationshipId).toBe("entity-id");
        expect(call.relationshipType).toBe("Document");
        expect(call.applyMinimum).toBe(false);
        expect(call.costOverride).toBe((expected * rate) / 1_000_000);
      });

      it("bills what a failed single-text call already burned and rethrows", async () => {
        const { service } = makeService({
          inputCostPer1MTokens: 0.13,
          recorder,
          embedderError: providerError(503),
        });

        await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).rejects.toThrow("provider 503");

        expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
        expect(recorder.recordTokenUsage.mock.calls[0][0].tokens).toEqual({ input: FOX_TIKTOKEN_TOKENS, output: 0 });
      });

      it("reads the status off error.response too", async () => {
        const nested = Object.assign(new Error("gateway"), { response: { status: 502 } });
        const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder, embedderError: nested });

        await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).rejects.toThrow("gateway");

        expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
      });

      it("records NOTHING when the failed operation burned zero tokens", async () => {
        const { service } = makeService({
          inputCostPer1MTokens: 0.13,
          recorder,
          embedderError: providerError(500),
        });

        // An empty STRING still travels to the provider (one zero-token input);
        // an empty ARRAY would short-circuit before any provider call.
        await expect(service.vectoriseTextBatch([""], ATTRIBUTION)).rejects.toThrow("provider 500");

        expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
      });

      it("records nothing on failure when the caller passed no attribution", async () => {
        const { service } = makeService({
          inputCostPer1MTokens: 0.13,
          recorder,
          embedderError: providerError(500),
        });

        await expect(service.vectoriseText({ text: FOX })).rejects.toThrow("provider 500");

        expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
      });

      it("rethrows the ORIGINAL provider error even when the recorder also throws", async () => {
        recorder.recordTokenUsage.mockRejectedValue(new Error("neo4j down"));
        const { service } = makeService({
          inputCostPer1MTokens: 0.13,
          recorder,
          embedderError: providerError(500),
        });

        await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).rejects.toThrow("provider 500");
      });
    });

    describe("pre-provider failures — nothing was served, so nothing is billed", () => {
      it("records NOTHING when our own token bucket starves the call", async () => {
        // `RateLimitedEmbedder` throws this BEFORE any HTTP request: our bucket
        // could not grant within maxWaitMs. Zero provider work — billing it
        // would charge the customer for our own rate limiter.
        const starved = new EmbedderBucketStarvedError(1234, 60_000);
        const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder, embedderError: starved });

        await expect(service.vectoriseTextBatch(["alpha", FOX], ATTRIBUTION)).rejects.toThrow(starved);

        expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
      });

      it("records NOTHING on a connection-style failure (no HTTP exchange happened)", async () => {
        const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" });
        const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder, embedderError: refused });

        await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).rejects.toThrow("ECONNREFUSED");

        expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
      });

      it("records NOTHING for a bare Error carrying no provider status", async () => {
        const { service } = makeService({
          inputCostPer1MTokens: 0.13,
          recorder,
          embedderError: new Error("something went wrong"),
        });

        await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).rejects.toThrow(
          "something went wrong",
        );

        expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
      });
    });

    describe("provider REFUSED the request (4xx) — it served none of this input", () => {
      it.each([
        [400, "malformed request"],
        [401, "auth failure"],
        [403, "forbidden"],
        [413, "payload too large"],
        [429, "rate limit, retries exhausted"],
      ])("records NOTHING on %i (%s)", async (status) => {
        const { service } = makeService({
          inputCostPer1MTokens: 0.13,
          recorder,
          embedderError: providerError(status),
        });

        await expect(service.vectoriseTextBatch(["alpha", FOX], ATTRIBUTION)).rejects.toThrow(`provider ${status}`);

        expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
      });
    });

    it("still returns vectors and bills normally when nothing fails", async () => {
      // Guards the guard: the gate above must not have made the SUCCESS path
      // conditional on an error that is never there.
      const { service } = makeService({ inputCostPer1MTokens: 0.13, recorder });

      await expect(service.vectoriseText({ text: FOX, attribution: ATTRIBUTION })).resolves.toEqual([0.1, 0.2]);

      expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * text-embedding-3-large refuses any single input above 8192 tokens
 * (`400 Invalid 'input[0]': maximum input length is 8192 tokens`) — a real run
 * lost a whole document that way. EmbedderService is the choke point every
 * embedding path goes through, so it slices oversized inputs itself, embeds
 * each slice through the same (rate-limited) embedder and mean-pools the
 * vectors: callers keep getting exactly ONE vector per input.
 */
describe("EmbedderService oversize guard", () => {
  /** Precedent: audio.llm.service.spec.ts:422 spies the Nest logger the same way. */
  const spyOnWarn = () => vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes a text within the token budget through untouched", async () => {
    const warn = spyOnWarn();
    const { service, embedder } = makeService({});

    const result = await service.vectoriseText({ text: FOX });

    expect(tokensOf(FOX)).toBeLessThanOrEqual(MAX_EMBED_INPUT_TOKENS);
    expect(embedder.embedQuery).toHaveBeenCalledTimes(1);
    expect(embedder.embedQuery).toHaveBeenCalledWith(FOX);
    // Identical vector: no slicing, no pooling, no re-normalisation.
    expect(result).toEqual([0.1, 0.2]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("slices an oversized text, embeds every slice and returns one mean-pooled vector", async () => {
    spyOnWarn();
    const { service, embedder } = makeService({ embedder: makeTextEmbedder() });

    const result = await service.vectoriseText({ text: HUGE });

    expect(tokensOf(HUGE)).toBeGreaterThan(16_000);
    const slices = embedder.embedQuery.mock.calls.map((call) => call[0] as string);
    expect(slices.length).toBeGreaterThanOrEqual(3);
    for (const slice of slices) expect(tokensOf(slice)).toBeLessThanOrEqual(MAX_EMBED_INPUT_TOKENS);
    // Nothing dropped: the slices concatenate back to the original text.
    expect(slices.join("")).toBe(HUGE);

    // ONE vector back, equal to the L2-normalized mean of the slice vectors.
    const expected = poolOf(slices.map(vectorFor));
    expect(result).toHaveLength(expected.length);
    expected.forEach((value, i) => expect(result[i]).toBeCloseTo(value, 10));
    expect(Math.sqrt((result as number[]).reduce((sum, value) => sum + value * value, 0))).toBeCloseTo(1, 10);
  });

  it("keeps positional order in the batch path when sizes are mixed", async () => {
    spyOnWarn();
    const small = "beta gamma";
    const { service, embedder } = makeService({ embedder: makeTextEmbedder() });

    const result = await service.vectoriseTextBatch([FOX, HUGE, small]);

    // The within-budget texts still travel in ONE provider batch, in order.
    expect(embedder.embedDocuments).toHaveBeenCalledTimes(1);
    expect(embedder.embedDocuments).toHaveBeenCalledWith([FOX, small]);
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual(vectorFor(FOX));
    expect(result[2]).toEqual(vectorFor(small));

    const slices = embedder.embedQuery.mock.calls.map((call) => call[0] as string);
    expect(slices.length).toBeGreaterThanOrEqual(3);
    expect(slices.join("")).toBe(HUGE);
    poolOf(slices.map(vectorFor)).forEach((value, i) => expect(result[1][i]).toBeCloseTo(value, 10));
  });

  it("logs one WARN per oversized text, naming the size and the attribution", async () => {
    const warn = spyOnWarn();
    const { service } = makeService({ embedder: makeTextEmbedder() });

    await service.vectoriseTextBatch([FOX, HUGE, HUGE], ATTRIBUTION);

    expect(warn).toHaveBeenCalledTimes(2);
    const message = String(warn.mock.calls[0][0]);
    expect(message).toContain(String(tokensOf(HUGE)));
    expect(message).toContain(String(HUGE.length));
    expect(message).toContain("Document");
    expect(message).toContain("entity-id");
  });

  it("bills the ORIGINAL text once — usage accounting ignores the slicing", async () => {
    spyOnWarn();
    const recorder: { recordTokenUsage: ReturnType<typeof vi.fn> } = { recordTokenUsage: vi.fn(async () => undefined) };
    const { service } = makeService({
      inputCostPer1MTokens: 0.13,
      recorder,
      embedder: makeTextEmbedder(),
    });

    await service.vectoriseText({ text: HUGE, attribution: ATTRIBUTION });

    expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
    expect(recorder.recordTokenUsage.mock.calls[0][0].tokens).toEqual({ input: tokensOf(HUGE), output: 0 });
  });
});

/**
 * Usage is priced and labelled with the connection that SERVED the call (spec
 * § "EmbedderService"), falling back to the `.env` rate when that link has none.
 * The model service double holds a chain that loses its head when a link is
 * reported as failed, as the resolver's cooldown does.
 */
describe("EmbedderService serving link", () => {
  const link = (over: Record<string, any>): any => ({
    source: "db",
    connectionType: "embedder",
    apiKey: "k",
    url: "https://example.com",
    ...over,
  });
  const LINK_A = link({
    connectionId: "A",
    provider: "openai",
    model: "text-embedding-3-large",
    inputCostPer1MTokens: 0.5,
  });
  const LINK_B = link({
    connectionId: "B",
    provider: "openrouter",
    model: "text-embedding-3-small",
    inputCostPer1MTokens: 0.7,
  });
  const ENV_LINK = link({
    source: "env",
    connectionId: "env:embedder",
    provider: "azure",
    model: "text-embedding-3-large",
  });

  function makeChainService(params: {
    links: any[];
    embedder: { embedQuery: ReturnType<typeof vi.fn>; embedDocuments: ReturnType<typeof vi.fn> };
    envRate?: number;
    mock?: boolean;
    charsPerToken?: number;
  }) {
    let chain = [...params.links];
    const modelService = {
      getEmbedder: vi.fn(() => params.embedder),
      getCandidatesForType: vi.fn(() => chain),
      notifyCandidateFailure: vi.fn((failed: any) => {
        chain = chain.filter((candidate) => candidate !== failed);
      }),
    };
    const aiConfig = {
      mock: params.mock ?? false,
      embedder: {
        provider: "azure",
        model: "text-embedding-3-large",
        inputCostPer1MTokens: params.envRate,
        rateLimit: params.charsPerToken === undefined ? undefined : { charsPerToken: params.charsPerToken },
      },
    };
    const configService = {
      get: vi.fn((key: string) => (key === "ai" ? aiConfig : undefined)),
    } as unknown as Mocked<ConfigService<BaseConfigInterface>>;
    const recorder = { recordTokenUsage: vi.fn(async (_params: Record<string, any>) => undefined) };
    const service = new EmbedderService(
      modelService as unknown as ModelService,
      configService,
      undefined,
      recorder as unknown as TokenUsageRecorderInterface,
    );
    return { service, modelService, recorder };
  }

  const transient = () => Object.assign(new Error("Service Unavailable"), { status: 503 });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prices and labels the record with an admin link's own rate", async () => {
    const { service, recorder } = makeChainService({
      links: [LINK_A, ENV_LINK],
      embedder: makeTextEmbedder(),
      envRate: 0.13,
    });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
    const record = recorder.recordTokenUsage.mock.calls[0]![0];
    expect(record.costOverride).toBeCloseTo((FOX_TIKTOKEN_TOKENS * 0.5) / 1_000_000, 15);
    expect(record.model).toBe("text-embedding-3-large");
    expect(record.provider).toBe("openai");
  });

  it("prices an admin link without a rate at the .env rate, labelled with the link", async () => {
    const noRate = link({ connectionId: "C", provider: "openrouter", model: "text-embedding-3-large" });
    const { service, recorder } = makeChainService({
      links: [noRate, ENV_LINK],
      embedder: makeTextEmbedder(),
      envRate: 0.13,
    });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    const record = recorder.recordTokenUsage.mock.calls[0]![0];
    expect(record.costOverride).toBeCloseTo((FOX_TIKTOKEN_TOKENS * 0.13) / 1_000_000, 15);
    expect(record.provider).toBe("openrouter");
  });

  it("bills a batch whose slice 2 failed over to link B once, as link B", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const embedder = makeTextEmbedder();
    let call = 0;
    embedder.embedQuery.mockImplementation(async (text: string) => {
      call++;
      if (call === 2) throw transient();
      return vectorFor(text);
    });
    const { service, recorder, modelService } = makeChainService({
      links: [LINK_A, LINK_B, ENV_LINK],
      embedder,
      envRate: 0.13,
    });

    await service.vectoriseText({ text: HUGE, attribution: ATTRIBUTION });

    expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(LINK_A);
    expect(recorder.recordTokenUsage).toHaveBeenCalledTimes(1);
    const record = recorder.recordTokenUsage.mock.calls[0]![0];
    expect(record.model).toBe("text-embedding-3-small");
    expect(record.provider).toBe("openrouter");
    const tokens = encodingForModel("text-embedding-3-small").encode(HUGE).length;
    expect(record.tokens).toEqual({ input: tokens, output: 0 });
    expect(record.costOverride).toBeCloseTo((tokens * 0.7) / 1_000_000, 15);
  });

  it("estimates by characters when the serving model is unknown to the tokenizer", async () => {
    const unknown = link({ connectionId: "U", provider: "custom", model: "mystery-embedder", inputCostPer1MTokens: 1 });
    const { service, recorder } = makeChainService({
      links: [unknown, ENV_LINK],
      embedder: makeTextEmbedder(),
      charsPerToken: 4,
    });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });

    const record = recorder.recordTokenUsage.mock.calls[0]![0];
    expect(record.tokens).toEqual({ input: Math.ceil(FOX.length / 4), output: 0 });
    expect(record.model).toBe("mystery-embedder");
  });

  it("MOCK_AI: no usage record", async () => {
    const { service, recorder } = makeChainService({
      links: [LINK_A, ENV_LINK],
      embedder: makeTextEmbedder(),
      envRate: 0.13,
      mock: true,
    });

    await service.vectoriseText({ text: FOX, attribution: ATTRIBUTION });
    await service.vectoriseTextBatch([FOX, "beta"], ATTRIBUTION);

    expect(recorder.recordTokenUsage).not.toHaveBeenCalled();
  });

  describe("failover keeps today's rule", () => {
    it("retries once on the next link after a transient failure", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const embedder = makeTextEmbedder();
      embedder.embedQuery.mockRejectedValueOnce(transient());
      const { service, modelService } = makeChainService({ links: [LINK_A, LINK_B, ENV_LINK], embedder });

      const result = await service.vectoriseText({ text: FOX });

      expect(result).toEqual(vectorFor(FOX));
      expect(embedder.embedQuery).toHaveBeenCalledTimes(2);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(LINK_A);
    });

    it("retries only once: a second transient failure propagates", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const embedder = makeTextEmbedder();
      embedder.embedQuery.mockRejectedValueOnce(transient()).mockRejectedValueOnce(transient());
      const { service } = makeChainService({ links: [LINK_A, LINK_B, ENV_LINK], embedder });

      await expect(service.vectoriseText({ text: FOX })).rejects.toThrow("Service Unavailable");
      expect(embedder.embedQuery).toHaveBeenCalledTimes(2);
    });

    it("does not retry with a chain of one link", async () => {
      const embedder = makeTextEmbedder();
      embedder.embedQuery.mockRejectedValueOnce(transient());
      const { service, modelService } = makeChainService({ links: [ENV_LINK], embedder });

      await expect(service.vectoriseText({ text: FOX })).rejects.toThrow("Service Unavailable");
      expect(embedder.embedQuery).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("does not retry a failure that is not transient", async () => {
      const embedder = makeTextEmbedder();
      embedder.embedQuery.mockRejectedValueOnce(Object.assign(new Error("Bad Request"), { status: 400 }));
      const { service, modelService } = makeChainService({ links: [LINK_A, LINK_B, ENV_LINK], embedder });

      await expect(service.vectoriseText({ text: FOX })).rejects.toThrow("Bad Request");
      expect(embedder.embedQuery).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });
  });
});

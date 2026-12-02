import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test, type TestingModule } from "@nestjs/testing";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";
import { MOCK_SERVED_BY } from "../../interfaces/ai-served-by.interface";
import { ImageLLMService } from "../image.llm.service";
import { ModelService } from "../model.service";
import { ContentModerationError } from "../vision.llm.service";

describe("ImageLLMService", () => {
  let service: ImageLLMService;
  let modelService: { getCandidatesForType: Mock; notifyCandidateFailure: Mock };
  let fetchMock: Mock;
  let aiConfig: { mock: boolean };
  let chain: ResolvedAiCandidate[];

  /** Sets the "image" chain the stubbed ModelService resolves. */
  const setChain = (links: ResolvedAiCandidate[]) => {
    chain = links;
  };

  /**
   * One link of the "image" connection chain. Defaults to the env link; a test
   * that needs a DB-configured connection overrides `source`/`connectionId`.
   */
  const makeCandidate = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate => ({
    source: "env",
    connectionId: "env:image",
    connectionType: "image",
    provider: "openrouter",
    apiKey: "sk-image-test",
    model: "google/gemini-3.1-flash-lite-image",
    url: "https://openrouter.ai/api/v1",
    inputCostPer1MTokens: 0.25,
    outputCostPer1MTokens: 30,
    ...overrides,
  });

  /** A 200 carrying an arbitrary JSON body. */
  const okResponse = (body: unknown) =>
    ({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    }) as unknown as Response;

  /** A non-2xx response; the service reads `.text()` for the error message. */
  const errorResponse = (status: number, bodyText: string) =>
    ({
      ok: false,
      status,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(bodyText),
    }) as unknown as Response;

  /** The image half of a provider payload, without any `usage` block. */
  const imageChoices = (url = "data:image/png;base64,AAA") => ({
    choices: [{ message: { images: [{ image_url: { url } }] } }],
  });

  /** The canonical happy-path provider payload. */
  const imageResponse = (url = "data:image/png;base64,AAA") => ({
    ...imageChoices(url),
    usage: { prompt_tokens: 12, completion_tokens: 1290 },
  });

  beforeEach(async () => {
    vi.clearAllMocks();

    // The real ModelService applies the runner's `usable` filter, so the stub
    // does too: a test sets the chain with `setChain`.
    chain = [makeCandidate()];
    modelService = {
      getCandidatesForType: vi.fn((_type: string, usable?: (candidate: ResolvedAiCandidate) => boolean) =>
        chain.filter((candidate) => !usable || usable(candidate)),
      ),
      notifyCandidateFailure: vi.fn(),
    };
    aiConfig = { mock: false };
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    // The runner logs failed attempts (warn) and failed calls (error); keep the suite quiet.
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        ImageLLMService,
        { provide: ModelService, useValue: modelService },
        { provide: ConfigService, useValue: { get: vi.fn((key: string) => (key === "ai" ? aiConfig : undefined)) } },
      ],
    }).compile();

    service = moduleRef.get(ImageLLMService);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("connection resolution", () => {
    it('resolves the chain for the "image" connection type — never the chat tiers', async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      expect(modelService.getCandidatesForType).toHaveBeenCalledWith("image", expect.any(Function));
    });

    it("serves from the FIRST link of the chain (a DB connection outranks env)", async () => {
      const db = makeCandidate({
        source: "db",
        connectionId: "conn-1",
        apiKey: "sk-db",
        model: "db/model",
        url: "https://db.example.com/v1",
      });
      setChain([db, makeCandidate()]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      const [endpoint, init] = fetchMock.mock.calls[0];
      expect(endpoint).toBe("https://db.example.com/v1/chat/completions");
      expect(init.headers.Authorization).toBe("Bearer sk-db");
      expect(JSON.parse(init.body).model).toBe("db/model");
    });

    it("skips unusable links (no model / no url) instead of calling them", async () => {
      const bare = makeCandidate({ model: "", url: "" });
      setChain([bare, makeCandidate()]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    });

    it("fails fast, without calling any provider, when no link of the chain is usable", async () => {
      setChain([makeCandidate({ model: "", url: "" })]);

      await expect(service.generate({ prompt: "p" })).rejects.toThrow(
        /Image generation is not configured.*does not fall back to the AI_\*/s,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("request shape", () => {
    it("POSTs to `${url}/chat/completions` with bearer auth, model, messages and image modalities", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "a lantern-lit archive", aspectRatio: "16:9" });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [endpoint, init] = fetchMock.mock.calls[0];

      expect(endpoint).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({
        Authorization: "Bearer sk-image-test",
        "Content-Type": "application/json",
      });

      expect(JSON.parse(init.body)).toEqual({
        model: "google/gemini-3.1-flash-lite-image",
        modalities: ["image", "text"],
        messages: [{ role: "user", content: "a lantern-lit archive" }],
        image_config: { aspect_ratio: "16:9" },
      });
    });

    it("omits the Authorization header when the connection has no api key (custom endpoints)", async () => {
      setChain([makeCandidate({ apiKey: "" })]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      expect(fetchMock.mock.calls[0][1].headers).toEqual({ "Content-Type": "application/json" });
    });

    it("carries the aspect ratio as image_config.aspect_ratio when one is passed", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p", aspectRatio: "2:3" });

      expect(JSON.parse(fetchMock.mock.calls[0][1].body).image_config).toEqual({ aspect_ratio: "2:3" });
    });

    it("omits image_config entirely when no aspect ratio is passed (no service-level default)", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      // The "1:1" default lives at the CALLER (ImageGenerationService resolves
      // `campaign.imageAspectRatio ?? "1:1"`), not here: with no ratio the
      // service sends no image_config at all so the provider default applies.
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body).not.toHaveProperty("image_config");
    });

    it("strips trailing slashes from the connection url before appending the path", async () => {
      setChain([makeCandidate({ url: "https://openrouter.ai/api/v1///" })]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      expect(fetchMock.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    });
  });

  describe("success path", () => {
    it("returns the data URL, the mime type parsed from its prefix, and the usage counts", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      const result = await service.generate({ prompt: "p", aspectRatio: "1:1" });

      expect(result.imageBase64).toBe("data:image/png;base64,AAA");
      expect(result.mimeType).toBe("image/png");
      expect(result.tokenUsage).toEqual({ input: 12, output: 1290 });
    });

    it("derives the mime type from the data URL rather than assuming png", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse("data:image/webp;base64,BBB")));

      const result = await service.generate({ prompt: "p" });

      expect(result.mimeType).toBe("image/webp");
      expect(result.imageBase64).toBe("data:image/webp;base64,BBB");
    });

    it("falls back to { input: 0, output: 0 } when the response carries no usage block", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageChoices()));

      const result = await service.generate({ prompt: "p" });

      expect(result.tokenUsage).toEqual({ input: 0, output: 0 });
    });

    it("falls back per-field when usage is present but partial", async () => {
      fetchMock.mockResolvedValueOnce(okResponse({ ...imageChoices(), usage: { prompt_tokens: 7 } }));

      const result = await service.generate({ prompt: "p" });

      expect(result.tokenUsage).toEqual({ input: 7, output: 0 });
    });

    it("passes through the provider's actual charge as `cost` (OpenRouter usage accounting)", async () => {
      fetchMock.mockResolvedValueOnce(
        okResponse({ ...imageChoices(), usage: { prompt_tokens: 12, completion_tokens: 1290, cost: 0.0336 } }),
      );

      const result = await service.generate({ prompt: "p" });

      expect(result.cost).toBe(0.0336);
    });

    it("leaves `cost` undefined when the provider reports none or a non-numeric value", async () => {
      fetchMock
        .mockResolvedValueOnce(okResponse(imageResponse()))
        .mockResolvedValueOnce(
          okResponse({ ...imageChoices(), usage: { prompt_tokens: 1, completion_tokens: 2, cost: "0.03" } }),
        );

      // No cost field at all → undefined, so the caller's costOverride path
      // falls back to token-based pricing.
      expect((await service.generate({ prompt: "p" })).cost).toBeUndefined();
      // A malformed (non-number) cost must degrade the same way, not poison
      // the override with a string.
      expect((await service.generate({ prompt: "p" })).cost).toBeUndefined();
    });

    it("reports the SERVING connection's rates for fallback pricing", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      const result = await service.generate({ prompt: "p" });

      expect(result.rates).toEqual({ inputCostPer1MTokens: 0.25, outputCostPer1MTokens: 30 });
    });

    it("leaves `rates` undefined when the serving connection declares no costs", async () => {
      setChain([makeCandidate({ inputCostPer1MTokens: undefined, outputCostPer1MTokens: undefined })]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      const result = await service.generate({ prompt: "p" });

      // Undefined (not zeros): the caller must be able to tell "no rates
      // configured on this connection" apart from "rates of zero".
      expect(result.rates).toBeUndefined();
    });
  });

  describe("failure paths", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    /** Runs a generation to completion, advancing past every retry delay. */
    const settle = async <T>(pending: Promise<T>, ms = 20_000) => {
      const settled = pending.then(
        (value) => ({ value, error: undefined as unknown }),
        (error: unknown) => ({ value: undefined, error }),
      );
      await vi.advanceTimersByTimeAsync(ms);
      return settled;
    };

    it("rejects with the provider response when the payload carries no image, after the attempt limit", async () => {
      fetchMock.mockResolvedValue(okResponse({ choices: [{ message: { content: "I cannot do that." } }] }));

      const { error } = await settle(service.generate({ prompt: "p" }));

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /^Image generation failed — Image generation returned no image\. Provider response:.*I cannot do that\./s,
      );
      // Unusable output is retried, but the working connection is never cooled.
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("rejects when the provider returns a remote URL instead of a base64 data URL", async () => {
      fetchMock.mockResolvedValue(okResponse(imageResponse("https://cdn.example.com/img.png")));

      const { error } = await settle(service.generate({ prompt: "p" }));

      expect((error as Error).message).toContain(
        "Image generation returned an unexpected image payload (expected a base64 data URL)",
      );
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("raises ContentModerationError when a refusal mentions a content policy", async () => {
      fetchMock.mockResolvedValue(
        okResponse({ choices: [{ message: { content: "Refused: this violates our content policy." } }] }),
      );

      await expect(service.generate({ prompt: "p" })).rejects.toThrow(ContentModerationError);
      await expect(service.generate({ prompt: "p" })).rejects.toThrow(/blocked by content moderation/);
    });

    it("raises ContentModerationError when the refusal marker arrives in the error field", async () => {
      fetchMock.mockResolvedValue(okResponse({ choices: [{ message: {} }], error: { reason: "SAFETY" } }));

      await expect(service.generate({ prompt: "p" })).rejects.toThrow(ContentModerationError);
    });

    it("500 on link 1 moves to link 2", async () => {
      const first = makeCandidate({ connectionId: "conn-1", url: "https://db.example.com/v1" });
      setChain([first, makeCandidate()]);
      fetchMock
        .mockResolvedValueOnce(errorResponse(500, "upstream exploded"))
        .mockResolvedValueOnce(okResponse(imageResponse()));

      const result = await service.generate({ prompt: "p" });

      expect(result.imageBase64).toBe("data:image/png;base64,AAA");
      expect(fetchMock.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(first);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    });

    it("2xx with no image on link 1, image on link 2: image from link 2, link 1 not cooled", async () => {
      setChain([makeCandidate({ connectionId: "conn-1", url: "https://db.example.com/v1" }), makeCandidate()]);
      fetchMock
        .mockResolvedValueOnce(okResponse({ choices: [{ message: { content: "no picture today" } }] }))
        .mockResolvedValueOnce(okResponse(imageResponse("data:image/png;base64,LINK2")));

      const result = await service.generate({ prompt: "p" });

      expect(result.imageBase64).toBe("data:image/png;base64,LINK2");
      expect(result.servedBy?.connectionId).toBe("env:image");
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("all attempts fail with status 503: the message starts with HTTP 503 — ", async () => {
      fetchMock.mockResolvedValue(errorResponse(503, "service unavailable"));

      const { error } = await settle(service.generate({ prompt: "p" }));

      expect((error as Error).message).toBe("HTTP 503 — service unavailable");
      expect((error as Error).cause).toBeDefined();
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it("a long error body: full text on the cause, 500 characters in the message", async () => {
      const longBody = "e".repeat(3000);
      fetchMock.mockResolvedValue(errorResponse(400, longBody));

      const { error } = await settle(service.generate({ prompt: "p" }));

      expect((error as Error).message).toBe(`HTTP 400 — ${"e".repeat(500)}`);
      expect(((error as Error).cause as { details: { detail: string } }).details.detail).toBe(longBody);
    });

    it("last attempt timed out: the message starts with Image generation failed — timed out", async () => {
      // The request never answers; the runner's 120 s timer ends every attempt.
      fetchMock.mockImplementation(() => new Promise(() => undefined));

      const { error } = await settle(service.generate({ prompt: "p" }), 5 * 120_000 + 20_000);

      expect((error as Error).message).toMatch(/^Image generation failed — timed out/);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });

    it("threads the runner's abort signal into every fetch", async () => {
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      await service.generate({ prompt: "p" });

      expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    });

    it("5 attempts on one link with delays 1/2/4/8 s", async () => {
      fetchMock.mockResolvedValue(errorResponse(503, "busy"));
      // No jitter, so each delay is exact.
      vi.spyOn(Math, "random").mockReturnValue(0);

      const pending = service.generate({ prompt: "p" });
      const settled = pending.catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(7_999);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(5);

      expect(await settled).toBeInstanceOf(Error);
      expect(fetchMock).toHaveBeenCalledTimes(5);
    });
  });

  describe("servedBy", () => {
    it("names the serving link's id, provider, model and rates", async () => {
      setChain([makeCandidate({ source: "db", connectionId: "conn-7", provider: "openrouter", model: "db/model" })]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));

      const result = await service.generate({ prompt: "p" });

      expect(result.servedBy).toEqual({
        connectionId: "conn-7",
        provider: "openrouter",
        model: "db/model",
        inputCostPer1MTokens: 0.25,
        outputCostPer1MTokens: 30,
      });
    });
  });

  describe("MOCK_AI", () => {
    it("returns a 1×1 PNG at no cost, served by the mock connection, without resolving or calling anything", async () => {
      aiConfig.mock = true;
      setChain([]);

      const result = await service.generate({ prompt: "p" });

      expect(result.imageBase64).toMatch(/^data:image\/png;base64,/);
      expect(result.mimeType).toBe("image/png");
      expect(result.cost).toBe(0);
      expect(result.tokenUsage).toEqual({ input: 0, output: 0 });
      expect(result.rates).toBeUndefined();
      expect(result.servedBy).toEqual(MOCK_SERVED_BY);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
    });
  });

  describe("rate-limit retry and failover", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("retries after an HTTP 429 and resolves once the provider recovers", async () => {
      fetchMock
        .mockResolvedValueOnce(errorResponse(429, "rate limited"))
        .mockResolvedValueOnce(okResponse(imageResponse()));

      const pending = service.generate({ prompt: "p", aspectRatio: "1:1" });

      // First backoff is 1s + up to 500ms jitter; 2s covers it without reaching
      // the 120s call timeout.
      await vi.advanceTimersByTimeAsync(2_000);

      const result = await pending;
      expect(result.imageBase64).toBe("data:image/png;base64,AAA");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("cools the rate-limited connection down and fails over to the next link of the chain", async () => {
      const first = makeCandidate({
        source: "db",
        connectionId: "conn-1",
        apiKey: "sk-db",
        model: "db/model",
        url: "https://db.example.com/v1",
      });
      const second = makeCandidate();
      setChain([first, second]);
      fetchMock
        .mockResolvedValueOnce(errorResponse(429, "rate limited"))
        .mockResolvedValueOnce(okResponse(imageResponse()));

      const pending = service.generate({ prompt: "p" });
      await vi.advanceTimersByTimeAsync(2_000);
      await pending;

      expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(first);
      // Attempt 0 hit the DB connection, attempt 1 the env link.
      expect(fetchMock.mock.calls[0][0]).toBe("https://db.example.com/v1/chat/completions");
      expect(fetchMock.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer sk-image-test");
    });

    it("gives up after 5 consecutive rate limits, cooling the connection down once", async () => {
      fetchMock.mockResolvedValue(errorResponse(429, "rate limited"));

      const pending = service.generate({ prompt: "p" });
      const settled = expect(pending).rejects.toThrow("HTTP 429 — rate limited");

      // Backoffs are 1s, 2s, 4s, 8s (+jitter) between the 5 attempts.
      await vi.advanceTimersByTimeAsync(20_000);
      await settled;

      expect(fetchMock).toHaveBeenCalledTimes(5);
      // Cooled once per failing link, when the call ends: the cooldown outlives
      // the call so the next request starts on a healthier connection.
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
    });
  });
  describe("wire format fallback", () => {
    const modalitiesRefusal = () =>
      errorResponse(
        404,
        JSON.stringify({
          error: { message: "No endpoints found that support the requested output modalities: image, text", code: 404 },
        }),
      );
    const chatEndpointRefusal = (model: string) =>
      errorResponse(
        404,
        JSON.stringify({
          error: {
            message: `${model} is an image generation model and cannot be used with the chat/completions endpoint. Use the /api/v1/images endpoint instead.`,
            code: 404,
          },
        }),
      );
    const imagesEndpointResponse = (b64 = "BBB", mediaType: string | null = "image/webp") => ({
      created: 1,
      data: [{ b64_json: b64, ...(mediaType ? { media_type: mediaType } : {}) }],
      usage: { prompt_tokens: 6, completion_tokens: 4175, cost: 0.009 },
    });

    it("retries with modalities [image] when the model refuses [image, text], and remembers it", async () => {
      setChain([makeCandidate({ model: "microsoft/mai-image-2.7-flash" })]);
      fetchMock
        .mockResolvedValueOnce(modalitiesRefusal())
        .mockResolvedValueOnce(okResponse(imageResponse()))
        .mockResolvedValueOnce(okResponse(imageResponse()));

      const first = await service.generate({ prompt: "p", aspectRatio: "16:9" });
      await service.generate({ prompt: "p" });

      expect(first.imageBase64).toBe("data:image/png;base64,AAA");
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).modalities).toEqual(["image", "text"]);
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
        model: "microsoft/mai-image-2.7-flash",
        modalities: ["image"],
        messages: [{ role: "user", content: "p" }],
        image_config: { aspect_ratio: "16:9" },
      });
      // Second generation goes straight to the remembered format.
      expect(JSON.parse(fetchMock.mock.calls[2][1].body).modalities).toEqual(["image"]);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
      // An expected format refusal is not reported as an upstream failure.
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });

    it("moves to POST /images when the model refuses chat/completions, and parses its answer", async () => {
      setChain([makeCandidate({ model: "meta/muse-image" })]);
      fetchMock
        .mockResolvedValueOnce(chatEndpointRefusal("meta/muse-image"))
        .mockResolvedValueOnce(okResponse(imagesEndpointResponse()));

      const result = await service.generate({ prompt: "a ruined tower", aspectRatio: "16:9" });

      const [endpoint, init] = fetchMock.mock.calls[1];
      expect(endpoint).toBe("https://openrouter.ai/api/v1/images");
      expect(JSON.parse(init.body)).toEqual({
        model: "meta/muse-image",
        prompt: "a ruined tower",
        aspect_ratio: "16:9",
      });
      expect(result).toEqual({
        imageBase64: "data:image/webp;base64,BBB",
        mimeType: "image/webp",
        tokenUsage: { input: 6, output: 4175 },
        cost: 0.009,
        rates: { inputCostPer1MTokens: 0.25, outputCostPer1MTokens: 30 },
        servedBy: {
          connectionId: "env:image",
          provider: "openrouter",
          model: "meta/muse-image",
          inputCostPer1MTokens: 0.25,
          outputCostPer1MTokens: 30,
        },
      });
      // A format refusal stays inside the one attempt: nothing is cooled.
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("404 then success on the images route is one attempt, no cooldown", async () => {
      setChain([makeCandidate({ model: "y/model" }), makeCandidate()]);
      fetchMock
        .mockResolvedValueOnce(chatEndpointRefusal("y/model"))
        .mockResolvedValueOnce(okResponse(imagesEndpointResponse()));

      const result = await service.generate({ prompt: "p" });

      expect(result.servedBy?.model).toBe("y/model");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/images");
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
      expect(Logger.prototype.warn).not.toHaveBeenCalled();
    });

    it("walks image-only modalities then the images endpoint when both chat formats are refused", async () => {
      setChain([makeCandidate({ model: "x/model" })]);
      fetchMock
        .mockResolvedValueOnce(modalitiesRefusal())
        .mockResolvedValueOnce(chatEndpointRefusal("x/model"))
        .mockResolvedValueOnce(okResponse(imagesEndpointResponse()))
        .mockResolvedValueOnce(okResponse(imagesEndpointResponse()));

      await service.generate({ prompt: "p" });
      await service.generate({ prompt: "p" });

      expect(fetchMock.mock.calls.map(([endpoint]) => endpoint)).toEqual([
        "https://openrouter.ai/api/v1/chat/completions",
        "https://openrouter.ai/api/v1/chat/completions",
        "https://openrouter.ai/api/v1/images",
        "https://openrouter.ai/api/v1/images",
      ]);
    });

    it("omits aspect_ratio on the images endpoint when none is passed, and defaults the mime type to png", async () => {
      setChain([makeCandidate({ model: "x/model" })]);
      fetchMock
        .mockResolvedValueOnce(chatEndpointRefusal("x/model"))
        .mockResolvedValueOnce(okResponse(imagesEndpointResponse("CCC", null)));

      const result = await service.generate({ prompt: "p" });

      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty("aspect_ratio");
      expect(result.imageBase64).toBe("data:image/png;base64,CCC");
    });

    it("rejects when the images endpoint answers without an image", async () => {
      vi.useFakeTimers();
      setChain([makeCandidate({ model: "x/model" })]);
      fetchMock.mockResolvedValueOnce(chatEndpointRefusal("x/model")).mockResolvedValue(okResponse({ data: [] }));

      const pending = service.generate({ prompt: "p" });
      const settled = expect(pending).rejects.toThrow("Image generation returned no image");
      await vi.advanceTimersByTimeAsync(20_000);
      await settled;
      vi.useRealTimers();
    });

    it("keeps one remembered format per model, so another model starts from the default again", async () => {
      const muse = makeCandidate({ model: "meta/muse-image" });
      const gemini = makeCandidate();
      setChain([muse]);
      fetchMock
        .mockResolvedValueOnce(chatEndpointRefusal("meta/muse-image"))
        .mockResolvedValueOnce(okResponse(imagesEndpointResponse()));
      await service.generate({ prompt: "p" });

      setChain([gemini]);
      fetchMock.mockResolvedValueOnce(okResponse(imageResponse()));
      await service.generate({ prompt: "p" });

      expect(fetchMock.mock.calls[2][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(JSON.parse(fetchMock.mock.calls[2][1].body).modalities).toEqual(["image", "text"]);
    });

    it("does not switch format on a 404 that is not a format refusal", async () => {
      fetchMock.mockResolvedValueOnce(errorResponse(404, '{"error":{"message":"No endpoint found for model"}}'));

      await expect(service.generate({ prompt: "p" })).rejects.toThrow("HTTP 404");
      // A 404 is "broken": the only link is not retried, and it is cooled down.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });

  describe("venice provider", () => {
    /** The env link, switched onto Venice's native image protocol. */
    const veniceCandidate = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate =>
      makeCandidate({
        provider: "venice",
        model: "lustify-v8",
        url: "https://api.venice.ai/api/v1",
        inputCostPer1MTokens: undefined,
        outputCostPer1MTokens: undefined,
        ...overrides,
      });

    /** Venice answers RAW base64 plus its verdict in the response headers. */
    const veniceResponse = (body: unknown, headers: Record<string, string> = {}) =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(headers),
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      }) as unknown as Response;

    const bodyOf = (call = 0) => JSON.parse(fetchMock.mock.calls[call][1].body as string);

    it("posts to /image/generate on the configured base URL", async () => {
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      await service.generate({ prompt: "a lighthouse" });

      expect(fetchMock.mock.calls[0][0]).toBe("https://api.venice.ai/api/v1/image/generate");
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-image-test");
    });

    it("uses a url that already names the endpoint verbatim, so a gateway stays configurable", async () => {
      setChain([veniceCandidate({ url: "https://gateway.example.com/venice/image/generate" })]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      await service.generate({ prompt: "a lighthouse" });

      expect(fetchMock.mock.calls[0][0]).toBe("https://gateway.example.com/venice/image/generate");
    });

    it("sends the connection's generation defaults and omits everything unset", async () => {
      setChain([
        veniceCandidate({
          negativePrompt: "watermark, text",
          width: 1024,
          height: 1024,
          steps: 30,
          cfgScale: 5.5,
          safeMode: false,
          hideWatermark: true,
          imageFormat: "png",
        }),
      ]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      await service.generate({ prompt: "a lighthouse" });

      expect(bodyOf()).toEqual({
        model: "lustify-v8",
        prompt: "a lighthouse",
        negative_prompt: "watermark, text",
        width: 1024,
        height: 1024,
        steps: 30,
        cfg_scale: 5.5,
        safe_mode: false,
        hide_watermark: true,
        format: "png",
      });
    });

    it("omits every optional field when the connection configures none", async () => {
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      await service.generate({ prompt: "a lighthouse" });

      expect(bodyOf()).toEqual({ model: "lustify-v8", prompt: "a lighthouse" });
    });

    it("sends aspect_ratio only when no explicit dimensions are pinned", async () => {
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      await service.generate({ prompt: "a lighthouse", aspectRatio: "16:9" });
      expect(bodyOf()).toMatchObject({ aspect_ratio: "16:9" });

      fetchMock.mockClear();
      setChain([veniceCandidate({ width: 832, height: 1216 })]);
      await service.generate({ prompt: "a lighthouse", aspectRatio: "16:9" });
      expect(bodyOf()).not.toHaveProperty("aspect_ratio");
      expect(bodyOf()).toMatchObject({ width: 832, height: 1216 });
    });

    it("lets per-call overrides beat the connection defaults", async () => {
      setChain([veniceCandidate({ width: 1024, height: 1024, negativePrompt: "connection default" })]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      await service.generate({
        prompt: "a lighthouse",
        width: 832,
        height: 1216,
        negativePrompt: "per call",
        seed: 12345,
      });

      expect(bodyOf()).toMatchObject({
        width: 832,
        height: 1216,
        negative_prompt: "per call",
        seed: 12345,
      });
    });

    it("re-assembles the data URL from the requested format", async () => {
      setChain([veniceCandidate({ imageFormat: "png" })]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      const result = await service.generate({ prompt: "a lighthouse" });

      expect(result.imageBase64).toBe("data:image/png;base64,AAA");
      expect(result.mimeType).toBe("image/png");
    });

    it("falls back to Venice's own webp default when the connection names no format", async () => {
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      const result = await service.generate({ prompt: "a lighthouse" });

      expect(result.mimeType).toBe("image/webp");
      expect(result.imageBase64).toBe("data:image/webp;base64,AAA");
    });

    it("prices the call from costPerImage, because Venice reports no usage", async () => {
      setChain([veniceCandidate({ costPerImage: 0.01 })]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      const result = await service.generate({ prompt: "a lighthouse" });

      expect(result.tokenUsage).toEqual({ input: 0, output: 0 });
      expect(result.cost).toBe(0.01);
    });

    it("leaves the cost undefined when the connection names no per-image price", async () => {
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }));

      expect((await service.generate({ prompt: "a lighthouse" })).cost).toBeUndefined();
    });

    it("raises a moderation error on a content-violation header", async () => {
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }, { "x-venice-is-content-violation": "true" }));

      await expect(service.generate({ prompt: "a lighthouse" })).rejects.toBeInstanceOf(ContentModerationError);
    });

    it("Venice content violation is ContentModerationError and link 2 is not called", async () => {
      setChain([veniceCandidate(), makeCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }, { "x-venice-is-content-violation": "true" }));

      await expect(service.generate({ prompt: "a lighthouse" })).rejects.toBeInstanceOf(ContentModerationError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("returns a blurred image and warns rather than failing", async () => {
      setChain([veniceCandidate()]);
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      fetchMock.mockResolvedValue(veniceResponse({ images: ["AAA"] }, { "x-venice-is-blurred": "true" }));

      const result = await service.generate({ prompt: "a lighthouse" });

      expect(result.imageBase64).toBe("data:image/webp;base64,AAA");
      expect(warn).toHaveBeenCalled();
    });

    it("fails clearly when the response carries no image", async () => {
      vi.useFakeTimers();
      setChain([veniceCandidate()]);
      fetchMock.mockResolvedValue(veniceResponse({ images: [] }));

      const pending = service.generate({ prompt: "a lighthouse" });
      const settled = expect(pending).rejects.toThrow(/Image generation returned no image/);
      await vi.advanceTimersByTimeAsync(20_000);
      await settled;
      vi.useRealTimers();
    });
  });
});

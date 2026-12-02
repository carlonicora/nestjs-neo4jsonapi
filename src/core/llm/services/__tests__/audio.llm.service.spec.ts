import { vi, describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, type Mock } from "vitest";
import { Test, type TestingModule } from "@nestjs/testing";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AudioLLMService } from "../audio.llm.service";
import { LLMCallDumper } from "../llm-call-dumper.service";
import { ModelService } from "../model.service";
import { transcodeForDirect } from "../audio/ffmpeg-transcode";
import { TOKEN_USAGE_RECORDER } from "../../../../common/tokens";
import { TokenUsageService } from "../../../../foundations/tokenusage/services/tokenusage.service";
import type { ResolvedAiCandidate } from "../../interfaces/ai-candidate.interface";

// Mock the ffmpeg helper so we never actually run ffmpeg in tests.
vi.mock("../audio/ffmpeg-transcode", () => ({
  transcodeForDirect: vi.fn(),
}));
const mockedTranscodeForDirect = vi.mocked(transcodeForDirect);

describe("AudioLLMService", () => {
  let service: AudioLLMService;
  let configService: { get: Mock };
  let modelService: {
    buildChatModelForCandidate: Mock;
    getCandidatesForType: Mock;
    notifyCandidateFailure: Mock;
  };
  let dumper: { startSession: Mock };
  let dumpSession: {
    isEnabled: boolean;
    recordInputs: Mock;
    startIteration: Mock;
    recordResponse: Mock;
    recordToolResult: Mock;
    close: Mock;
  };

  // Universal transcode now fires for BOTH branches, so the temp mp3 needs to
  // exist for the whole suite (any test that hits service.call needs it).
  let tmpDir: string;
  let tmpMp3: string;
  let tmpWav: string;

  const buildAudioConfig = (overrides: Partial<Record<string, unknown>> = {}) => ({
    provider: "openrouter",
    apiKey: "key",
    model: "google/gemini-2.5-flash",
    url: "",
    region: "",
    secret: "",
    instance: "",
    apiVersion: "",
    inputCostPer1MTokens: 0,
    outputCostPer1MTokens: 0,
    directUrl: undefined as string | undefined,
    language: undefined as string | undefined,
    requestTimeoutMs: 600000,
    ...overrides,
  });

  /**
   * Fake timers cannot advance past real file I/O, so specs that drive the
   * runner's retry delays with fake timers read the audio from memory.
   */
  const useFakeTimersWithInMemoryAudio = () => {
    vi.spyOn(fs.promises, "readFile").mockResolvedValue(Buffer.from("fake-audio-bytes") as never);
    vi.useFakeTimers();
  };

  /** The `.env` audio link, field for field as ModelService.envCandidate("audio") builds it. */
  const envAudioLink = (audio: Record<string, any>): ResolvedAiCandidate => ({
    source: "env",
    connectionId: "env:audio",
    connectionType: "audio",
    provider: audio.provider ?? "",
    apiKey: audio.apiKey ?? "",
    model: audio.model ?? "",
    url: audio.url ?? "",
    region: audio.region,
    instance: audio.instance,
    apiVersion: audio.apiVersion,
    googleCredentialsBase64: audio.googleCredentialsBase64,
    inputCostPer1MTokens: audio.inputCostPer1MTokens,
    outputCostPer1MTokens: audio.outputCostPer1MTokens,
    costPerMinute: audio.costPerMinute,
    directUrl: audio.directUrl,
    language: audio.language,
    directFormat: audio.directFormat,
    directProvider: audio.directProvider,
  });

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "vitest-audio-"));
    tmpMp3 = join(tmpDir, "test.mp3");
    writeFileSync(tmpMp3, "fake-mp3-bytes");
    tmpWav = join(tmpDir, "test.wav");
    writeFileSync(tmpWav, "fake-wav-bytes");
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    vi.clearAllMocks();

    dumpSession = {
      isEnabled: true,
      recordInputs: vi.fn(),
      startIteration: vi.fn(),
      recordResponse: vi.fn(),
      recordToolResult: vi.fn(),
      close: vi.fn(),
    };

    configService = { get: vi.fn() };
    // The `audio` chain is the `.env` link built from whatever `ai.audio` the
    // test configured, exactly as ModelService.envCandidate builds it.
    modelService = {
      buildChatModelForCandidate: vi.fn(),
      getCandidatesForType: vi.fn((type: string, usable?: (c: ResolvedAiCandidate) => boolean) => {
        const audio = configService.get("ai")?.audio ?? {};
        const env = envAudioLink(audio);
        return usable && !usable(env) ? [] : [env];
      }),
      notifyCandidateFailure: vi.fn(),
    };
    dumper = { startSession: vi.fn().mockReturnValue(dumpSession) };

    // Default: transcode succeeds and points at the shared temp file. Tests
    // that exercise ffmpeg failure override with mockRejectedValueOnce.
    mockedTranscodeForDirect.mockResolvedValue({
      path: tmpMp3,
      durationSeconds: 12.5,
      cleanup: vi.fn().mockResolvedValue(undefined),
    });

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        AudioLLMService,
        { provide: ConfigService, useValue: configService },
        { provide: ModelService, useValue: modelService },
        { provide: LLMCallDumper, useValue: dumper },
      ],
    }).compile();

    service = moduleRef.get(AudioLLMService);
  });

  // ─────────────── Universal transcode (applies to BOTH branches) ───────────────

  describe("universal ffmpeg transcode", () => {
    it("runs ffmpeg even when audio.directUrl is unset (chat-LLM branch)", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
      modelService.buildChatModelForCandidate.mockReturnValue({
        invoke: vi.fn().mockResolvedValue({
          content: "hi",
          usage_metadata: { input_tokens: 1, output_tokens: 1 },
        }),
      });

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      expect(mockedTranscodeForDirect).toHaveBeenCalledWith("/tmp/stem.ogg", {
        outputFormat: "mp3",
        signal: expect.any(AbortSignal),
      });
    });

    it("forwards optional transcode cleanup options to the transcode step", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
      modelService.buildChatModelForCandidate.mockReturnValue({
        invoke: vi.fn().mockResolvedValue({
          content: "hi",
          usage_metadata: { input_tokens: 1, output_tokens: 1 },
        }),
      });

      await service.call({
        audioPath: "/tmp/stem.ogg",
        prompt: "p",
        transcode: { highpassHz: 85, trimSilence: true },
      });

      expect(mockedTranscodeForDirect).toHaveBeenCalledWith("/tmp/stem.ogg", {
        highpassHz: 85,
        trimSilence: true,
        outputFormat: "mp3",
        signal: expect.any(AbortSignal),
      });
    });

    it("wraps ffmpeg failures with the canonical prefix regardless of branch", async () => {
      mockedTranscodeForDirect.mockRejectedValueOnce(new Error("ffmpeg exited 1: bad codec"));
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });

      await expect(service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" })).rejects.toThrow(
        "Audio LLM service error: ffmpeg failed: ffmpeg exited 1: bad codec",
      );
    });

    it("cleans up the transcoded mp3 even when the chat-LLM call throws", async () => {
      const cleanup = vi.fn().mockResolvedValue(undefined);
      mockedTranscodeForDirect.mockResolvedValueOnce({
        path: tmpMp3,
        durationSeconds: 3,
        cleanup,
      });
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
      modelService.buildChatModelForCandidate.mockImplementation(() => {
        throw new Error("boom");
      });

      await expect(service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" })).rejects.toThrow(
        "Audio LLM service error: boom",
      );
      expect(cleanup).toHaveBeenCalled();
    });
  });

  // ─────────────── Chat-LLM branch (audio.directUrl unset) ───────────────

  describe("chat-LLM branch (audio.directUrl unset)", () => {
    beforeEach(() => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
    });

    it("sends input_audio with format=mp3 (post-transcode) and returns text from response.content", async () => {
      const invoke = vi.fn().mockResolvedValue({
        content: "hello world",
        usage_metadata: { input_tokens: 12, output_tokens: 3 },
        response_metadata: { finish_reason: "stop" },
      });
      modelService.buildChatModelForCandidate.mockReturnValue({ invoke });

      const result = await service.call({ audioPath: "/tmp/x.ogg", prompt: "system prompt" });

      expect(result).toEqual({
        text: "hello world",
        tokenUsage: { input: 12, output: 3 },
        audioSeconds: 12.5,
      });

      // Two-message shape: SystemMessage with the prompt, then HumanMessage with
      // only the input_audio content part (audio-chat models like OpenAI
      // gpt-audio-mini refuse to transcribe when the prompt is mixed into the
      // user message).
      const sentMessages = invoke.mock.calls[0][0] as Array<{
        _getType?: () => string;
        content: unknown;
      }>;
      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[0]._getType?.()).toBe("system");
      expect(sentMessages[0].content).toBe("system prompt");
      expect(sentMessages[1]._getType?.()).toBe("human");

      const userContent = sentMessages[1].content as Array<{ type: string; input_audio?: { format: string } }>;
      expect(userContent).toHaveLength(1);
      expect(userContent[0].type).toBe("input_audio");
      expect(userContent[0].input_audio?.format).toBe("mp3");
    });

    it("flattens array content (Gemini-style) to a single text string", async () => {
      const invoke = vi.fn().mockResolvedValue({
        content: [
          { type: "text", text: "hello " },
          { type: "text", text: "world" },
        ],
        usage_metadata: { input_tokens: 5, output_tokens: 2 },
      });
      modelService.buildChatModelForCandidate.mockReturnValue({ invoke });

      const result = await service.call({ audioPath: "/tmp/x.ogg", prompt: "p" });
      expect(result.text).toBe("hello world");
    });

    it("returns empty string when the model produces no content", async () => {
      modelService.buildChatModelForCandidate.mockReturnValue({
        invoke: vi.fn().mockResolvedValue({ content: undefined, usage_metadata: {} }),
      });

      const result = await service.call({ audioPath: "/tmp/x.ogg", prompt: "p" });
      expect(result.text).toBe("");
    });

    it("wraps LLM errors with the canonical prefix", async () => {
      modelService.buildChatModelForCandidate.mockImplementation(() => {
        throw new Error("boom");
      });

      await expect(service.call({ audioPath: "/tmp/x.ogg", prompt: "p" })).rejects.toThrow(
        "Audio LLM service error: boom",
      );
    });
  });

  // ─────────────── Direct branch (audio.directUrl set) ───────────────

  describe("direct branch (audio.directUrl set)", () => {
    let fetchMock: Mock;

    beforeEach(() => {
      fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const okResponse = (body: unknown) =>
      ({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      }) as unknown as Response;

    it("POSTs multipart to the configured URL and returns audioSeconds", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://api.openai.com/v1/audio/transcriptions",
          provider: "openrouter", // intentionally NOT openai — verify no whitelist
          apiKey: "sk-test",
          model: "gpt-4o-mini-transcribe",
          language: "en",
        }),
      });
      fetchMock.mockResolvedValue(okResponse({ text: "spoken words" }));

      const result = await service.call({
        audioPath: "/tmp/stem.ogg",
        prompt: "Bias toward: Elric, Tamsin.",
      });

      expect(mockedTranscodeForDirect).toHaveBeenCalledWith("/tmp/stem.ogg", {
        outputFormat: "mp3",
        signal: expect.any(AbortSignal),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
      expect(init.method).toBe("POST");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");
      expect(init.body).toBeInstanceOf(FormData);

      const form = init.body as FormData;
      expect(form.get("model")).toBe("gpt-4o-mini-transcribe");
      expect(form.get("prompt")).toBe("Bias toward: Elric, Tamsin.");
      expect(form.get("language")).toBe("en");
      expect(form.get("temperature")).toBe("0.1");
      expect(form.get("response_format")).toBe("json");
      expect(form.get("file")).toBeInstanceOf(Blob);

      expect(result).toEqual({
        text: "spoken words",
        tokenUsage: { input: 0, output: 0 },
        audioSeconds: 12.5,
      });
    });

    it("omits language from the form body when audio.language is unset", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://example.test/v1/audio/transcriptions",
          apiKey: "k",
          model: "whisper-1",
          language: undefined,
        }),
      });
      fetchMock.mockResolvedValue(okResponse({ text: "ok" }));

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const form = init.body as FormData;
      expect(form.has("language")).toBe(false);
    });

    it("POSTs minimal JSON with base64 WAV + pinned provider when directFormat='json' (OpenRouter STT)", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
          directFormat: "json",
          directProvider: "Together",
          apiKey: "or-key",
          model: "openai/whisper-large-v3",
          language: "en",
        }),
      });
      // JSON STT path transcodes to WAV — the body format derives from the path.
      mockedTranscodeForDirect.mockResolvedValueOnce({
        path: tmpWav,
        durationSeconds: 5,
        cleanup: vi.fn().mockResolvedValue(undefined),
      });
      fetchMock.mockResolvedValue(okResponse({ text: "spoken words" }));

      const result = await service.call({ audioPath: "/tmp/stem.ogg", prompt: "ignored for STT" });

      // call() asked the transcoder for WAV (some STT providers reject mp3).
      expect(mockedTranscodeForDirect).toHaveBeenCalledWith("/tmp/stem.ogg", {
        outputFormat: "wav",
        signal: expect.any(AbortSignal),
      });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
      expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer or-key");
      expect(typeof init.body).toBe("string");

      const payload = JSON.parse(init.body as string);
      expect(payload.model).toBe("openai/whisper-large-v3");
      expect(payload.input_audio.format).toBe("wav");
      expect(typeof payload.input_audio.data).toBe("string"); // raw base64, not a data URI
      expect(payload.provider).toEqual({ order: ["Together"], allow_fallbacks: false });
      // Minimal documented body — no prompt/language/temperature (providers reject them).
      expect(payload.prompt).toBeUndefined();
      expect(payload.language).toBeUndefined();
      expect(payload.temperature).toBeUndefined();

      expect(result.text).toBe("spoken words");
    });

    it("omits the provider key from the JSON body when directProvider is unset", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
          directFormat: "json",
          apiKey: "or-key",
          model: "openai/whisper-large-v3-turbo",
        }),
      });
      mockedTranscodeForDirect.mockResolvedValueOnce({
        path: tmpWav,
        durationSeconds: 5,
        cleanup: vi.fn().mockResolvedValue(undefined),
      });
      fetchMock.mockResolvedValue(okResponse({ text: "ok" }));

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const payload = JSON.parse(init.body as string);
      expect(payload.provider).toBeUndefined();
      expect(payload.input_audio.format).toBe("wav");
    });

    it("cleans up the transcoded mp3 even on non-2xx response", async () => {
      const cleanup = vi.fn().mockResolvedValue(undefined);
      mockedTranscodeForDirect.mockResolvedValueOnce({
        path: tmpMp3,
        durationSeconds: 3,
        cleanup,
      });
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://example.test/v1/audio/transcriptions",
          apiKey: "k",
          model: "whisper-1",
        }),
      });
      fetchMock.mockResolvedValue({
        ok: false,
        status: 401,
        text: () => Promise.resolve("unauthorized"),
      } as unknown as Response);

      await expect(service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" })).rejects.toThrow(
        "Audio LLM service error: unauthorized",
      );
      expect(cleanup).toHaveBeenCalled();
    });

    it("never logs the API key (or any prefix of it) on the audio-direct log line", async () => {
      const distinctiveKey = "sk-proj-abc123definitelysecret";
      const logSpy = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);

      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://api.openai.com/v1/audio/transcriptions",
          apiKey: distinctiveKey,
          model: "gpt-4o-mini-transcribe",
          language: "en",
        }),
      });
      fetchMock.mockResolvedValue(okResponse({ text: "ok" }));

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      const allLogged = logSpy.mock.calls.map((c) => String(c[0])).join("\n");

      // The full key must never appear.
      expect(allLogged).not.toContain(distinctiveKey);
      // No 6-char (or any) prefix of the key — assert on the distinctive token.
      expect(allLogged).not.toContain("sk-proj");
      // The old leaky behaviour logged apiKey.slice(0, 6) === "sk-pro".
      expect(allLogged).not.toContain(distinctiveKey.slice(0, 6));
      // The replacement keeps useful, non-secret diagnostics.
      expect(allLogged).toContain("provider=openrouter");
      expect(allLogged).toContain("model=gpt-4o-mini-transcribe");

      logSpy.mockRestore();
    });

    it("returns empty text gracefully when the upstream JSON has no `text` field", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://example.test/v1/audio/transcriptions",
          apiKey: "k",
        }),
      });
      fetchMock.mockResolvedValue(okResponse({}));

      const result = await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });
      expect(result.text).toBe("");
    });
  });

  // ─────────────── Token usage recording (billing) ───────────────

  describe("token usage recording", () => {
    let recordTokenUsage: Mock;

    /**
     * Builds a service with a usage sink bound. `via` picks which seam the sink
     * is bound to — the application-provided TOKEN_USAGE_RECORDER token or the
     * module-local TokenUsageService class.
     */
    const buildServiceWithRecorder = async (via: "token" | "class" = "token"): Promise<AudioLLMService> => {
      const sink = { recordTokenUsage };
      const moduleRef: TestingModule = await Test.createTestingModule({
        providers: [
          AudioLLMService,
          { provide: ConfigService, useValue: configService },
          { provide: ModelService, useValue: modelService },
          { provide: LLMCallDumper, useValue: dumper },
          via === "token"
            ? { provide: TOKEN_USAGE_RECORDER, useValue: sink }
            : { provide: TokenUsageService, useValue: sink },
        ],
      }).compile();
      return moduleRef.get(AudioLLMService);
    };

    const mockChatInvoke = (tokens: { input: number; output: number }) => {
      modelService.buildChatModelForCandidate.mockReturnValue({
        invoke: vi.fn().mockResolvedValue({
          content: "transcribed",
          usage_metadata: { input_tokens: tokens.input, output_tokens: tokens.output },
        }),
      });
    };

    beforeEach(() => {
      recordTokenUsage = vi.fn().mockResolvedValue(undefined);
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: undefined,
          inputCostPer1MTokens: 0.1,
          outputCostPer1MTokens: 0.4,
        }),
      });
    });

    it("records transcription usage against the caller's entity", async () => {
      mockChatInvoke({ input: 1000, output: 500 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        tokenUsageType: "transcription",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(recordTokenUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "transcription",
          relationshipId: "session-1",
          relationshipType: "Session",
          costOverride: expect.any(Number),
        }),
      );
    });

    it("records floor-exempt — a session's hundreds of utterances must not each pay the credits floor", async () => {
      mockChatInvoke({ input: 1000, output: 500 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(recordTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ applyMinimum: false }));
    });

    it("computes the cost from the audio config block, not the text tiers", async () => {
      mockChatInvoke({ input: 1_000_000, output: 1_000_000 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      const [recorded] = recordTokenUsage.mock.calls[0];
      expect(recorded.tokens).toEqual({ input: 1_000_000, output: 1_000_000 });
      // 1M input @ 0.1 + 1M output @ 0.4 per 1M tokens.
      expect(recorded.costOverride).toBeCloseTo(0.5, 10);
    });

    it("defaults tokenUsageType to 'transcription' when the caller names no category", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(recordTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ type: "transcription" }));
    });

    it("records nothing when the caller passes no attribution (opt-in contract)", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder();

      await billed.call({ audioPath: "/tmp/x.wav", prompt: "p" });

      expect(recordTokenUsage).not.toHaveBeenCalled();
    });

    it("records nothing when relationshipType is given without relationshipId", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipType: "Session",
      });

      expect(recordTokenUsage).not.toHaveBeenCalled();
    });

    it("records nothing for a zero-token call — the direct /audio/transcriptions path must not invent a charge", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://example.test/v1/audio/transcriptions",
          apiKey: "k",
          model: "whisper-1",
          inputCostPer1MTokens: 0.1,
          outputCostPer1MTokens: 0.4,
        }),
      });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "spoken words" }),
        text: () => Promise.resolve("{}"),
      } as unknown as Response);
      vi.stubGlobal("fetch", fetchMock);
      const billed = await buildServiceWithRecorder();

      const result = await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(result.tokenUsage).toEqual({ input: 0, output: 0 });
      expect(recordTokenUsage).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });

    it("records nothing on a failed call (no branch reports the tokens it burned)", async () => {
      modelService.buildChatModelForCandidate.mockImplementation(() => {
        throw new Error("boom");
      });
      const billed = await buildServiceWithRecorder();

      await expect(
        billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        }),
      ).rejects.toThrow("Audio LLM service error: boom");

      expect(recordTokenUsage).not.toHaveBeenCalled();
    });

    it("never lets a recorder failure break the transcription", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      recordTokenUsage.mockRejectedValue(new Error("neo4j down"));
      const billed = await buildServiceWithRecorder();

      const result = await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(result.text).toBe("transcribed");
    });

    it("passes usageId to the recorder as the record id", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
        usageId: "u1",
      });

      expect(recordTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ id: "u1" }));
    });

    it("sends no id key when usageId is absent", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      const [recorded] = recordTokenUsage.mock.calls[0];
      expect(recorded).not.toHaveProperty("id");
    });

    it("still resolves with the transcription when the recorder rejects a usageId call", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      recordTokenUsage.mockRejectedValue(new Error("tokenusage_id already exists"));
      const billed = await buildServiceWithRecorder();

      const result = await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
        usageId: "u1",
      });

      expect(result.text).toBe("transcribed");
    });

    it("falls back to the module-local TokenUsageService when TOKEN_USAGE_RECORDER is unbound", async () => {
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder("class");

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(recordTokenUsage).toHaveBeenCalledTimes(1);
    });

    it("warns loudly (once) that the direct STT engine leaves transcription unbilled", async () => {
      const warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
          apiKey: "k",
          model: "whisper-large-v3-turbo",
        }),
      });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "spoken words" }),
        text: () => Promise.resolve("{}"),
      } as unknown as Response);
      vi.stubGlobal("fetch", fetchMock);
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });
      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      const warnings = warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("audio-billing"));
      // Throttled to once per process — never one per utterance.
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("TRANSCRIPTION USAGE IS NOT BEING BILLED");
      expect(warnings[0]).toContain("connection env:audio");
      expect(warnings[0]).toContain("directUrl=https://openrouter.ai/api/v1/audio/transcriptions");

      warnSpy.mockRestore();
      vi.unstubAllGlobals();
    });

    it("does NOT warn on the chat path — that engine reports real tokens and bills normally", async () => {
      const warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      mockChatInvoke({ input: 10, output: 2 });
      const billed = await buildServiceWithRecorder();

      await billed.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("audio-billing"))).toHaveLength(0);
      warnSpy.mockRestore();
    });

    it("records nothing — and does not throw — when no usage sink is bound at all", async () => {
      mockChatInvoke({ input: 10, output: 2 });

      // `service` is the suite-level instance, built with neither optional dep.
      const result = await service.call({
        audioPath: "/tmp/x.wav",
        prompt: "p",
        relationshipId: "session-1",
        relationshipType: "Session",
      });

      expect(result.text).toBe("transcribed");
    });

    // ── Provider-reported usage (OpenRouter /audio/transcriptions) ──────────
    //
    // The endpoint returns `usage: { seconds, input_tokens, output_tokens, cost }`
    // — `cost` being the provider's own invoiced price for the request. It is a
    // measured figure, not an estimate, so it outranks both the token clock and
    // the per-minute clock. This whole block is a regression suite for a bug that
    // billed a full session (665 utterances) at exactly zero: `callDirect` threw
    // the usage block away and hardcoded {0,0}, and the zero-token rule then
    // wrote no usage row at all.
    describe("provider-reported usage", () => {
      const directConfig = (overrides: Partial<Record<string, unknown>> = {}) =>
        buildAudioConfig({
          directUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
          directFormat: "json",
          apiKey: "or-key",
          model: "openai/whisper-large-v3-turbo",
          ...overrides,
        });

      const stubDirect = (body: unknown) => {
        const fetchMock = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        } as unknown as Response);
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
      };

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it("returns the tokens and cost the endpoint reports instead of hardcoded zeros", async () => {
        configService.get.mockReturnValue({ audio: directConfig() });
        stubDirect({
          text: "spoken words",
          usage: { seconds: 9.2, total_tokens: 113, input_tokens: 83, output_tokens: 30, cost: 0.000508 },
        });
        const billed = await buildServiceWithRecorder();

        const result = await billed.call({ audioPath: "/tmp/x.wav", prompt: "p" });

        expect(result.text).toBe("spoken words");
        expect(result.tokenUsage).toEqual({ input: 83, output: 30 });
        expect(result.providerCost).toBeCloseTo(0.000508, 10);
      });

      it("bills a duration-priced model from usage.cost even though it reports zero tokens", async () => {
        // whisper-large-v3-turbo is priced per audio second, so OpenRouter
        // returns a real `cost` alongside zero token counts. Billing off tokens
        // alone records nothing — the exact shape of the original bug.
        configService.get.mockReturnValue({ audio: directConfig({ costPerMinute: 0 }) });
        stubDirect({ text: "spoken words", usage: { seconds: 30, input_tokens: 0, output_tokens: 0, cost: 0.0001 } });
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        expect(recordTokenUsage).toHaveBeenCalledTimes(1);
        const [recorded] = recordTokenUsage.mock.calls[0];
        expect(recorded.costOverride).toBeCloseTo(0.0001, 12);
        expect(recorded.tokens).toEqual({ input: 0, output: 0 });
        expect(recorded.applyMinimum).toBe(false);
      });

      it("prefers the provider's own cost over the per-minute clock", async () => {
        // 12.5s at 0.6/min would be 0.125 — an estimate the provider just
        // superseded with the figure it actually charged.
        configService.get.mockReturnValue({ audio: directConfig({ costPerMinute: 0.6 }) });
        stubDirect({ text: "ok", usage: { seconds: 12.5, input_tokens: 0, output_tokens: 0, cost: 0.002 } });
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        const [recorded] = recordTokenUsage.mock.calls[0];
        expect(recorded.costOverride).toBeCloseTo(0.002, 12);
      });

      it("prefers the provider's own cost over the configured token rates", async () => {
        // 1M in @ 0.1 + 1M out @ 0.4 would be 0.5 by the token clock.
        configService.get.mockReturnValue({
          audio: directConfig({ inputCostPer1MTokens: 0.1, outputCostPer1MTokens: 0.4 }),
        });
        stubDirect({
          text: "ok",
          usage: { seconds: 5, input_tokens: 1_000_000, output_tokens: 1_000_000, cost: 0.007 },
        });
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        const [recorded] = recordTokenUsage.mock.calls[0];
        expect(recorded.costOverride).toBeCloseTo(0.007, 12);
        // The real token counts still land on the row — only the PRICE comes
        // from the provider.
        expect(recorded.tokens).toEqual({ input: 1_000_000, output: 1_000_000 });
      });

      it("does not warn about unbilled transcription when the engine reports its own cost", async () => {
        const warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        configService.get.mockReturnValue({ audio: directConfig() });
        stubDirect({ text: "ok", usage: { seconds: 5, input_tokens: 0, output_tokens: 0, cost: 0.0001 } });
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        expect(warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("audio-billing"))).toHaveLength(0);
        warnSpy.mockRestore();
      });

      it("records the tokens an endpoint reports without a cost, priced by the configured rates", async () => {
        // OpenAI's own /audio/transcriptions reports `usage: {type: "tokens", ...}`
        // with no `cost`, so the token clock is still the right one there.
        configService.get.mockReturnValue({
          audio: directConfig({ directFormat: undefined, inputCostPer1MTokens: 0.1, outputCostPer1MTokens: 0.4 }),
        });
        stubDirect({ text: "ok", usage: { type: "tokens", input_tokens: 1_000_000, output_tokens: 1_000_000 } });
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        const [recorded] = recordTokenUsage.mock.calls[0];
        expect(recorded.costOverride).toBeCloseTo(0.5, 10);
      });

      it("ignores a malformed usage block and falls back to the per-minute clock", async () => {
        configService.get.mockReturnValue({ audio: directConfig({ costPerMinute: 0.6 }) });
        // Strings, not numbers — a shape change upstream must not poison billing.
        stubDirect({ text: "ok", usage: { input_tokens: "83", output_tokens: null, cost: "0.000508" } });
        const billed = await buildServiceWithRecorder();

        const result = await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        expect(result.tokenUsage).toEqual({ input: 0, output: 0 });
        expect(result.providerCost).toBeUndefined();
        // Falls all the way back to duration: 12.5s at 0.6/min.
        const [recorded] = recordTokenUsage.mock.calls[0];
        expect(recorded.costOverride).toBeCloseTo((12.5 / 60) * 0.6, 10);
      });

      // A different upstream provider may serve any given request (OpenRouter
      // routes whisper-large-v3-turbo between DeepInfra and Groq, and nothing in
      // the response says which), and it may report far less than OpenRouter's
      // full block. The manual clocks must take whatever IS reported.
      it("prices the duration fallback from the provider's own seconds when it reports no cost", async () => {
        configService.get.mockReturnValue({ audio: directConfig({ costPerMinute: 0.6 }) });
        // OpenAI's shape: a duration, no cost, no tokens. Its seconds (30) is
        // what the provider billed; our transcode measured 12.5.
        stubDirect({ text: "ok", usage: { type: "duration", seconds: 30 } });
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        const [recorded] = recordTokenUsage.mock.calls[0];
        expect(recorded.costOverride).toBeCloseTo((30 / 60) * 0.6, 10);
      });

      it("falls back to the locally measured duration when the provider reports no seconds either", async () => {
        configService.get.mockReturnValue({ audio: directConfig({ costPerMinute: 0.6 }) });
        stubDirect({ text: "ok" }); // no usage block at all
        const billed = await buildServiceWithRecorder();

        await billed.call({
          audioPath: "/tmp/x.wav",
          prompt: "p",
          relationshipId: "session-1",
          relationshipType: "Session",
        });

        const [recorded] = recordTokenUsage.mock.calls[0];
        // ffmpeg's 12.5s, since the provider offered nothing to bill from.
        expect(recorded.costOverride).toBeCloseTo((12.5 / 60) * 0.6, 10);
      });

      it("keeps audioSeconds as the locally measured duration regardless of what the provider reports", async () => {
        configService.get.mockReturnValue({ audio: directConfig() });
        stubDirect({ text: "ok", usage: { seconds: 30, cost: 0.001 } });
        const billed = await buildServiceWithRecorder();

        const result = await billed.call({ audioPath: "/tmp/x.wav", prompt: "p" });

        // The published contract is "duration of the audio actually sent".
        expect(result.audioSeconds).toBe(12.5);
        expect(result.providerSeconds).toBe(30);
      });

      it("does not bill a failed call for the cost of a request that never returned", async () => {
        configService.get.mockReturnValue({ audio: directConfig({ costPerMinute: 0.6 }) });
        const fetchMock = vi.fn().mockResolvedValue({
          ok: false,
          status: 500,
          text: () => Promise.resolve("upstream exploded"),
        } as unknown as Response);
        vi.stubGlobal("fetch", fetchMock);
        const billed = await buildServiceWithRecorder();
        // A 500 is retryable: the single link is retried after 1 s and 2 s.
        useFakeTimersWithInMemoryAudio();

        const pending = expect(
          billed.call({
            audioPath: "/tmp/x.wav",
            prompt: "p",
            relationshipId: "session-1",
            relationshipType: "Session",
          }),
        ).rejects.toThrow("Audio LLM service error: upstream exploded");
        await vi.runAllTimersAsync();
        await pending;
        vi.useRealTimers();
        vi.restoreAllMocks();

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(recordTokenUsage).not.toHaveBeenCalled();
      });
    });
  });

  // ─────────────── Diarization (AUDIO_*_DIARIZE tier) ───────────────
  //
  // A second, independent audio tier: `ai.audioDiarize`. The Discord
  // transcription tier (`ai.audio`, whisper-large-v3-turbo) must stay untouched,
  // so every assertion here reads the DIARIZE block's model / URL / options.
  describe("diarize (audioDiarize tier)", () => {
    let recordTokenUsage: Mock;
    let fetchMock: Mock;

    const buildDiarizeConfig = (overrides: Partial<Record<string, unknown>> = {}) => ({
      ...buildAudioConfig(),
      model: "microsoft/mai-transcribe-2",
      directUrl: "https://stt.test/v1/audio/transcriptions",
      providerOptions: { azure: { diarization: { enabled: true } } },
      costPerMinute: 0.00167,
      ...overrides,
    });

    const buildServiceWithRecorder = async (): Promise<AudioLLMService> => {
      const moduleRef: TestingModule = await Test.createTestingModule({
        providers: [
          AudioLLMService,
          { provide: ConfigService, useValue: configService },
          { provide: ModelService, useValue: modelService },
          { provide: LLMCallDumper, useValue: dumper },
          { provide: TOKEN_USAGE_RECORDER, useValue: { recordTokenUsage } },
        ],
      }).compile();
      return moduleRef.get(AudioLLMService);
    };

    beforeEach(() => {
      recordTokenUsage = vi.fn().mockResolvedValue(undefined);
      configService.get.mockReturnValue({ audio: buildAudioConfig(), audioDiarize: buildDiarizeConfig() });
      fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          Promise.resolve({
            text: "hello there",
            language: "en",
            duration: 630,
            segments: [
              { id: 0, start: 5, end: 10.4, text: "hello", speaker: 0 },
              { id: 1, start: 12.2, end: 12.5, text: "there", speaker: 1 },
              { id: 2, start: 13, end: 14, text: "no speaker" },
            ],
            usage: { seconds: 630, cost: 0.0175 },
          }),
      } as unknown as Response);
      vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("POSTs verbose_json + segment timestamps + provider options from the DIARIZE tier, without transcoding", async () => {
      const billed = await buildServiceWithRecorder();

      const result = await billed.diarize({ audioPath: tmpMp3 });

      expect(mockedTranscodeForDirect).not.toHaveBeenCalled();
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://stt.test/v1/audio/transcriptions");
      const body = JSON.parse(init.body as string);
      expect(body).toMatchObject({
        model: "microsoft/mai-transcribe-2",
        input_audio: { format: "mp3" },
        response_format: "verbose_json",
        timestamp_granularities: ["segment", "word"],
        provider: { options: { azure: { diarization: { enabled: true } } } },
      });
      expect(body.input_audio.data).toBe(Buffer.from("fake-mp3-bytes").toString("base64"));
      expect(result.segments).toEqual([
        { start: 5, end: 10.4, text: "hello", speaker: 0 },
        { start: 12.2, end: 12.5, text: "there", speaker: 1 },
        { start: 13, end: 14, text: "no speaker", speaker: -1 },
      ]);
      expect(result.language).toBe("en");
      expect(result.audioSeconds).toBe(630);
      expect(result.providerCost).toBe(0.0175);
    });

    it("rebuilds segment spans from the words when the provider zeroes every segment", async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          Promise.resolve({
            text: "hello there again",
            duration: 20,
            segments: [
              { id: 0, start: 0, end: 0, text: "hello there", speaker: 0 },
              { id: 1, start: 0, end: 0, text: "again", speaker: 1 },
            ],
            words: [
              { word: "hello", start: 1.0, end: 1.4, speaker: 0 },
              { word: "there", start: 1.5, end: 1.9, speaker: 0 },
              { word: "again", start: 5.0, end: 5.6, speaker: 1 },
            ],
            usage: { seconds: 20, cost: 0.001 },
          }),
      } as unknown as Response);
      const billed = await buildServiceWithRecorder();

      const result = await billed.diarize({ audioPath: tmpMp3 });

      expect(result.segments).toEqual([
        { start: 1.0, end: 1.9, text: "hello there", speaker: 0 },
        { start: 5.0, end: 5.6, text: "again", speaker: 1 },
      ]);
    });

    it("throws naming AUDIO_MODEL_DIARIZE when the diarize tier has no model", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig(),
        audioDiarize: buildDiarizeConfig({ model: "", directUrl: "https://x", providerOptions: {} }),
      });
      const billed = await buildServiceWithRecorder();

      await expect(billed.diarize({ audioPath: tmpMp3 })).rejects.toThrow(/AUDIO_MODEL_DIARIZE/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("throws naming AUDIO_DIRECT_URL when the diarize tier has no direct endpoint", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig(),
        audioDiarize: buildDiarizeConfig({ model: "m", directUrl: undefined, providerOptions: {} }),
      });
      const billed = await buildServiceWithRecorder();

      await expect(billed.diarize({ audioPath: tmpMp3 })).rejects.toThrow(/AUDIO_DIRECT_URL/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("bills the diarization from usage.cost against the caller's entity with tokenUsageType", async () => {
      const billed = await buildServiceWithRecorder();

      await billed.diarize({
        audioPath: tmpMp3,
        relationshipId: "sess-1",
        relationshipType: "sessions",
        tokenUsageType: "diarization",
      });

      expect(recordTokenUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          costOverride: 0.0175,
          type: "diarization",
          relationshipId: "sess-1",
          model: "microsoft/mai-transcribe-2",
          applyMinimum: false,
        }),
      );
    });

    it("passes usageId to the recorder as the record id", async () => {
      const billed = await buildServiceWithRecorder();

      await billed.diarize({
        audioPath: tmpMp3,
        relationshipId: "sess-1",
        relationshipType: "sessions",
        usageId: "u2",
      });

      expect(recordTokenUsage).toHaveBeenCalledWith(expect.objectContaining({ id: "u2" }));
    });

    it("sends no id key when usageId is absent", async () => {
      const billed = await buildServiceWithRecorder();

      await billed.diarize({ audioPath: tmpMp3, relationshipId: "sess-1", relationshipType: "sessions" });

      const [recorded] = recordTokenUsage.mock.calls[0];
      expect(recorded).not.toHaveProperty("id");
    });

    it("wraps a non-2xx response with the canonical prefix and records no usage", async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":"large audio"}'),
        headers: { get: () => null },
      } as unknown as Response);
      const billed = await buildServiceWithRecorder();

      await expect(
        billed.diarize({ audioPath: tmpMp3, relationshipId: "s", relationshipType: "sessions" }),
      ).rejects.toThrow(/^Audio LLM service error: \{"error":"large audio"\}$/);
      expect(recordTokenUsage).not.toHaveBeenCalled();
    });
  });

  // ─────────────── Connection chain (runAiChain) ───────────────

  describe("connection chain", () => {
    let recordTokenUsage: Mock;
    let fetchMock: Mock;

    const buildServiceWithRecorder = async (): Promise<AudioLLMService> => {
      const moduleRef: TestingModule = await Test.createTestingModule({
        providers: [
          AudioLLMService,
          { provide: ConfigService, useValue: configService },
          { provide: ModelService, useValue: modelService },
          { provide: LLMCallDumper, useValue: dumper },
          { provide: TOKEN_USAGE_RECORDER, useValue: { recordTokenUsage } },
        ],
      }).compile();
      return moduleRef.get(AudioLLMService);
    };

    const adminLink = (overrides: Partial<ResolvedAiCandidate> = {}): ResolvedAiCandidate => ({
      source: "db",
      connectionId: "conn-admin",
      connectionType: "audio",
      provider: "openrouter",
      apiKey: "admin-key",
      model: "admin/whisper",
      url: "",
      inputCostPer1MTokens: 2,
      outputCostPer1MTokens: 8,
      ...overrides,
    });

    const okJson = (body: unknown) =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
      }) as unknown as Response;

    const failing = (status: number, body: string) =>
      ({ ok: false, status, text: () => Promise.resolve(body), headers: { get: () => null } }) as unknown as Response;

    const attributed = { relationshipId: "session-1", relationshipType: "Session" };

    beforeEach(() => {
      recordTokenUsage = vi.fn().mockResolvedValue(undefined);
      fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it(".env only: identical request and usage record to today", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
          directFormat: "json",
          directProvider: "Together",
          apiKey: "or-key",
          model: "openai/whisper-large-v3",
          inputCostPer1MTokens: 0.1,
          outputCostPer1MTokens: 0.4,
        }),
      });
      mockedTranscodeForDirect.mockResolvedValueOnce({
        path: tmpWav,
        durationSeconds: 5,
        cleanup: vi.fn().mockResolvedValue(undefined),
      });
      fetchMock.mockResolvedValue(okJson({ text: "spoken words", usage: { input_tokens: 100, output_tokens: 20 } }));
      const billed = await buildServiceWithRecorder();

      await billed.call({ audioPath: "/tmp/stem.ogg", prompt: "p", ...attributed });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ Authorization: "Bearer or-key", "Content-Type": "application/json" });
      expect(JSON.parse(init.body as string)).toEqual({
        model: "openai/whisper-large-v3",
        input_audio: { data: Buffer.from("fake-wav-bytes").toString("base64"), format: "wav" },
        provider: { order: ["Together"], allow_fallbacks: false },
      });
      expect(recordTokenUsage).toHaveBeenCalledTimes(1);
      expect(recordTokenUsage.mock.calls[0][0]).toEqual({
        tokens: { input: 100, output: 20 },
        type: "transcription",
        relationshipId: "session-1",
        relationshipType: "Session",
        costOverride: (100 * 0.1 + 20 * 0.4) / 1_000_000,
        applyMinimum: false,
        model: "openai/whisper-large-v3",
        provider: "openrouter",
      });
    });

    it("admin link with directUrl: direct engine to that URL, priced at that link's rates", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
      const link = adminLink({ directUrl: "https://admin.test/v1/audio/transcriptions", language: "it" });
      modelService.getCandidatesForType.mockReturnValue([link]);
      fetchMock.mockResolvedValue(okJson({ text: "ciao", usage: { input_tokens: 1000, output_tokens: 500 } }));
      const billed = await buildServiceWithRecorder();

      await billed.call({ audioPath: "/tmp/stem.ogg", prompt: "p", ...attributed });

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://admin.test/v1/audio/transcriptions");
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer admin-key");
      expect((init.body as FormData).get("model")).toBe("admin/whisper");
      expect((init.body as FormData).get("language")).toBe("it");
      expect(modelService.buildChatModelForCandidate).not.toHaveBeenCalled();
      expect(recordTokenUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          costOverride: (1000 * 2 + 500 * 8) / 1_000_000,
          model: "admin/whisper",
          provider: "openrouter",
        }),
      );
    });

    it("chat link served: buildChatModelForCandidate called with that link", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
      const link = adminLink({ model: "google/gemini-2.5-flash" });
      modelService.getCandidatesForType.mockReturnValue([link]);
      const invoke = vi
        .fn()
        .mockResolvedValue({ content: "hi", usage_metadata: { input_tokens: 1, output_tokens: 1 } });
      modelService.buildChatModelForCandidate.mockReturnValue({ invoke });

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p", temperature: 0.3 });

      expect(modelService.buildChatModelForCandidate).toHaveBeenCalledWith(link, {
        temperature: 0.3,
        purpose: "audio",
        timeoutMs: 600000,
      });
      expect(invoke.mock.calls[0][1]).toEqual({ signal: expect.any(AbortSignal) });
      expect(dumper.startSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: "google/gemini-2.5-flash", provider: "openrouter" }),
      );
    });

    it("chain of a direct-JSON link that fails and a chat link: wav for link 1, mp3 for link 2, both deleted", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ directUrl: undefined }) });
      const direct = adminLink({
        connectionId: "conn-direct",
        directUrl: "https://stt.test/v1/audio/transcriptions",
        directFormat: "json",
      });
      const chat = adminLink({ connectionId: "conn-chat", model: "google/gemini-2.5-flash" });
      modelService.getCandidatesForType.mockReturnValue([direct, chat]);
      const wavCleanup = vi.fn().mockResolvedValue(undefined);
      const mp3Cleanup = vi.fn().mockResolvedValue(undefined);
      mockedTranscodeForDirect
        .mockResolvedValueOnce({ path: tmpWav, durationSeconds: 5, cleanup: wavCleanup })
        .mockResolvedValueOnce({ path: tmpMp3, durationSeconds: 5, cleanup: mp3Cleanup });
      fetchMock.mockResolvedValue(failing(503, "busy"));
      const invoke = vi
        .fn()
        .mockResolvedValue({ content: "hi", usage_metadata: { input_tokens: 1, output_tokens: 1 } });
      modelService.buildChatModelForCandidate.mockReturnValue({ invoke });

      const result = await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      expect(result.text).toBe("hi");
      expect(mockedTranscodeForDirect).toHaveBeenCalledTimes(2);
      expect(mockedTranscodeForDirect.mock.calls[0][1]).toMatchObject({ outputFormat: "wav" });
      expect(mockedTranscodeForDirect.mock.calls[1][1]).toMatchObject({ outputFormat: "mp3" });
      expect(modelService.buildChatModelForCandidate).toHaveBeenCalledWith(chat, expect.any(Object));
      expect(wavCleanup).toHaveBeenCalled();
      expect(mp3Cleanup).toHaveBeenCalled();
      // 503 is retryable: the failing link is cooled down, the serving one is not.
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledTimes(1);
      expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(direct);
    });

    it("transcodes once per format even when a link is retried", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({ directUrl: "https://stt.test/v1/audio/transcriptions", model: "whisper-1" }),
      });
      fetchMock.mockResolvedValueOnce(failing(503, "busy")).mockResolvedValueOnce(okJson({ text: "ok" }));
      useFakeTimersWithInMemoryAudio();

      const pending = service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result.text).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mockedTranscodeForDirect).toHaveBeenCalledTimes(1);
    });

    it(".env direct link with no API key: still called, as today", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({
          directUrl: "http://whisper.local/v1/audio/transcriptions",
          provider: "",
          apiKey: "",
          model: "whisper-1",
        }),
      });
      fetchMock.mockResolvedValue(okJson({ text: "ok" }));

      const result = await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      expect(result.text).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe("Bearer ");
    });

    it("usable: a chat link needs provider and model, a direct link only a model", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig() });
      modelService.buildChatModelForCandidate.mockReturnValue({
        invoke: vi.fn().mockResolvedValue({ content: "hi", usage_metadata: {} }),
      });

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      const usable = modelService.getCandidatesForType.mock.calls[0][1] as (c: ResolvedAiCandidate) => boolean;
      expect(modelService.getCandidatesForType.mock.calls[0][0]).toBe("audio");
      expect(usable(adminLink())).toBe(true);
      expect(usable(adminLink({ provider: "" }))).toBe(false);
      expect(usable(adminLink({ model: "" }))).toBe(false);
      expect(usable(adminLink({ provider: "", apiKey: "", directUrl: "https://x" }))).toBe(true);
      expect(usable(adminLink({ model: "", directUrl: "https://x" }))).toBe(false);
    });

    it("no usable link: throws with the canonical prefix, no ffmpeg, no network", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ provider: "", model: "" }) });

      await expect(service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" })).rejects.toThrow(
        "Audio LLM service error: No usable audio AI connection configured",
      );
      expect(mockedTranscodeForDirect).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("ffmpeg fails: error thrown, next link not called, nothing cooled", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig() });
      modelService.getCandidatesForType.mockReturnValue([
        adminLink({ connectionId: "a", directUrl: "https://a.test" }),
        adminLink({ connectionId: "b", directUrl: "https://b.test" }),
      ]);
      mockedTranscodeForDirect.mockRejectedValueOnce(new Error("ffmpeg exited 1: bad codec"));

      await expect(service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" })).rejects.toThrow(
        "Audio LLM service error: ffmpeg failed: ffmpeg exited 1: bad codec",
      );
      expect(mockedTranscodeForDirect).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("all attempts failed: message starts with the prefix and carries the runner's error as cause", async () => {
      configService.get.mockReturnValue({
        audio: buildAudioConfig({ directUrl: "https://stt.test/v1/audio/transcriptions", model: "whisper-1" }),
      });
      fetchMock.mockResolvedValue(failing(503, "x".repeat(2000)));
      useFakeTimersWithInMemoryAudio();

      const pending = service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" }).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const error = (await pending) as Error & { cause?: { name?: string; details?: { detail: string } } };

      expect(error.message.startsWith("Audio LLM service error: ")).toBe(true);
      expect(error.message.length).toBeLessThanOrEqual("Audio LLM service error: ".length + 500);
      expect(error.cause?.name).toBe("AiCallError");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("last attempt timed out: prefix + detail, link never cooled down", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ requestTimeoutMs: 1000 }) });
      const invoke = vi.fn(() => new Promise(() => undefined));
      modelService.buildChatModelForCandidate.mockReturnValue({ invoke });
      useFakeTimersWithInMemoryAudio();

      const pending = service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" }).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const error = (await pending) as Error;

      expect(error.message).toBe("Audio LLM service error: timed out after 1000 ms");
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
    });

    it("falls back to 600 000 ms when the audio tier carries no requestTimeoutMs", async () => {
      configService.get.mockReturnValue({ audio: buildAudioConfig({ requestTimeoutMs: undefined }) });
      modelService.buildChatModelForCandidate.mockReturnValue({
        invoke: vi.fn().mockResolvedValue({ content: "hi", usage_metadata: {} }),
      });

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      expect(modelService.buildChatModelForCandidate.mock.calls[0][1]).toMatchObject({ timeoutMs: 600000 });
    });

    it("logs the opening audio-call line once per attempt with the serving connection", async () => {
      const logSpy = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
      configService.get.mockReturnValue({ audio: buildAudioConfig() });
      modelService.getCandidatesForType.mockReturnValue([
        adminLink({ connectionId: "a", directUrl: "https://a.test" }),
        adminLink({ connectionId: "b", directUrl: "https://b.test" }),
      ]);
      fetchMock.mockResolvedValueOnce(failing(400, "bad")).mockResolvedValueOnce(okJson({ text: "ok" }));

      await service.call({ audioPath: "/tmp/stem.ogg", prompt: "p" });

      const opening = logSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith("audio-call: connection="));
      expect(opening).toHaveLength(2);
      expect(opening[0]).toContain("connection=a branch=direct");
      expect(opening[1]).toContain("connection=b branch=direct");
      logSpy.mockRestore();
    });

    it("two unbilled direct connections: one warning per connection", async () => {
      const warnSpy = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      configService.get.mockReturnValue({ audio: buildAudioConfig() });
      fetchMock.mockImplementation(() => Promise.resolve(okJson({ text: "ok" })));
      const billed = await buildServiceWithRecorder();

      for (const id of ["conn-a", "conn-b", "conn-a", "conn-b"]) {
        modelService.getCandidatesForType.mockReturnValue([
          adminLink({ connectionId: id, directUrl: `https://${id}.test`, inputCostPer1MTokens: 0 }),
        ]);
        await billed.call({ audioPath: "/tmp/stem.ogg", prompt: "p", ...attributed });
      }

      const warnings = warnSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("audio-billing"));
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain("connection conn-a");
      expect(warnings[1]).toContain("connection conn-b");
      expect(recordTokenUsage).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    describe("diarize", () => {
      const diarizeTier = (overrides: Partial<Record<string, unknown>> = {}) => ({
        ...buildAudioConfig(),
        model: "microsoft/mai-transcribe-2",
        directUrl: "https://stt.test/v1/audio/transcriptions",
        providerOptions: {},
        requestTimeoutMs: 1000,
        ...overrides,
      });

      it("walks the one .env diarize link, never the resolved audio chain", async () => {
        configService.get.mockReturnValue({ audio: buildAudioConfig(), audioDiarize: diarizeTier() });
        fetchMock.mockResolvedValue(okJson({ text: "hi", segments: [] }));

        await service.diarize({ audioPath: tmpMp3 });

        expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
        expect(dumper.startSession).toHaveBeenCalledWith(
          expect.objectContaining({ model: "microsoft/mai-transcribe-2" }),
        );
      });

      it("diarize timeout: not retried; transcription link not cooled down", async () => {
        configService.get.mockReturnValue({ audio: buildAudioConfig(), audioDiarize: diarizeTier() });
        fetchMock.mockImplementation(() => new Promise(() => undefined));
        useFakeTimersWithInMemoryAudio();

        const pending = service.diarize({ audioPath: tmpMp3 }).catch((e: unknown) => e);
        await vi.runAllTimersAsync();
        const error = (await pending) as Error;

        expect(error.message).toBe("Audio LLM service error: timed out after 1000 ms");
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(modelService.notifyCandidateFailure).not.toHaveBeenCalled();
      });

      it("retries a 503 on the diarize link", async () => {
        configService.get.mockReturnValue({ audio: buildAudioConfig(), audioDiarize: diarizeTier() });
        fetchMock.mockResolvedValueOnce(failing(503, "busy")).mockResolvedValueOnce(okJson({ text: "hi" }));
        useFakeTimersWithInMemoryAudio();

        const pending = service.diarize({ audioPath: tmpMp3 });
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(result.text).toBe("hi");
        expect(fetchMock).toHaveBeenCalledTimes(2);
        // Cooling "env:audioDiarize" is harmless: no resolved chain contains it.
        expect(modelService.notifyCandidateFailure).toHaveBeenCalledWith(
          expect.objectContaining({ connectionId: "env:audioDiarize" }),
        );
      });
    });

    describe("MOCK_AI", () => {
      it("call returns the mock transcription with no ffmpeg, no network and no record", async () => {
        configService.get.mockReturnValue({ mock: true, audio: buildAudioConfig() });
        const billed = await buildServiceWithRecorder();

        const result = await billed.call({ audioPath: "/tmp/stem.ogg", prompt: "p", ...attributed });

        expect(result).toEqual({ text: "mock transcription", tokenUsage: { input: 0, output: 0 }, audioSeconds: 0 });
        expect(mockedTranscodeForDirect).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(modelService.getCandidatesForType).not.toHaveBeenCalled();
        expect(recordTokenUsage).not.toHaveBeenCalled();
      });

      it("diarize returns one placeholder segment even with no AUDIO_DIRECT_URL", async () => {
        configService.get.mockReturnValue({
          mock: true,
          audio: buildAudioConfig(),
          audioDiarize: { ...buildAudioConfig(), directUrl: undefined, model: "", providerOptions: {} },
        });
        const billed = await buildServiceWithRecorder();

        const result = await billed.diarize({ audioPath: tmpMp3, ...attributed });

        expect(result).toEqual({
          text: "mock transcription",
          segments: [{ start: 0, end: 1, text: "mock transcription", speaker: 0 }],
          tokenUsage: { input: 0, output: 0 },
          audioSeconds: 0,
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(recordTokenUsage).not.toHaveBeenCalled();
      });
    });
  });
});

/**
 * AI Configuration Environment Variables (Security Hardening 2026-06-19)
 *
 * ASSISTANT_DUMP_LLM_REDACT
 *   "true" | "false" (default: unset = off)
 *   When "true", LLM dump files have user prompts, history content,
 *   and consent-related system prompts replaced with "[REDACTED]".
 *   Production deployments should set this to "true".
 *
 * ASSISTANT_DUMP_LLM_KEEP_FIELDS
 *   Comma-separated dot-paths to preserve despite redaction.
 *   Example: "metadata.gameId,metadata.roundId"
 *
 * AI_URL_ALLOWLIST
 *   Comma-separated hostnames that AI_URL is allowed to point at.
 *   Subdomains are allowed (e.g. "openai.com" permits "api.openai.com").
 *   If unset, any HTTPS hostname is permitted.
 */

/**
 * LangSmith tracing (developer observability)
 *
 * LangSmith traces every LLM call as a structured run tree — the LangChain /
 * LangGraph path (call / extractViaTool / the tool loop, and the whole game-play
 * StateGraph) is traced natively, and the Vercel AI SDK streaming path (narrate
 * and structured streaming) is traced via `wrapAISDK` in `llm.service.ts`. All of
 * it is gated entirely by env vars — set none and there is zero tracing and zero
 * overhead.
 *
 * LANGSMITH_TRACING        "true" to enable (legacy alias: LANGCHAIN_TRACING_V2)
 * LANGSMITH_API_KEY        LangSmith API key (legacy alias: LANGCHAIN_API_KEY)
 * LANGSMITH_PROJECT        Project name to group traces (legacy alias: LANGCHAIN_PROJECT)
 * LANGSMITH_ENDPOINT       Region/self-hosted base URL (legacy alias: LANGCHAIN_ENDPOINT).
 *                          EU: "https://eu.api.smith.langchain.com". Default is the US
 *                          endpoint. The API key MUST belong to a workspace in the same
 *                          region as the endpoint, or traces are rejected (403).
 *
 * Per-call `metadata` (nodeName, agentName, …) forwarded in `LLMService` appears
 * on each run for filtering. This is a dev/debug tool, distinct from the in-app
 * websocket telemetry (live play UI) and the persisted Neo4j TokenUsage (cost).
 */

/**
 * Configuration for a single AI text-generation model tier.
 * Shared shape for the `ai` (normal), `aiLite`, and `aiLarge` blocks.
 */
export interface AiTierConfig {
  provider: string;
  apiKey: string;
  model: string;
  url: string;
  region?: string;
  secret?: string;
  instance?: string;
  /**
   * IGNORED by the azure chat branch (`ModelService.buildChatModel`'s `case
   * "azure"`) — that branch speaks the GA v1 Responses surface, which is
   * IMPLICITLY versioned, so no `api-version` is ever sent. Still read by
   * azure EMBEDDINGS (`AzureOpenAIEmbeddings`) and the TRANSCRIBER
   * (`AzureOpenAI` SDK client), which are unaffected by the Responses move.
   */
  apiVersion?: string;
  inputCostPer1MTokens: number;
  outputCostPer1MTokens: number;
  /**
   * Optional discounted rate for cached (cache-read) input tokens, which providers
   * report as a SUBSET of the input tokens. When unset, cached tokens are billed at
   * `inputCostPer1MTokens` (no discount). Set via AI_CACHED_INPUT_COST_PER_1M_TOKENS.
   */
  cachedInputCostPer1MTokens?: number;
  maxOutputTokens?: number;
  /**
   * Default `reasoning_effort` for this tier, used when a call does not pass its
   * own. Unset means nothing is sent and the provider default applies. Set per
   * tier via `AI_REASONING_EFFORT{suffix}`. Mirrors `vision.reasoningEffort`.
   */
  reasoningEffort?: string;
  /**
   * OpenRouter only: whether `region` (sent as `provider.order`) permits routing
   * to other providers on failure/load. `true` (default) makes the pin a mere
   * preference — OpenRouter may reroute to ANY provider, including ones with
   * mandatory output moderation (e.g. Alibaba) that abort explicit content
   * mid-stream. `false` makes `region` a hard pin: the request fails loudly
   * rather than silently rerouting. Set per tier via `AI_ALLOW_FALLBACKS{suffix}`.
   */
  allowFallbacks?: boolean;
  /**
   * Leave `temperature` out of every request for this tier. For endpoints that
   * do not accept it: OpenRouter sends `require_parameters: true` with a pin, so
   * an unsupported `temperature` filters out every endpoint (404). Per-MODEL, so
   * it inherits like `region`. Set per tier via `AI_OMIT_TEMPERATURE{suffix}=true`.
   */
  omitTemperature?: boolean;
  /** Base64-encoded GCP service account JSON for Google Vertex AI */
  googleCredentialsBase64?: string;
}

/**
 * Configuration for one audio-transcription tier.
 *
 * Shared shape for the `audio` block (the `AUDIO_*` transcription tier
 * `AudioLLMService.call` uses) and `audioDiarize` (the `AUDIO_*_DIARIZE`
 * speaker-diarization tier `AudioLLMService.diarize` uses). Mirrors
 * {@link AiTierConfig}, whose `AI_*_LITE` / `AI_*_LARGE` inheritance rules
 * `buildAudioTier` copies field for field.
 */
export interface AudioTierConfig {
  provider: string;
  apiKey: string;
  model: string;
  url: string;
  region?: string;
  secret?: string;
  instance?: string;
  apiVersion?: string;
  inputCostPer1MTokens: number;
  outputCostPer1MTokens: number;
  /**
   * Price of one minute of transcribed audio, in the same currency as the
   * per-token rates. Set via AUDIO_COST_PER_MINUTE.
   *
   * LAST of the three pricing clocks in `AudioLLMService.persistUsage`, and a
   * pure estimate: it applies only when the engine reports neither a
   * `usage.cost` of its own nor any token counts. Endpoints that DO report
   * usage (OpenRouter's `/audio/transcriptions` returns
   * `{seconds, input_tokens, output_tokens, cost}`) are billed on their own
   * figures and ignore this rate entirely.
   *
   * Still worth setting on any `directUrl` deployment. A self-hosted Whisper
   * or an endpoint that drops its usage block reports nothing billable, and
   * under the zero-token rule that records NO usage row at all - which is how
   * transcription silently became free work. With a rate here the cost falls
   * back to measured audio duration, so the choice of engine never decides
   * whether the work is billed.
   *
   * Leave unset (or 0) only if you accept that an engine reporting no usage
   * bills nothing; AudioLLMService warns loudly in that case.
   */
  costPerMinute?: number;
  /** Base64-encoded GCP service account JSON for Google Vertex AI */
  googleCredentialsBase64?: string;
  /**
   * Full URL of an OpenAI-style /audio/transcriptions endpoint. When set,
   * AudioLLMService POSTs a multipart request here (using `apiKey` as Bearer
   * auth and `model` / `language` from this same audio config). When unset
   * or empty, the chat-LLM path is used instead (via ModelService.getAudioLLM).
   * No provider whitelist — any OpenAI-compatible STT endpoint works.
   */
  directUrl?: string;
  /** ISO-639-1 hint passed to /audio/transcriptions. Ignored in chat mode. */
  language?: string;
  /**
   * Request format for the direct (`directUrl`) endpoint:
   *   - "multipart" (default) — OpenAI / self-hosted Whisper multipart form-data.
   *   - "json" — OpenRouter-style JSON body with base64 `input_audio`.
   * Set via AUDIO_DIRECT_FORMAT. Ignored in chat mode.
   */
  directFormat?: string;
  /**
   * Optional provider to pin for the JSON direct endpoint, sent as
   * `provider.order` with `allow_fallbacks: false`. Lets you route around a
   * dead provider (e.g. OpenRouter's Groq `whisper-large-v3` endpoint 400s
   * everything — pin "Together" instead). Set via AUDIO_DIRECT_PROVIDER.
   */
  directProvider?: string;
  /**
   * Per-attempt timeout of one transcription request, in milliseconds. Driven
   * by AUDIO_REQUEST_TIMEOUT_MS (default 600000), shared by both audio tiers.
   * Optional so hand-built configs keep compiling; AudioLLMService falls back to
   * 600000 when it is missing.
   */
  requestTimeoutMs?: number;
}

/**
 * Diarization tier — resolved from `AUDIO_*_DIARIZE`, inheriting field by field
 * from `AUDIO_*` exactly as `AI_*_LITE` inherits from `AI_*` (see buildAudioTier).
 * `providerOptions` is the passthrough block sent as `provider.options` on the
 * OpenRouter-style JSON request (e.g. `{"azure":{"diarization":{"enabled":true}}}`).
 */
export interface AudioDiarizeTierConfig extends AudioTierConfig {
  providerOptions: Record<string, unknown>;
}

export interface ConfigAiInterface {
  /**
   * MOCK_AI fail-closed safety gate. When `true`, the LLM/model/embedder layer
   * returns synthetic data instead of calling any provider (FakeListChatModel,
   * zero-vector embedder, mockFromZodSchema structured output). MUST NEVER be
   * `true` in production — ModelService.onModuleInit throws on
   * `ENV === "production"` to enforce this. Driven by MOCK_AI=true.
   */
  mock: boolean;
  /**
   * Per-ATTEMPT wall-clock budget for one provider request, in milliseconds.
   * Driven by AI_REQUEST_TIMEOUT_MS (default 120000).
   *
   * Without it the only bound is the OpenAI SDK's own 600s default, so a
   * provider that accepts a request and never answers freezes the caller for
   * ten minutes with no error, no log and no dump (the dump file is written on
   * close). Callers that need a different bound pass `timeout` per call.
   *
   * This is the budget for ONE attempt: the LangChain retry layer may re-issue
   * (on OpenRouter each retry escalates `allow_fallbacks`, so a stalled provider
   * is rerouted rather than waited on again). {@link requestDeadlineAttempts}
   * bounds the total.
   */
  requestTimeoutMs: number;
  /**
   * How many attempts the absolute deadline budgets for before it force-fails a
   * call, so an adapter that ignores its own timeout still settles. Driven by
   * AI_REQUEST_DEADLINE_ATTEMPTS (default 3 — matches LangChain's maxRetries: 2
   * plus the first attempt).
   */
  requestDeadlineAttempts: number;
  /**
   * How often, in milliseconds, a still-pending provider request logs a warning.
   * Driven by AI_REQUEST_WATCHDOG_MS (default 30000). A stall used to be
   * completely silent until it resolved; this makes it visible while it happens.
   * Set to 0 to disable.
   */
  requestWatchdogMs: number;
  /**
   * Minutes a failed AI connection is skipped before re-entering its fallback
   * chain (AI_CONNECTION_COOLDOWN_MINUTES, default 5).
   */
  connectionCooldownMinutes: number;
  /**
   * Host suffixes an AI_URL is allowed to point at, parsed from the
   * comma-separated AI_URL_ALLOWLIST.
   *
   * `undefined` means the var was unset/empty and NO allowlist check runs — it
   * is NOT the same as an empty array, which means "the var was set but listed
   * no usable host" and therefore rejects every URL. `validateAiUrl` relies on
   * that distinction, so keep the field optional.
   */
  urlAllowlist?: string[];
  /**
   * Developer LLM call dumping — see LLMCallDumper. Driven by
   * ASSISTANT_DUMP_LLM_{CALLS,CALLS_DIR,REDACT,KEEP_FIELDS}.
   */
  dump: {
    /** ASSISTANT_DUMP_LLM_CALLS === "1" (default false). Any other value is off. */
    enabled: boolean;
    /** Output directory, from ASSISTANT_DUMP_LLM_CALLS_DIR (default `<cwd>/.llm-dumps`). */
    dir: string;
    /**
     * Opt-in prompt redaction, ASSISTANT_DUMP_LLM_REDACT === "true"
     * (default false so local development keeps seeing full prompts).
     */
    redact: boolean;
    /**
     * Dot-paths left untouched by redaction, parsed from the comma-separated
     * ASSISTANT_DUMP_LLM_KEEP_FIELDS (default empty).
     */
    keepFields: string[];
  };
  /**
   * Mistral Document AI (OCR) on Azure AI Foundry — see DocumentAiService.
   * Driven by DOCUMENT_AI_{ENABLED,PROVIDER,API_KEY,MODEL,URL,API_VERSION,COST_PER_PAGE}.
   */
  documentAi: {
    /** Not read by DocumentAiService; kept for apps that read it. */
    enabled: boolean;
    /** Not read by DocumentAiService; kept for apps that read it. */
    provider: string;
    apiKey: string;
    model: string;
    url: string;
    apiVersion?: string;
    /**
     * € per OCR page, driven by DOCUMENT_AI_COST_PER_PAGE. OCR is billed per page and
     * returns no token counts, so `DocumentAiService.extract()` charges `pages * costPerPage`
     * as the `costOverride` when given a relationship (callers that record pages
     * themselves must not also pass one). Like every monetary value in this config it is
     * expressed in EUROS (see `config.credits.interface.ts` — "ALL monetary values here …
     * are expressed in EUROS"). 0 or unset → OCR pages are free and no usage record is
     * written for them.
     */
    costPerPage?: number;
  };
  /**
   * Decision model (yes/no, pick-one and score judgements) — see DecisionLLMService.
   * Driven by AI_DECISION_{PROVIDER,API_KEY,URL,MODEL,REGION,ALLOW_FALLBACKS,
   * INPUT_COST_PER_1M_TOKENS,CACHED_INPUT_COST_PER_1M_TOKENS}. Empty strings mean unset.
   * Never falls back to the chat block `ai`.
   */
  decision: {
    /** "openai" | "openrouter"; "" = unset. */
    provider: string;
    apiKey: string;
    /** "" = DecisionLLMService uses the provider's default endpoint. */
    url: string;
    model: string;
    /** OpenRouter only: pins routing to this provider; undefined = no pin. */
    region?: string;
    /** OpenRouter only; true unless AI_DECISION_ALLOW_FALLBACKS is exactly "false". */
    allowFallbacks: boolean;
    inputCostPer1MTokens: number;
    cachedInputCostPer1MTokens: number;
  };
  /** Normal tier — the default model. */
  ai: AiTierConfig;
  /**
   * Lite tier — cheaper/faster. Falls back field-by-field to `ai` unless it
   * declares a different provider, in which case it is standalone.
   */
  aiLite: AiTierConfig;
  /**
   * Large tier — more capable. Falls back field-by-field to `ai` unless it
   * declares a different provider, in which case it is standalone.
   */
  aiLarge: AiTierConfig;
  vision: {
    provider: string;
    apiKey: string;
    model: string;
    url: string;
    region?: string;
    secret?: string;
    instance?: string;
    apiVersion?: string;
    inputCostPer1MTokens: number;
    outputCostPer1MTokens: number;
    /** Base64-encoded GCP service account JSON for Google Vertex AI */
    googleCredentialsBase64?: string;
    /**
     * gpt-5 / o-series reasoning models only: "minimal" | "low" | "medium" | "high".
     * Lower effort → faster, fewer reasoning tokens. Passed as a raw `reasoning_effort`
     * modelKwarg (the LangChain `reasoning` object is rejected by Azure chat-completions
     * deployments). Ignored for non-reasoning models. Set via VISION_REASONING_EFFORT.
     */
    reasoningEffort?: string;
  };
  /**
   * Image GENERATION (not analysis — that is `vision`). Drives ImageLLMService,
   * which speaks two wire protocols chosen by `provider`: Venice's native
   * `POST {url}/image/generate`, and — for every other provider — an
   * OpenRouter-style chat-completions call with modalities ["image","text"].
   * Driven exclusively by IMAGE_* env vars — deliberately NO AI_* fallback:
   * image generation defines its own provider, key, endpoint and pricing.
   * This block is the final (env) link of the "image" AiConnection chain, so
   * admins can also configure it from the database like every other type.
   */
  image: {
    provider: string;
    apiKey: string;
    model: string;
    url: string;
    /**
     * Provider-surface parity with the other AI_* blocks (vision/audio), so a
     * future provider switch is a configuration change, not a config-schema
     * change. The current engine (OpenAI-compatible chat-completions with
     * image modalities) does not read them yet.
     */
    region?: string;
    instance?: string;
    apiVersion?: string;
    /** Base64-encoded GCP service account JSON for Google Vertex AI */
    googleCredentialsBase64?: string;
    inputCostPer1MTokens: number;
    outputCostPer1MTokens: number;
    /**
     * Flat price of ONE generated image (IMAGE_COST_PER_IMAGE). Providers that
     * bill per image rather than per token — Venice among them — report no
     * usage block at all, so this is the only figure that can price the call.
     * Charged as the request's cost override; 0 or unset means image generation
     * records no cost.
     */
    costPerImage?: number;

    // --- Venice `/image/generate` body defaults ----------------------------
    // Read only by the `venice` branch of ImageLLMService, and omitted from the
    // request when unset so the Venice server default applies. Driven by
    // IMAGE_NEGATIVE_PROMPT / IMAGE_WIDTH / IMAGE_HEIGHT / IMAGE_STEPS /
    // IMAGE_CFG_SCALE / IMAGE_SAFE_MODE / IMAGE_HIDE_WATERMARK / IMAGE_FORMAT.
    negativePrompt?: string;
    width?: number;
    height?: number;
    steps?: number;
    cfgScale?: number;
    safeMode?: boolean;
    hideWatermark?: boolean;
    imageFormat?: string;
  };
  /**
   * SDK-based audio transcription (OpenAI / Azure OpenAI `audio.transcriptions`).
   * Distinct from the `audio` block above (chat-LLM / OpenAI-style /audio/transcriptions
   * HTTP path used by AudioLLMService): this drives ModelService.getTranscriber() /
   * transcribeAudio() via the openai SDK. Driven by TRANSCRIBER_* env vars.
   */
  transcriber: {
    provider: string;
    apiKey: string;
    model: string;
    url?: string;
    apiVersion?: string;
  };
  /**
   * Transcription tier used by `AudioLLMService.call` — the `AUDIO_*` env
   * block, falling back field by field to `AI_*`. Distinct from `transcriber`
   * above (the openai-SDK path) and from {@link audioDiarize} below.
   */
  audio: AudioTierConfig;
  /**
   * Speaker-diarization tier used by `AudioLLMService.diarize` — the
   * `AUDIO_*_DIARIZE` env block, inheriting from `AUDIO_*` unless it names a
   * different provider. Kept separate so the Discord transcription tier can
   * stay on a cheap duration-priced model while diarization runs on one that
   * returns per-speaker segments.
   */
  audioDiarize: AudioDiarizeTierConfig;
  embedder: {
    provider: string;
    apiKey: string;
    url: string;
    model: string;
    instance?: string;
    apiVersion?: string;
    dimensions: number;
    /** GCP region for Google Vertex AI embeddings (e.g., "us-central1") */
    region?: string;
    /** Base64-encoded GCP service account JSON for Google Vertex AI */
    googleCredentialsBase64?: string;
    /**
     * € per 1M input tokens billed by the embedding provider, driven by
     * EMBEDDER_INPUT_COST_PER_1M_TOKENS. Embedding providers return vectors
     * only (no usage figures), so EmbedderService counts tokens locally and
     * charges `tokens * rate / 1_000_000` as the cost override. 0 or unset →
     * embeddings are free and no usage record is written.
     */
    inputCostPer1MTokens?: number;
    /**
     * Distributed token-bucket rate limit for the embedder. When present,
     * ModelService.getEmbedder() wraps the provider embedder in a
     * RateLimitedEmbedder backed by a Redis token bucket (shared across all
     * workers) plus a local concurrency gate. Sub-batches the input by
     * estimated tokens, honours provider 429 Retry-After, and refunds the
     * bucket on retry. Optional — when undefined, getEmbedder() returns the
     * raw provider embedder. Driven by EMBEDDER_* env vars.
     */
    rateLimit?: {
      /** Provider tokens-per-minute limit (EMBEDDER_TPM_LIMIT). */
      tpmLimit: number;
      /** Headroom subtracted from tpmLimit to absorb estimation error (EMBEDDER_TPM_SAFETY). */
      safetyTokens: number;
      /** Max estimated tokens per provider call; larger inputs are sub-batched (EMBEDDER_MAX_BATCH_TOKENS). */
      maxBatchTokens: number;
      /** Max concurrent in-flight provider calls across this process (EMBEDDER_MAX_CONCURRENT_REQUESTS). */
      maxConcurrentRequests: number;
      /** Max time to wait for bucket capacity before throwing EmbedderBucketStarvedError (EMBEDDER_MAX_WAIT_MS). */
      maxWaitMs: number;
      /** Max attempts on a 429 before giving up (EMBEDDER_MAX_ATTEMPTS). */
      maxAttempts: number;
      /** Heuristic chars→tokens divisor for the token estimate (EMBEDDER_CHARS_PER_TOKEN). */
      charsPerToken: number;
      /** Redis key suffix for the shared bucket (prefixed with the Redis queue namespace). */
      bucketKey: string;
    };
  };
}

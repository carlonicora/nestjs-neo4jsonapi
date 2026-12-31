import * as path from "path";

import { BaseConfigInterface } from "./interfaces/base.config.interface";
import { ConfigChunkQueuesInterface } from "./interfaces/config.chunk.queues.interface";
import { ConfigContentTypesInterface } from "./interfaces/config.content.types.interface";
import { ConfigJobNamesInterface } from "./interfaces/config.job.names.interface";
import { ConfigCommunityInterface } from "./interfaces/config.community.interface";
import { ConfigOperatorInterface } from "./interfaces/config.operator.interface";
import { ConfigAssistantInterface } from "./interfaces/config.assistant.interface";
import { ConfigPromptsInterface } from "./interfaces/config.prompts.interface";
import { ConfigResponderInterface } from "./interfaces/config.responder.interface";
import { ConfigSummariserInterface } from "./interfaces/config.summariser.interface";
import { AiTierConfig, AudioTierConfig } from "./interfaces/config.ai.interface";
import { ConfigS3EncryptionLabelsInterface } from "./interfaces/config.s3.interface";
import { OAuthScopeDefinition } from "../foundations/oauth/constants/oauth.scopes";

/**
 * Reads an optional numeric env var, preserving the "unset" state.
 *
 * `parseFloat(x || "0")` — the pattern used for the mandatory rates — cannot
 * express "not configured": it collapses an unset var onto a real, meaningful
 * 0. Every field that omits itself from a provider request when absent needs
 * the distinction, so it gets `undefined` instead. A non-numeric value is also
 * `undefined`, so a typo falls back to the provider default rather than sending
 * NaN on the wire.
 */
const optionalNumber = (value?: string): number | undefined => {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * Reads an optional boolean env var as a TRI-STATE: unset stays `undefined`
 * (send nothing, let the provider default apply), "true" is true, anything else
 * is false. `x === "true"` alone would turn every unset flag into an explicit
 * `false` on the wire — which is a different request.
 */
const optionalBoolean = (value?: string): boolean | undefined =>
  value === undefined || value.trim() === "" ? undefined : value === "true";

/**
 * Resolves one AI model tier from env. `suffix` is "" (normal), "_LITE", or
 * "_LARGE".
 *
 * Fallback semantics:
 * - A tier WITHOUT its own `AI_PROVIDER<suffix>` (or re-declaring the same
 *   provider as the base tier) inherits field-by-field from the normal `AI_*`
 *   vars — a lone `AI_MODEL_LITE` overrides only the model. Mirrors the
 *   existing VISION_ and AUDIO_ env fallback convention.
 * - EXCEPTION: `AI_REGION` and `AI_ALLOW_FALLBACKS` inherit the base ONLY when
 *   the tier also inherits the base MODEL (no `AI_MODEL<suffix>`). They are
 *   per-MODEL routing (the OpenRouter provider pin), not provider-wide
 *   credentials: a tier that overrides the model must not be pinned to a
 *   provider that may not serve it (404/422), so it resolves them only from
 *   `AI_REGION<suffix>` / `AI_ALLOW_FALLBACKS<suffix>`. A tier running the base
 *   model keeps the base pin — dropping it silently routed that same model
 *   through every OpenRouter provider, including ones the pin was set to avoid.
 * - A tier that switches to a DIFFERENT provider is standalone: no field
 *   inherits from the base tier, because base values (URL, API key, costs…)
 *   point at the wrong service. Each field resolves only from its suffixed
 *   var, so e.g. the base Ollama URL can never leak into an opencode tier.
 */
const buildAiTier = (suffix: string): AiTierConfig => {
  const baseProvider = process.env.AI_PROVIDER || "";
  const tierProvider = (suffix ? process.env[`AI_PROVIDER${suffix}`] : baseProvider) || "";
  const standalone = suffix !== "" && tierProvider !== "" && tierProvider !== baseProvider;
  const env = (key: string): string => process.env[`${key}${suffix}`] || (standalone ? "" : process.env[key]) || "";
  // `region` and `allowFallbacks` describe per-MODEL routing (the OpenRouter
  // provider pin), NOT shared credentials/endpoint. A tier that overrides
  // AI_MODEL must not drag the base tier's pin onto a different model, or the
  // provider 404s (model not served there) / 422s (rejects the oneOf), so for
  // it these resolve strictly from the tier's own suffixed var. A tier that
  // runs the base model (same provider, no AI_MODEL<suffix>) inherits the pin.
  const runsBaseModel = !standalone && !process.env[`AI_MODEL${suffix}`];
  const routing = (key: string): string =>
    process.env[`${key}${suffix}`] || (runsBaseModel ? process.env[key] : "") || "";
  const maxOutputTokens = env("AI_MAX_OUTPUT_TOKENS");
  // Conditional spread avoids `parseFloat("") = NaN` — when the env var is unset,
  // the field is omitted entirely so it stays `undefined` (no-discount fallback).
  const cachedInputCost = env("AI_CACHED_INPUT_COST_PER_1M_TOKENS");
  // Default true (matches OpenRouter's own default); only an explicit "false"
  // turns `region` into a hard pin.
  const allowFallbacks = routing("AI_ALLOW_FALLBACKS").toLowerCase() !== "false";
  return {
    provider: tierProvider || baseProvider,
    apiKey: env("AI_API_KEY"),
    model: env("AI_MODEL"),
    url: env("AI_URL"),
    region: routing("AI_REGION"),
    secret: env("AI_SECRET"),
    instance: env("AI_INSTANCE"),
    apiVersion: env("AI_API_VERSION"),
    inputCostPer1MTokens: parseFloat(env("AI_INPUT_COST_PER_1M_TOKENS") || "0"),
    outputCostPer1MTokens: parseFloat(env("AI_OUTPUT_COST_PER_1M_TOKENS") || "0"),
    ...(cachedInputCost ? { cachedInputCostPer1MTokens: parseFloat(cachedInputCost) } : {}),
    ...(maxOutputTokens ? { maxOutputTokens: parseInt(maxOutputTokens, 10) } : {}),
    reasoningEffort: env("AI_REASONING_EFFORT"),
    allowFallbacks,
    // Per-MODEL like the pin: an endpoint that rejects `temperature` is a
    // property of the model, so a tier overriding the model does not inherit it.
    omitTemperature: routing("AI_OMIT_TEMPERATURE").toLowerCase() === "true",
    googleCredentialsBase64: env("AI_GOOGLE_CREDENTIALS_BASE64"),
  };
};

/**
 * Resolves one AUDIO tier from env. `suffix` is "" (the transcription tier
 * AudioLLMService.call uses) or "_DIARIZE" (AudioLLMService.diarize).
 *
 * Same fallback semantics as buildAiTier: field-by-field inheritance from
 * the base audio tier unless the tier names a different provider, and
 * `region` (the OpenRouter provider pin) never inherits — it is per-MODEL
 * routing, so dragging the base tier's pin onto a different model makes the
 * provider 404 (model not served there) or 422.
 *
 * The audio-only fields (directUrl / language / directFormat / directProvider /
 * costPerMinute) never fall back to `AI_*`, exactly as the inline `audio` block
 * they replace did not.
 */
const buildAudioTier = (suffix: string): AudioTierConfig => {
  const base = (key: string): string => process.env[`AUDIO_${key}`] || process.env[`AI_${key}`] || "";
  const baseOnly = (key: string): string => process.env[`AUDIO_${key}`] || "";
  const baseProvider = base("PROVIDER");
  const tierProvider = (suffix ? process.env[`AUDIO_PROVIDER${suffix}`] : baseProvider) || "";
  const standalone = suffix !== "" && tierProvider !== "" && tierProvider !== baseProvider;
  const env = (key: string): string => process.env[`AUDIO_${key}${suffix}`] || (standalone ? "" : base(key));
  const envAudioOnly = (key: string): string =>
    process.env[`AUDIO_${key}${suffix}`] || (standalone ? "" : baseOnly(key));
  const own = (key: string): string => process.env[`AUDIO_${key}${suffix}`] || "";
  return {
    provider: tierProvider || baseProvider,
    apiKey: env("API_KEY"),
    model: env("MODEL"),
    url: env("URL"),
    region: suffix ? own("REGION") : base("REGION"),
    secret: env("SECRET"),
    instance: env("INSTANCE"),
    apiVersion: env("API_VERSION"),
    inputCostPer1MTokens: parseFloat(env("INPUT_COST_PER_1M_TOKENS") || "0"),
    outputCostPer1MTokens: parseFloat(env("OUTPUT_COST_PER_1M_TOKENS") || "0"),
    costPerMinute: parseFloat(envAudioOnly("COST_PER_MINUTE") || "0"),
    googleCredentialsBase64: env("GOOGLE_CREDENTIALS_BASE64"),
    directUrl: envAudioOnly("DIRECT_URL") || undefined,
    // A language hint helps Whisper, but a diarizer given a hint on
    // code-switched audio (an Italian table playing in English) answers with
    // text and speakers and EVERY timestamp at zero, which is useless. So the
    // hint never inherits: a suffixed tier sends one only when it sets its own.
    language: (suffix ? own("LANGUAGE") : envAudioOnly("LANGUAGE")) || undefined,
    directFormat: envAudioOnly("DIRECT_FORMAT") || undefined,
    directProvider: envAudioOnly("DIRECT_PROVIDER") || undefined,
    requestTimeoutMs: Number(process.env.AUDIO_REQUEST_TIMEOUT_MS) || 600000,
  };
};

/** JSON passthrough for `provider.options`; a bad value fails boot loudly, naming the var. */
const parseProviderOptions = (envName: string): Record<string, unknown> => {
  const raw = process.env[envName];
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("must be a JSON object");
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw new Error(`${envName} is not valid JSON: ${(err as Error).message}`);
  }
};

/**
 * Parses AI_URL_ALLOWLIST into the host-suffix list `validateAiUrl` enforces.
 *
 * Returns `undefined` — not `[]` — when the var is unset or empty, because the
 * two mean opposite things downstream: `undefined` skips the allowlist check
 * entirely, while an empty array is a list that matches no host and therefore
 * rejects every URL. Collapsing them would silently disable the check for a
 * misconfigured value such as `AI_URL_ALLOWLIST=","`.
 */
const buildAiUrlAllowlist = (): string[] | undefined => {
  const raw = process.env.AI_URL_ALLOWLIST;
  if (!raw) return undefined;
  return raw
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);
};

/**
 * How many chunk jobs the CHUNK worker processes at once. Default 50 —
 * historically a hardcoded literal on `ChunkProcessor`'s `@Processor` decorator.
 *
 * Exported as a MODULE-LEVEL CONSTANT rather than only as a config field because
 * `@Processor(queue, { concurrency })` options are evaluated at DECORATION time,
 * i.e. when the class is first loaded — long before NestJS instantiates
 * `ConfigService`, so the processor cannot inject the value it needs. Resolving
 * it here keeps the sole `process.env` read inside this file, which is the only
 * place in the codebase allowed to touch the environment directly.
 *
 * The read is safe at import time: applications call `dotenv.config(...)` before
 * importing the package (see `bootstrap`'s docblock), and TypeScript's CommonJS
 * emit preserves that statement order.
 *
 * A non-numeric or non-positive value falls back to the default rather than
 * producing `NaN`, which BullMQ would silently treat as unbounded.
 */
export const CHUNK_QUEUE_CONCURRENCY: number = (() => {
  const parsed = parseInt(process.env.CHUNK_QUEUE_CONCURRENCY || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
})();

/**
 * Options for createBaseConfig
 */
export interface BaseConfigOptions {
  /**
   * Application name used in logging labels and service names
   * @default 'nestjs-app'
   */
  appName?: string;

  /**
   * Environment type override
   * @default 'api'
   */
  environmentType?: "api" | "worker";

  /**
   * Custom prompts for AI agents (GraphCreator, Contextualiser, Responder, Summariser).
   * All prompts are optional - the library includes working defaults.
   */
  prompts?: ConfigPromptsInterface;

  /** Responder branch toggles (graph / contextualiser / drift). All default to enabled. */
  responder?: ConfigResponderInterface;

  /** Summariser behaviour switches (empty-content sentinel, TL;DR sanitizing). */
  summariser?: ConfigSummariserInterface;

  /**
   * Operator agent configuration (approval gates).
   * Optional - `approvalTtlDays` defaults to 7 when omitted.
   */
  operator?: ConfigOperatorInterface;

  /**
   * Topic-group (community) layer.
   * Optional - omitted, groups are built per company.
   */
  community?: ConfigCommunityInterface;

  /**
   * Assistant behaviour switches (inline entity links).
   * Optional - every switch defaults to off.
   */
  assistant?: ConfigAssistantInterface;

  /**
   * Additional queue IDs for chunk processing.
   * The library always registers its own CHUNK queue.
   * Use this to register additional queues that ChunkService needs to add jobs to.
   */
  chunkQueues?: ConfigChunkQueuesInterface;

  /**
   * Content type labels for multi-label content queries.
   * These are the Neo4j labels used for content nodes (e.g., ["Article", "Document"]).
   */
  contentTypes?: ConfigContentTypesInterface;

  /**
   * Job names for BullMQ processors.
   * Defines the job names that processors use to match incoming jobs.
   */
  jobNames?: ConfigJobNamesInterface;

  /**
   * App-specific OAuth scopes registered on top of the built-ins
   * (read, write, profile, mcp, admin). Exposed as `oauth.additionalScopes`.
   * @default []
   */
  oauthScopes?: OAuthScopeDefinition[];

  /**
   * The app's own S3 encryption labels (metadata flag, encryption context, keyring
   * namespace, object-link signing key infos). Exposed as `s3.encryption.labels`.
   * Every field is optional; an omitted one keeps the library default. Set them in
   * every process of the app (api, worker, CLIs) and never change them while
   * encrypted objects or signed links exist: objects and links made under other
   * labels are not recognised.
   * @default the library labels (`DEFAULT_S3_ENCRYPTION_LABELS`)
   */
  s3EncryptionLabels?: Partial<ConfigS3EncryptionLabelsInterface>;
}

/**
 * Creates the base configuration object from environment variables.
 *
 * This function loads all standard configuration from environment variables.
 * Use it in your NestJS ConfigModule:
 *
 * @example
 * ```typescript
 * // Simple usage - just use the library config
 * ConfigModule.forRoot({
 *   isGlobal: true,
 *   load: [() => createBaseConfig({ appName: 'my-app' })],
 * })
 *
 * // Extended usage - add app-specific config
 * ConfigModule.forRoot({
 *   isGlobal: true,
 *   load: [() => ({
 *     ...createBaseConfig({ appName: 'my-app' }),
 *     myCustomSetting: process.env.MY_SETTING,
 *   })],
 * })
 * ```
 */
export function createBaseConfig(options?: BaseConfigOptions): BaseConfigInterface {
  const appName = options?.appName || "nestjs-app";
  const environmentType = options?.environmentType || "api";

  const config = {
    environment: {
      type: environmentType,
      // APP_MODE, not the `environmentType` option: the pre-built `baseConfig`
      // export is created with no options and therefore always reports
      // `type: "api"`, even inside the worker process.
      appMode: (process.env.APP_MODE === "worker" ? "worker" : "api") as "worker" | "api",
      nodeEnv: process.env.NODE_ENV || "",
    },
    api: {
      url: process.env.API_URL
        ? process.env.API_URL.endsWith("/")
          ? process.env.API_URL
          : `${process.env.API_URL}/`
        : "http://localhost:3000/",
      port: parseInt(process.env.API_PORT || "3000"),
      env: process.env.ENV || "development",
      version: process.env.npm_package_version || "1.0.0",
    },
    app: {
      url: process.env.APP_URL
        ? process.env.APP_URL.endsWith("/")
          ? process.env.APP_URL
          : `${process.env.APP_URL}/`
        : "http://localhost:3000",
      // The web app reads the NEXT_PUBLIC_ name; either one marks the installation as private.
      privateInstallation: [process.env.PRIVATE_INSTALLATION, process.env.NEXT_PUBLIC_PRIVATE_INSTALLATION].some(
        (value) => value?.toLowerCase() === "true",
      ),
    },
    neo4j: {
      uri: process.env.NEO4J_URI || "",
      username: process.env.NEO4J_USER || "",
      password: process.env.NEO4J_PASSWORD || "",
      database: process.env.NEO4J_DATABASE || "",
    },
    redis: {
      host: process.env.REDIS_HOST || "",
      port: parseInt(process.env.REDIS_PORT || "6379"),
      password: process.env.REDIS_PASSWORD || "",
      username: process.env.REDIS_USERNAME || "",
      queue: process.env.REDIS_QUEUE || "default",
    },
    cache: {
      enabled: process.env.CACHE_ENABLED !== "false",
      defaultTtl: parseInt(process.env.CACHE_DEFAULT_TTL || "600"),
      skipPatterns: (process.env.CACHE_SKIP_PATTERNS || "/access,/auth,/notifications,/websocket,/version").split(","),
      version: process.env.CACHE_VERSION ?? "v1",
    },
    cors: {
      origins: process.env.CORS_ORIGINS
        ? process.env.CORS_ORIGINS.split(",").map((origin) => origin.trim())
        : ["http://localhost:3000"],
      originPatterns: process.env.CORS_ORIGIN_PATTERNS
        ? process.env.CORS_ORIGIN_PATTERNS.split(",").map((pattern) => pattern.trim())
        : [],
      credentials: process.env.CORS_CREDENTIALS !== "false",
      methods: process.env.CORS_METHODS || "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS",
      allowedHeaders: process.env.CORS_ALLOWED_HEADERS || "Content-Type,Authorization,X-Requested-With",
      maxAge: parseInt(process.env.CORS_MAX_AGE || "86400"),
      preflightContinue: process.env.CORS_PREFLIGHT_CONTINUE === "true",
      optionsSuccessStatus: parseInt(process.env.CORS_OPTIONS_SUCCESS_STATUS || "204"),
      logViolations: process.env.CORS_LOG_VIOLATIONS !== "false",
    },
    jwt: {
      secret: process.env.JWT_SECRET || "",
      expiresIn: process.env.JWT_EXPIRES_IN || "15m",
      refreshIdle: process.env.JWT_REFRESH_IDLE || "30d",
      refreshMax: process.env.JWT_REFRESH_MAX || "365d",
    },
    vapid: {
      publicKey: process.env.VAPID_PUBLIC_KEY || "",
      privateKey: process.env.VAPID_PRIVATE_KEY || "",
      email: process.env.VAPID_EMAIL || "",
    },
    email: {
      emailProvider: process.env.EMAIL_PROVIDER as "sendgrid" | "smtp" | "brevo",
      emailApiKey: process.env.EMAIL_API_KEY || "",
      emailFrom: process.env.EMAIL_FROM || "",
      emailHost: process.env.EMAIL_HOST || "",
      emailPort: +process.env.EMAIL_PORT || 0,
      emailSecure: process.env.EMAIL_SECURE === "true",
      emailUsername: process.env.EMAIL_USERNAME || "",
      emailPassword: process.env.EMAIL_PASSWORD || "",
      defaultLocale: process.env.EMAIL_DEFAULT_LOCALE || "en",
    },
    logging: {
      // Left raw on purpose — the Loki transport falls back to "info" and the
      // file transport to "trace", so the default belongs at the call site.
      level: process.env.LOG_LEVEL || "",
      consoleEnabled: process.env.CONSOLE_ENABLED === "true",
      loki: {
        enabled: process.env.LOKI_ENABLED === "true",
        host: process.env.LOKI_HOST || "http://localhost:3100",
        username: process.env.LOKI_USERNAME || "",
        password: process.env.LOKI_PASSWORD || "",
        batching: process.env.LOKI_BATCHING !== "false",
        interval: parseInt(process.env.LOKI_INTERVAL || "30"),
        labels: {
          application: process.env.LOKI_APP_LABEL || appName,
          environment: process.env.ENV || "development",
        },
      },
    },
    tempo: {
      enabled: process.env.TEMPO_ENABLED === "true",
      endpoint: process.env.TEMPO_ENDPOINT || "http://localhost:4318/v1/traces",
      serviceName: process.env.TEMPO_SERVICE_NAME || appName,
      serviceVersion: process.env.TEMPO_SERVICE_VERSION || "1.0.0",
    },
    s3: {
      type: process.env.S3_TYPE || "",
      endpoint: process.env.S3_ENDPOINT || "",
      bucket: process.env.S3_BUCKET || "",
      key: process.env.S3_ACCESS_KEY_ID || "",
      secret: process.env.S3_SECRET_ACCESS_KEY || "",
      region: process.env.S3_REGION || "us-east-1",
      signingWindowSeconds: (() => {
        const parsed = parseInt(process.env.S3_SIGNING_WINDOW_SECONDS || "", 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 3600;
      })(),
      encryption: {
        enabled: process.env.S3_ENCRYPTION_ENABLED === "true",
        key: process.env.S3_ENCRYPTION_KEY || "",
        retiredKeys: process.env.S3_ENCRYPTION_RETIRED_KEYS || "",
        plaintextPrefixes: process.env.S3_ENCRYPTION_PLAINTEXT_PREFIXES || "",
        ...(options?.s3EncryptionLabels ? { labels: { ...options.s3EncryptionLabels } } : {}),
      },
      uploadMaxBytes: parseInt(process.env.S3_UPLOAD_MAX_BYTES || "104857600"),
    },
    ai: {
      // Fail-closed MOCK_AI safety gate. ModelService.onModuleInit throws if this
      // is true while ENV === "production" — synthetic AI data must never reach prod.
      mock: process.env.MOCK_AI === "true",
      // Every provider request is bounded (see ConfigAiInterface.requestTimeoutMs):
      // without this the only backstop is the OpenAI SDK's 600s default, which
      // turns a stalled provider into a ten-minute silent freeze.
      requestTimeoutMs: parseInt(process.env.AI_REQUEST_TIMEOUT_MS || "120000", 10),
      requestDeadlineAttempts: parseInt(process.env.AI_REQUEST_DEADLINE_ATTEMPTS || "3", 10),
      requestWatchdogMs: parseInt(process.env.AI_REQUEST_WATCHDOG_MS || "30000", 10),
      // How long a DB-backed AI connection that failed transiently (429/5xx) is
      // skipped before it re-enters its fallback chain. Fail-open: if every
      // candidate is cooling, the full chain is used anyway.
      connectionCooldownMinutes: parseInt(process.env.AI_CONNECTION_COOLDOWN_MINUTES || "5", 10),
      urlAllowlist: buildAiUrlAllowlist(),
      dump: {
        // Only the literal "1" enables dumping — any other value is off.
        enabled: process.env.ASSISTANT_DUMP_LLM_CALLS === "1",
        // `<cwd>/.llm-dumps`. When the API runs via `pnpm --filter <app>-api dev`,
        // cwd is `apps/api/`, so this lands at `apps/api/.llm-dumps/` (gitignored).
        // For any other cwd, set ASSISTANT_DUMP_LLM_CALLS_DIR to an absolute path.
        dir: process.env.ASSISTANT_DUMP_LLM_CALLS_DIR ?? `${process.cwd()}/.llm-dumps`,
        // Redaction is opt-in so local development keeps seeing full prompts.
        redact: process.env.ASSISTANT_DUMP_LLM_REDACT === "true",
        keepFields: (process.env.ASSISTANT_DUMP_LLM_KEEP_FIELDS ?? "")
          .split(",")
          .map((field) => field.trim())
          .filter((field) => field.length > 0),
      },
      documentAi: {
        enabled: process.env.DOCUMENT_AI_ENABLED === "true",
        provider: process.env.DOCUMENT_AI_PROVIDER || "azure",
        apiKey: process.env.DOCUMENT_AI_API_KEY || "",
        model: process.env.DOCUMENT_AI_MODEL || "",
        url: process.env.DOCUMENT_AI_URL || "",
        apiVersion: process.env.DOCUMENT_AI_API_VERSION || "",
        // € per OCR page (OCR is billed per page, not per token). Euros, like every
        // other monetary value in this config — see config.credits.interface.ts.
        costPerPage: Number(process.env.DOCUMENT_AI_COST_PER_PAGE) || 0,
      },
      decision: {
        provider: process.env.AI_DECISION_PROVIDER || "",
        apiKey: process.env.AI_DECISION_API_KEY || "",
        url: process.env.AI_DECISION_URL || "",
        model: process.env.AI_DECISION_MODEL || "",
        region: process.env.AI_DECISION_REGION || undefined,
        allowFallbacks: process.env.AI_DECISION_ALLOW_FALLBACKS !== "false",
        inputCostPer1MTokens: Number(process.env.AI_DECISION_INPUT_COST_PER_1M_TOKENS) || 0,
        cachedInputCostPer1MTokens: Number(process.env.AI_DECISION_CACHED_INPUT_COST_PER_1M_TOKENS) || 0,
      },
      ai: buildAiTier(""),
      aiLite: buildAiTier("_LITE"),
      aiLarge: buildAiTier("_LARGE"),
      transcriber: {
        provider: process.env.TRANSCRIBER_PROVIDER || "",
        apiKey: process.env.TRANSCRIBER_API_KEY || "",
        model: process.env.TRANSCRIBER_MODEL || "",
        url: process.env.TRANSCRIBER_URL || "",
        apiVersion: process.env.TRANSCRIBER_API_VERSION || "",
      },
      vision: {
        provider: process.env.VISION_PROVIDER || process.env.AI_PROVIDER || "",
        apiKey: process.env.VISION_API_KEY || process.env.AI_API_KEY || "",
        model: process.env.VISION_MODEL || process.env.AI_MODEL || "",
        url: process.env.VISION_URL || process.env.AI_URL || "",
        region: process.env.VISION_REGION || process.env.AI_REGION || "",
        secret: process.env.VISION_SECRET || process.env.AI_SECRET || "",
        instance: process.env.VISION_INSTANCE || process.env.AI_INSTANCE || "",
        apiVersion: process.env.VISION_API_VERSION || process.env.AI_API_VERSION || "",
        inputCostPer1MTokens: parseFloat(
          process.env.VISION_INPUT_COST_PER_1M_TOKENS || process.env.AI_INPUT_COST_PER_1M_TOKENS || "0",
        ),
        outputCostPer1MTokens: parseFloat(
          process.env.VISION_OUTPUT_COST_PER_1M_TOKENS || process.env.AI_OUTPUT_COST_PER_1M_TOKENS || "0",
        ),
        googleCredentialsBase64:
          process.env.VISION_GOOGLE_CREDENTIALS_BASE64 || process.env.AI_GOOGLE_CREDENTIALS_BASE64 || "",
        reasoningEffort: process.env.VISION_REASONING_EFFORT || "",
      },
      // Deliberately NO AI_* fallbacks (unlike vision/audio): image generation
      // is its own modality with its own provider, key, endpoint and pricing —
      // configure it via IMAGE_* or an admin AiConnection of type "image".
      image: {
        provider: process.env.IMAGE_PROVIDER || "",
        apiKey: process.env.IMAGE_API_KEY || "",
        model: process.env.IMAGE_MODEL || "",
        url: process.env.IMAGE_URL || "",
        region: process.env.IMAGE_REGION || "",
        instance: process.env.IMAGE_INSTANCE || "",
        apiVersion: process.env.IMAGE_API_VERSION || "",
        googleCredentialsBase64: process.env.IMAGE_GOOGLE_CREDENTIALS_BASE64 || "",
        inputCostPer1MTokens: parseFloat(process.env.IMAGE_INPUT_COST_PER_1M_TOKENS || "0"),
        outputCostPer1MTokens: parseFloat(process.env.IMAGE_OUTPUT_COST_PER_1M_TOKENS || "0"),
        // Per-image billing (Venice and friends report no token usage at all).
        // Undefined rather than 0 when unset, so "not configured" stays
        // distinguishable from "configured as free".
        costPerImage: optionalNumber(process.env.IMAGE_COST_PER_IMAGE),
        // Venice `/image/generate` body defaults. Every one is undefined unless
        // set, and ImageLLMService omits undefined keys from the request, so an
        // unset var means "let Venice decide".
        negativePrompt: process.env.IMAGE_NEGATIVE_PROMPT || undefined,
        width: optionalNumber(process.env.IMAGE_WIDTH),
        height: optionalNumber(process.env.IMAGE_HEIGHT),
        steps: optionalNumber(process.env.IMAGE_STEPS),
        cfgScale: optionalNumber(process.env.IMAGE_CFG_SCALE),
        safeMode: optionalBoolean(process.env.IMAGE_SAFE_MODE),
        hideWatermark: optionalBoolean(process.env.IMAGE_HIDE_WATERMARK),
        imageFormat: process.env.IMAGE_FORMAT || undefined,
      },
      audio: buildAudioTier(""),
      audioDiarize: {
        ...buildAudioTier("_DIARIZE"),
        providerOptions: parseProviderOptions("AUDIO_PROVIDER_OPTIONS_DIARIZE"),
      },
      embedder: {
        provider: process.env.EMBEDDER_PROVIDER || "",
        apiKey: process.env.EMBEDDER_API_KEY || "",
        url: process.env.EMBEDDER_URL || "",
        model: process.env.EMBEDDER_MODEL || "",
        instance: process.env.EMBEDDER_INSTANCE || "",
        apiVersion: process.env.EMBEDDER_API_VERSION || "",
        dimensions: parseInt(process.env.EMBEDDER_DIMENSIONS || "0"),
        region: process.env.EMBEDDER_REGION || "",
        googleCredentialsBase64: process.env.EMBEDDER_GOOGLE_CREDENTIALS_BASE64 || "",
        // € per 1M input tokens. 0/unset → embeddings are not billed.
        inputCostPer1MTokens: parseFloat(process.env.EMBEDDER_INPUT_COST_PER_1M_TOKENS || "0"),
        rateLimit: {
          tpmLimit: parseInt(process.env.EMBEDDER_TPM_LIMIT || "1000000"),
          safetyTokens: parseInt(process.env.EMBEDDER_TPM_SAFETY || "200000"),
          maxBatchTokens: parseInt(process.env.EMBEDDER_MAX_BATCH_TOKENS || "100000"),
          maxConcurrentRequests: parseInt(process.env.EMBEDDER_MAX_CONCURRENT_REQUESTS || "10"),
          maxWaitMs: parseInt(process.env.EMBEDDER_MAX_WAIT_MS || "90000"),
          maxAttempts: parseInt(process.env.EMBEDDER_MAX_ATTEMPTS || "3"),
          charsPerToken: parseInt(process.env.EMBEDDER_CHARS_PER_TOKEN || "4"),
          bucketKey: "embedder:tpm:bucket",
        },
      },
    },
    // Billing unit: credits = max(minCreditsPerRecord, round4(cost / creditCost)),
    // with `cost` in EUROS. CREDIT_COST unset/0 disables credits entirely.
    credits: {
      creditCost: parseFloat(process.env.CREDIT_COST || "0"),
      minCreditsPerRecord: parseFloat(process.env.CREDIT_MINIMUM || "0.1"),
    },
    rateLimit: {
      enabled: process.env.RATE_LIMIT_ENABLED !== "false",
      ttl: parseInt(process.env.RATE_LIMIT_TTL || "60000"),
      limit: parseInt(process.env.RATE_LIMIT_REQUESTS || "100"),
      ipLimit: parseInt(process.env.IP_RATE_LIMIT_REQUESTS || "20"),
    },
    analytics: {
      enabled: process.env.ANALYTICS_ENABLED === "true",
      retentionMonths: parseInt(process.env.ANALYTICS_RETENTION_MONTHS || "13"),
      sessionTimeoutMinutes: parseInt(process.env.ANALYTICS_SESSION_TIMEOUT_MINUTES || "30"),
    },
    encryption: {
      key: process.env.ENCRYPTION_KEY || "",
    },
    stripe: {
      secretKey: process.env.STRIPE_SECRET_KEY || "",
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || "",
      webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
      apiVersion: process.env.STRIPE_API_VERSION,
      portalReturnUrl: process.env.STRIPE_PORTAL_RETURN_URL || process.env.APP_URL || "",
      portalConfigurationId: process.env.STRIPE_PORTAL_CONFIGURATION_ID || "",
    },
    discord: {
      clientId: process.env.NEXT_PUBLIC_DISCORD_CLIENT_ID || "",
      clientSecret: process.env.DISCORD_CLIENT_SECRET || "",
      token: process.env.DISCORD_TOKEN || "",
      devGuildId: process.env.DISCORD_DEV_GUILD_ID || "",
    },
    google: {
      clientId: process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    },
    // Saved user language + AI response language. Off by default; an app opts
    // in by overriding this section with its supported languages.
    i18n: {
      enabled: false,
      supportedLanguages: ["en"],
    },
    oauth: {
      enabled: process.env.OAUTH_ENABLED === "true",
      authorizationCodeLifetime: parseInt(process.env.OAUTH_AUTHORIZATION_CODE_LIFETIME || "600"),
      accessTokenLifetime: parseInt(process.env.OAUTH_ACCESS_TOKEN_LIFETIME || "3600"),
      refreshTokenLifetime: parseInt(process.env.OAUTH_REFRESH_TOKEN_LIFETIME || "604800"),
      requirePkceForPublicClients: process.env.OAUTH_REQUIRE_PKCE_FOR_PUBLIC_CLIENTS !== "false",
      rotateRefreshTokens: process.env.OAUTH_ROTATE_REFRESH_TOKENS !== "false",
      additionalScopes: options?.oauthScopes ?? [],
    },
    mcp: {
      enabled: process.env.MCP_ENABLED === "true",
      serverName: process.env.MCP_SERVER_NAME || "nestjs-neo4jsonapi",
      instructions: process.env.MCP_INSTRUCTIONS || undefined,
      promotedEntities: (process.env.MCP_PROMOTED_ENTITIES || "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    },
    modelManager: {
      configPath: process.env.MODEL_CONFIG_PATH || path.join(process.cwd(), "config", "models.config.yaml"),
      cacheDir: process.env.MODELS_CACHE_DIR || path.join(process.cwd(), ".cache", "models"),
      // HuggingFace host only; each model's repo comes from its `modelId` so the
      // shared lib serves multiple apps (the download URL is built per-model).
      baseUrl: process.env.MODEL_BASE_URL || "https://huggingface.co",
      verifyHash: process.env.MODEL_VERIFY_HASH !== "false",
      strictHash: process.env.MODEL_STRICT_HASH !== "false",
      autoUpdate: process.env.MODEL_AUTO_UPDATE !== "false",
      onnx: {
        intraOpNumThreads: parseInt(process.env.ONNX_INTRA_OP_NUM_THREADS || "2"),
        interOpNumThreads: parseInt(process.env.ONNX_INTER_OP_NUM_THREADS || "1"),
      },
    },
    auth: {
      allowRegistration: process.env.ALLOW_REGISTRATION !== "false",
      registrationMode:
        (process.env.NEXT_PUBLIC_REGISTRATION_MODE as "open" | "closed" | "waitlist") ||
        (process.env.REGISTRATION_MODE as "open" | "closed" | "waitlist") ||
        "open",
    },
    twoFactor: {
      totpEncryptionKey: process.env.TOTP_ENCRYPTION_KEY || "",
      totpIssuer: process.env.TOTP_ISSUER || process.env.WEBAUTHN_RP_NAME || "Application",
      webauthnRpId: process.env.WEBAUTHN_RP_ID || "localhost",
      webauthnRpName: process.env.WEBAUTHN_RP_NAME || "Application",
      webauthnOrigin: process.env.WEBAUTHN_ORIGIN
        ? process.env.WEBAUTHN_ORIGIN.split(",").map((origin) => origin.trim())
        : ["http://localhost:3000"],
      pendingTtl: parseInt(process.env.TWO_FACTOR_PENDING_TTL || "300", 10),
    },
    prompts: options?.prompts ?? {},
    responder: options?.responder ?? {},
    summariser: options?.summariser ?? {},
    operator: options?.operator ?? {},
    community: options?.community ?? {},
    assistant: options?.assistant ?? {},
    chunker: {
      strategy: (process.env.CHUNKER_STRATEGY as "markdown-structural" | "semantic") || "markdown-structural",
      ocrLanguage: process.env.OCR_LANGUAGE || "eng",
      targetChars: parseInt(process.env.CHUNKER_TARGET_CHARS || "1500"),
    },
    // `concurrency` is reported, never consumed: the CHUNK worker's decorator has
    // already been evaluated by the time this runs (see CHUNK_QUEUE_CONCURRENCY).
    chunkQueues: { ...(options?.chunkQueues ?? { queueIds: [] }), concurrency: CHUNK_QUEUE_CONCURRENCY },
    contentTypes: options?.contentTypes ?? { types: [] },
    jobNames: options?.jobNames ?? { process: {}, notifications: {} },
  };
  return config;
}

/**
 * Pre-configured base configuration instance.
 * Uses environment variables to configure all services.
 *
 * This is the recommended way to use the library's configuration
 * when you don't need to customize the config options.
 *
 * @example
 * ```typescript
 * import { baseConfig } from '@carlonicora/nestjs-neo4jsonapi';
 *
 * // Use in ThrottlerModule
 * ThrottlerModule.forRoot({
 *   throttlers: [
 *     { ttl: baseConfig.rateLimit.ttl, limit: baseConfig.rateLimit.limit },
 *   ],
 * })
 *
 * // Use in CoreModule.forRoot() - automatically uses baseConfig internally
 * CoreModule.forRoot()
 * ```
 */
export const baseConfig = createBaseConfig();

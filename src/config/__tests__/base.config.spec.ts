import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as path from "path";
import { createBaseConfig } from "../base.config";

describe("createBaseConfig — AI tiers", () => {
  const AI_KEYS = [
    "AI_PROVIDER",
    "AI_API_KEY",
    "AI_MODEL",
    "AI_URL",
    "AI_REGION",
    "AI_SECRET",
    "AI_INSTANCE",
    "AI_API_VERSION",
    "AI_INPUT_COST_PER_1M_TOKENS",
    "AI_OUTPUT_COST_PER_1M_TOKENS",
    "AI_CACHED_INPUT_COST_PER_1M_TOKENS",
    "AI_MAX_OUTPUT_TOKENS",
    "AI_ALLOW_FALLBACKS",
    "AI_OMIT_TEMPERATURE",
    "AI_GOOGLE_CREDENTIALS_BASE64",
  ];
  const suffixed = (s: string) => AI_KEYS.map((k) => `${k}${s}`);
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of [...AI_KEYS, ...suffixed("_LITE"), ...suffixed("_LARGE")]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("defaults aiLite/aiLarge to a deep copy of ai when no suffixed vars are set", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_API_KEY = "key-normal";

    const cfg = createBaseConfig().ai;

    expect(cfg.aiLite).toEqual(cfg.ai);
    expect(cfg.aiLarge).toEqual(cfg.ai);
    expect(cfg.ai.model).toBe("normal-model");
  });

  it("overrides only the explicitly-set lite field, inheriting the rest from normal", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_API_KEY = "key-normal";
    process.env.AI_MODEL_LITE = "lite-model";

    const cfg = createBaseConfig().ai;

    expect(cfg.aiLite.model).toBe("lite-model");
    expect(cfg.aiLite.provider).toBe("openrouter");
    expect(cfg.aiLite.apiKey).toBe("key-normal");
    expect(cfg.ai.model).toBe("normal-model");
  });

  it("resolves large tier independently from lite", () => {
    process.env.AI_MODEL = "normal-model";
    process.env.AI_MODEL_LARGE = "large-model";
    process.env.AI_INPUT_COST_PER_1M_TOKENS_LARGE = "15";

    const cfg = createBaseConfig().ai;

    expect(cfg.aiLarge.model).toBe("large-model");
    expect(cfg.aiLarge.inputCostPer1MTokens).toBe(15);
    expect(cfg.aiLite.model).toBe("normal-model");
  });

  it("resolves maxOutputTokens per tier, falling back to the base value", () => {
    process.env.AI_MODEL = "normal-model";
    process.env.AI_MAX_OUTPUT_TOKENS = "4096";
    process.env.AI_MAX_OUTPUT_TOKENS_LARGE = "16384";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.maxOutputTokens).toBe(4096);
    expect(cfg.aiLite.maxOutputTokens).toBe(4096);
    expect(cfg.aiLarge.maxOutputTokens).toBe(16384);
  });

  it("leaves maxOutputTokens undefined when no env var is set", () => {
    process.env.AI_MODEL = "normal-model";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.maxOutputTokens).toBeUndefined();
    expect(cfg.aiLarge.maxOutputTokens).toBeUndefined();
  });

  it("parses the cached input rate per tier, leaving it undefined when unset", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_CACHED_INPUT_COST_PER_1M_TOKENS = "0.03";
    process.env.AI_CACHED_INPUT_COST_PER_1M_TOKENS_LARGE = "0.05";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.cachedInputCostPer1MTokens).toBe(0.03);
    expect(cfg.aiLite.cachedInputCostPer1MTokens).toBe(0.03); // inherits base
    expect(cfg.aiLarge.cachedInputCostPer1MTokens).toBe(0.05); // own override
  });

  it("leaves cachedInputCostPer1MTokens undefined when the env var is unset", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.cachedInputCostPer1MTokens).toBeUndefined();
  });

  it("treats a tier that switches provider as standalone — no field leaks from the base tier", () => {
    process.env.AI_PROVIDER = "ollama";
    process.env.AI_MODEL = "gemma:12b";
    process.env.AI_URL = "http://localhost:11434/v1";
    process.env.AI_API_KEY = "local-key";
    process.env.AI_INPUT_COST_PER_1M_TOKENS = "0.1";
    process.env.AI_OUTPUT_COST_PER_1M_TOKENS = "0.4";

    process.env.AI_PROVIDER_LARGE = "opencode";
    process.env.AI_MODEL_LARGE = "big-model";
    process.env.AI_API_KEY_LARGE = "opencode-key";

    const cfg = createBaseConfig().ai;

    expect(cfg.aiLarge.provider).toBe("opencode");
    expect(cfg.aiLarge.model).toBe("big-model");
    expect(cfg.aiLarge.apiKey).toBe("opencode-key");
    // The base tier's ollama URL must NOT leak into the opencode tier.
    expect(cfg.aiLarge.url).toBe("");
    expect(cfg.aiLarge.inputCostPer1MTokens).toBe(0);
    expect(cfg.aiLarge.outputCostPer1MTokens).toBe(0);
    // Base tier untouched.
    expect(cfg.ai.provider).toBe("ollama");
    expect(cfg.ai.url).toBe("http://localhost:11434/v1");
  });

  it("keeps field-by-field inheritance when the tier re-declares the SAME provider", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_URL = "https://openrouter.ai/api/v1";
    process.env.AI_API_KEY = "shared-key";

    process.env.AI_PROVIDER_LITE = "openrouter";
    process.env.AI_MODEL_LITE = "lite-model";

    const cfg = createBaseConfig().ai;

    expect(cfg.aiLite.model).toBe("lite-model");
    expect(cfg.aiLite.url).toBe("https://openrouter.ai/api/v1");
    expect(cfg.aiLite.apiKey).toBe("shared-key");
  });

  it("defaults allowFallbacks to true and resolves it per tier from an explicit 'false'", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_API_KEY = "key";
    process.env.AI_ALLOW_FALLBACKS_LARGE = "false";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.allowFallbacks).toBe(true);
    expect(cfg.aiLite.allowFallbacks).toBe(true);
    expect(cfg.aiLarge.allowFallbacks).toBe(false);
  });

  it("does NOT inherit the base AI_REGION into a tier that overrides the model", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_REGION = "friendli";
    process.env.AI_ALLOW_FALLBACKS = "false";
    process.env.AI_MODEL_LITE = "lite-model";

    const cfg = createBaseConfig().ai;

    // Base tier keeps its pin; lite must not drag friendli onto a model the
    // provider may not serve there (would 404/422).
    expect(cfg.ai.region).toBe("friendli");
    expect(cfg.aiLite.region).toBe("");
    expect(cfg.aiLite.allowFallbacks).toBe(true);
    // Large runs the base model, so the base pin is its pin too.
    expect(cfg.aiLarge.region).toBe("friendli");
    expect(cfg.aiLarge.allowFallbacks).toBe(false);
  });

  it("inherits the base pin into tiers that run the base model", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_REGION = "coreweave/fp8";
    process.env.AI_ALLOW_FALLBACKS = "false";

    const cfg = createBaseConfig().ai;

    for (const tier of [cfg.aiLite, cfg.aiLarge]) {
      expect(tier.model).toBe("normal-model");
      expect(tier.region).toBe("coreweave/fp8");
      expect(tier.allowFallbacks).toBe(false);
    }
  });

  it("resolves AI_OMIT_TEMPERATURE per model, like the pin", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_OMIT_TEMPERATURE = "true";
    process.env.AI_MODEL_LITE = "lite-model";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.omitTemperature).toBe(true);
    // Large runs the base model, so it inherits; lite overrides the model, so it does not.
    expect(cfg.aiLarge.omitTemperature).toBe(true);
    expect(cfg.aiLite.omitTemperature).toBe(false);
  });

  it("does NOT inherit the base pin into a tier that switches provider", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_REGION = "coreweave/fp8";
    process.env.AI_ALLOW_FALLBACKS = "false";
    process.env.AI_PROVIDER_LARGE = "venice";

    const cfg = createBaseConfig().ai;

    expect(cfg.aiLarge.region).toBe("");
    expect(cfg.aiLarge.allowFallbacks).toBe(true);
  });

  it("resolves AI_REGION per tier when set explicitly", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_REGION = "friendli";
    process.env.AI_REGION_LARGE = "together";
    process.env.AI_MODEL_LITE = "lite-model";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.region).toBe("friendli");
    expect(cfg.aiLite.region).toBe("");
    expect(cfg.aiLarge.region).toBe("together");
  });

  it("lets a tier's own AI_ALLOW_FALLBACKS override the inherited one", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "normal-model";
    process.env.AI_ALLOW_FALLBACKS = "false";
    process.env.AI_ALLOW_FALLBACKS_LITE = "true";

    const cfg = createBaseConfig().ai;

    expect(cfg.ai.allowFallbacks).toBe(false);
    expect(cfg.aiLite.allowFallbacks).toBe(true);
    expect(cfg.aiLarge.allowFallbacks).toBe(false);
  });
});

describe("createBaseConfig — audio diarize tier", () => {
  const KEYS = [
    "AI_PROVIDER",
    "AI_API_KEY",
    "AI_MODEL",
    "AUDIO_PROVIDER",
    "AUDIO_API_KEY",
    "AUDIO_MODEL",
    "AUDIO_DIRECT_URL",
    "AUDIO_DIRECT_FORMAT",
    "AUDIO_DIRECT_PROVIDER",
    "AUDIO_LANGUAGE",
    "AUDIO_COST_PER_MINUTE",
    "AUDIO_REGION",
    "AUDIO_PROVIDER_DIARIZE",
    "AUDIO_API_KEY_DIARIZE",
    "AUDIO_MODEL_DIARIZE",
    "AUDIO_DIRECT_URL_DIARIZE",
    "AUDIO_DIRECT_FORMAT_DIARIZE",
    "AUDIO_LANGUAGE_DIARIZE",
    "AUDIO_COST_PER_MINUTE_DIARIZE",
    "AUDIO_REGION_DIARIZE",
    "AUDIO_PROVIDER_OPTIONS_DIARIZE",
  ];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("inherits every AUDIO_* field when only the diarize model is set", () => {
    process.env.AUDIO_PROVIDER = "openrouter";
    process.env.AUDIO_API_KEY = "k";
    process.env.AUDIO_MODEL = "openai/whisper-large-v3-turbo";
    process.env.AUDIO_DIRECT_URL = "https://openrouter.ai/api/v1/audio/transcriptions";
    process.env.AUDIO_DIRECT_FORMAT = "json";
    process.env.AUDIO_LANGUAGE = "en";
    process.env.AUDIO_MODEL_DIARIZE = "microsoft/mai-transcribe-2";
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.model).toBe("openai/whisper-large-v3-turbo");
    expect(cfg.audioDiarize).toMatchObject({
      provider: "openrouter",
      apiKey: "k",
      model: "microsoft/mai-transcribe-2",
      directUrl: "https://openrouter.ai/api/v1/audio/transcriptions",
      directFormat: "json",
      providerOptions: {},
    });
    // The language hint is the one field that never inherits: a diarizer
    // hinted on code-switched audio returns every timestamp at zero.
    expect(cfg.audioDiarize.language).toBeUndefined();
  });

  it("sends a language hint to the diarizer only when set on the diarize tier itself", () => {
    process.env.AUDIO_PROVIDER = "openrouter";
    process.env.AUDIO_LANGUAGE = "en";
    process.env.AUDIO_LANGUAGE_DIARIZE = "it";
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.language).toBe("en");
    expect(cfg.audioDiarize.language).toBe("it");
  });

  it("leaves the base audio tier byte-identical to the pre-tier shape", () => {
    process.env.AI_PROVIDER = "openrouter";
    process.env.AI_MODEL = "base-model";
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.provider).toBe("openrouter");
    expect(cfg.audio.model).toBe("base-model");
    expect(cfg.audio.directUrl).toBeUndefined();
    expect(cfg.audio.language).toBeUndefined();
    expect(cfg.audio.costPerMinute).toBe(0);
    expect("providerOptions" in cfg.audio).toBe(false);
  });

  it("parses AUDIO_PROVIDER_OPTIONS_DIARIZE as JSON and reads its own per-minute rate", () => {
    process.env.AUDIO_PROVIDER = "openrouter";
    process.env.AUDIO_COST_PER_MINUTE = "0.00067";
    process.env.AUDIO_COST_PER_MINUTE_DIARIZE = "0.00167";
    process.env.AUDIO_PROVIDER_OPTIONS_DIARIZE = '{"azure":{"diarization":{"enabled":true}}}';
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.costPerMinute).toBe(0.00067);
    expect(cfg.audioDiarize.costPerMinute).toBe(0.00167);
    expect(cfg.audioDiarize.providerOptions).toEqual({ azure: { diarization: { enabled: true } } });
  });

  it("treats a diarize tier that switches provider as standalone", () => {
    process.env.AUDIO_PROVIDER = "openrouter";
    process.env.AUDIO_API_KEY = "base-key";
    process.env.AUDIO_DIRECT_URL = "https://openrouter.ai/api/v1/audio/transcriptions";
    process.env.AUDIO_PROVIDER_DIARIZE = "deepgram";
    process.env.AUDIO_MODEL_DIARIZE = "nova-3";
    const cfg = createBaseConfig().ai;
    expect(cfg.audioDiarize.provider).toBe("deepgram");
    expect(cfg.audioDiarize.apiKey).toBe("");
    expect(cfg.audioDiarize.directUrl).toBeUndefined();
  });

  it("never inherits AUDIO_REGION into the diarize tier", () => {
    process.env.AUDIO_PROVIDER = "openrouter";
    process.env.AUDIO_REGION = "Together";
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.region).toBe("Together");
    expect(cfg.audioDiarize.region).toBe("");
  });

  it("throws at config load when AUDIO_PROVIDER_OPTIONS_DIARIZE is not JSON", () => {
    process.env.AUDIO_PROVIDER_OPTIONS_DIARIZE = "{not json";
    expect(() => createBaseConfig()).toThrow(/AUDIO_PROVIDER_OPTIONS_DIARIZE/);
  });
});

describe("createBaseConfig — chunker", () => {
  const KEYS = ["CHUNKER_STRATEGY", "OCR_LANGUAGE", "CHUNKER_TARGET_CHARS"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("defaults to markdown-structural / eng / 1500", () => {
    const c = createBaseConfig().chunker;
    expect(c.strategy).toBe("markdown-structural");
    expect(c.ocrLanguage).toBe("eng");
    expect(c.targetChars).toBe(1500);
  });

  it("reads CHUNKER_STRATEGY, OCR_LANGUAGE, CHUNKER_TARGET_CHARS from env", () => {
    process.env.CHUNKER_STRATEGY = "semantic";
    process.env.OCR_LANGUAGE = "ita";
    process.env.CHUNKER_TARGET_CHARS = "3000";
    const c = createBaseConfig().chunker;
    expect(c.strategy).toBe("semantic");
    expect(c.ocrLanguage).toBe("ita");
    expect(c.targetChars).toBe(3000);
  });
});

describe("createBaseConfig — s3 signing window", () => {
  const KEYS = ["S3_SIGNING_WINDOW_SECONDS"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("defaults signingWindowSeconds to 3600 when unset", () => {
    expect(createBaseConfig().s3.signingWindowSeconds).toBe(3600);
  });

  it("reads S3_SIGNING_WINDOW_SECONDS", () => {
    process.env.S3_SIGNING_WINDOW_SECONDS = "86400";
    expect(createBaseConfig().s3.signingWindowSeconds).toBe(86400);
  });

  it.each(["abc", "0", "-5", ""])("falls back to 3600 for invalid value %j", (v) => {
    process.env.S3_SIGNING_WINDOW_SECONDS = v;
    expect(createBaseConfig().s3.signingWindowSeconds).toBe(3600);
  });
});

describe("createBaseConfig — s3 encryption labels", () => {
  it("sets no labels when the app passes none (the cipher then uses the library defaults)", () => {
    expect(createBaseConfig().s3.encryption.labels).toBeUndefined();
  });

  it("exposes the app's labels as s3.encryption.labels", () => {
    const labels = { metadataKey: "appenc", context: { app: "s3", v: "1" }, keyNamespace: "my-app" };
    expect(createBaseConfig({ s3EncryptionLabels: labels }).s3.encryption.labels).toEqual(labels);
  });
});

/**
 * Coverage for the variables that moved into this file when the direct
 * `process.env` reads were removed from the services that used to own them.
 * The services now only surface what config resolved, so the env mapping and
 * its defaults are asserted here.
 */
describe("createBaseConfig — env reads centralised from services", () => {
  const KEYS = [
    "npm_package_version",
    "APP_MODE",
    "NODE_ENV",
    "CACHE_VERSION",
    "LOG_LEVEL",
    "CONSOLE_ENABLED",
    "AI_URL_ALLOWLIST",
    "ASSISTANT_DUMP_LLM_CALLS",
    "ASSISTANT_DUMP_LLM_CALLS_DIR",
    "ASSISTANT_DUMP_LLM_REDACT",
    "ASSISTANT_DUMP_LLM_KEEP_FIELDS",
    "MODEL_CONFIG_PATH",
    "MODELS_CACHE_DIR",
    "MODEL_BASE_URL",
    "MODEL_VERIFY_HASH",
    "MODEL_STRICT_HASH",
    "MODEL_AUTO_UPDATE",
    "ONNX_INTRA_OP_NUM_THREADS",
    "ONNX_INTER_OP_NUM_THREADS",
  ];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe("api.version", () => {
    it("reads npm_package_version", () => {
      process.env.npm_package_version = "2.5.10";
      expect(createBaseConfig().api.version).toBe("2.5.10");
    });

    it("falls back to 1.0.0 when unset or empty", () => {
      expect(createBaseConfig().api.version).toBe("1.0.0");
      process.env.npm_package_version = "";
      expect(createBaseConfig().api.version).toBe("1.0.0");
    });

    it("passes a semantic-version string through untouched", () => {
      process.env.npm_package_version = "1.2.3-alpha.1";
      expect(createBaseConfig().api.version).toBe("1.2.3-alpha.1");
    });
  });

  describe("environment", () => {
    it("defaults appMode to api and only 'worker' flips it", () => {
      expect(createBaseConfig().environment.appMode).toBe("api");
      process.env.APP_MODE = "anything-else";
      expect(createBaseConfig().environment.appMode).toBe("api");
      process.env.APP_MODE = "worker";
      expect(createBaseConfig().environment.appMode).toBe("worker");
    });

    it("exposes NODE_ENV as an empty string when unset", () => {
      expect(createBaseConfig().environment.nodeEnv).toBe("");
      process.env.NODE_ENV = "production";
      expect(createBaseConfig().environment.nodeEnv).toBe("production");
    });
  });

  describe("cache.version", () => {
    it("defaults to v1 and reads CACHE_VERSION", () => {
      expect(createBaseConfig().cache.version).toBe("v1");
      process.env.CACHE_VERSION = "v2";
      expect(createBaseConfig().cache.version).toBe("v2");
    });
  });

  describe("logging", () => {
    it("leaves level empty when unset so each transport applies its own default", () => {
      expect(createBaseConfig().logging.level).toBe("");
      process.env.LOG_LEVEL = "warn";
      expect(createBaseConfig().logging.level).toBe("warn");
    });

    it("keeps console output off unless CONSOLE_ENABLED is exactly 'true'", () => {
      expect(createBaseConfig().logging.consoleEnabled).toBe(false);
      process.env.CONSOLE_ENABLED = "1";
      expect(createBaseConfig().logging.consoleEnabled).toBe(false);
      process.env.CONSOLE_ENABLED = "true";
      expect(createBaseConfig().logging.consoleEnabled).toBe(true);
    });
  });

  describe("ai.urlAllowlist", () => {
    it("is undefined when unset, so no allowlist check runs", () => {
      expect(createBaseConfig().ai.urlAllowlist).toBeUndefined();
      process.env.AI_URL_ALLOWLIST = "";
      expect(createBaseConfig().ai.urlAllowlist).toBeUndefined();
    });

    it("splits, trims and drops empty entries", () => {
      process.env.AI_URL_ALLOWLIST = " api.example.com , openrouter.ai ,, ";
      expect(createBaseConfig().ai.urlAllowlist).toEqual(["api.example.com", "openrouter.ai"]);
    });

    it("keeps an empty ARRAY distinct from undefined when the value lists no host", () => {
      // A set-but-unusable value must reject every URL rather than silently
      // disabling the check.
      process.env.AI_URL_ALLOWLIST = ",";
      expect(createBaseConfig().ai.urlAllowlist).toEqual([]);
    });
  });

  describe("ai.dump", () => {
    it("is off unless ASSISTANT_DUMP_LLM_CALLS is exactly '1'", () => {
      expect(createBaseConfig().ai.dump.enabled).toBe(false);
      process.env.ASSISTANT_DUMP_LLM_CALLS = "true";
      expect(createBaseConfig().ai.dump.enabled).toBe(false);
      process.env.ASSISTANT_DUMP_LLM_CALLS = "1";
      expect(createBaseConfig().ai.dump.enabled).toBe(true);
    });

    it("defaults the output dir to <cwd>/.llm-dumps", () => {
      expect(createBaseConfig().ai.dump.dir).toBe(`${process.cwd()}/.llm-dumps`);
      process.env.ASSISTANT_DUMP_LLM_CALLS_DIR = "/tmp/dumps";
      expect(createBaseConfig().ai.dump.dir).toBe("/tmp/dumps");
    });

    it("defaults redaction off and parses the keep-list", () => {
      const off = createBaseConfig().ai.dump;
      expect(off.redact).toBe(false);
      expect(off.keepFields).toEqual([]);

      process.env.ASSISTANT_DUMP_LLM_REDACT = "true";
      process.env.ASSISTANT_DUMP_LLM_KEEP_FIELDS = "metadata.gameId, metadata.roundId ,";
      const on = createBaseConfig().ai.dump;
      expect(on.redact).toBe(true);
      expect(on.keepFields).toEqual(["metadata.gameId", "metadata.roundId"]);
    });
  });

  describe("modelManager", () => {
    it("defaults every path, host and switch", () => {
      const m = createBaseConfig().modelManager;
      expect(m.configPath).toBe(path.join(process.cwd(), "config", "models.config.yaml"));
      expect(m.cacheDir).toBe(path.join(process.cwd(), ".cache", "models"));
      expect(m.baseUrl).toBe("https://huggingface.co");
      expect(m.verifyHash).toBe(true);
      expect(m.strictHash).toBe(true);
      expect(m.autoUpdate).toBe(true);
      expect(m.onnx).toEqual({ intraOpNumThreads: 2, interOpNumThreads: 1 });
    });

    it("reads every override, and only the literal 'false' disables a switch", () => {
      process.env.MODEL_CONFIG_PATH = "/etc/models.yaml";
      process.env.MODELS_CACHE_DIR = "/var/cache/models";
      process.env.MODEL_BASE_URL = "https://mirror.example.com";
      process.env.MODEL_VERIFY_HASH = "false";
      process.env.MODEL_STRICT_HASH = "0";
      process.env.MODEL_AUTO_UPDATE = "false";
      process.env.ONNX_INTRA_OP_NUM_THREADS = "8";
      process.env.ONNX_INTER_OP_NUM_THREADS = "4";

      const m = createBaseConfig().modelManager;
      expect(m.configPath).toBe("/etc/models.yaml");
      expect(m.cacheDir).toBe("/var/cache/models");
      expect(m.baseUrl).toBe("https://mirror.example.com");
      expect(m.verifyHash).toBe(false);
      // "0" is not "false", so the switch stays on — the documented semantics.
      expect(m.strictHash).toBe(true);
      expect(m.autoUpdate).toBe(false);
      expect(m.onnx).toEqual({ intraOpNumThreads: 8, interOpNumThreads: 4 });
    });
  });
});

describe("createBaseConfig — decision", () => {
  const KEYS = [
    "AI_DECISION_PROVIDER",
    "AI_DECISION_API_KEY",
    "AI_DECISION_URL",
    "AI_DECISION_MODEL",
    "AI_DECISION_REGION",
    "AI_DECISION_ALLOW_FALLBACKS",
    "AI_DECISION_INPUT_COST_PER_1M_TOKENS",
    "AI_DECISION_CACHED_INPUT_COST_PER_1M_TOKENS",
  ];
  beforeEach(() => {
    for (const k of KEYS) vi.stubEnv(k, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses AI_DECISION_* with empty strings as unset", () => {
    expect(createBaseConfig().ai.decision).toEqual({
      provider: "",
      apiKey: "",
      url: "",
      model: "",
      region: undefined,
      allowFallbacks: true,
      inputCostPer1MTokens: 0,
      cachedInputCostPer1MTokens: 0,
    });
  });

  it('only AI_DECISION_ALLOW_FALLBACKS="false" disables fallbacks', () => {
    vi.stubEnv("AI_DECISION_ALLOW_FALLBACKS", "false");
    expect(createBaseConfig().ai.decision.allowFallbacks).toBe(false);
    vi.stubEnv("AI_DECISION_ALLOW_FALLBACKS", "0");
    expect(createBaseConfig().ai.decision.allowFallbacks).toBe(true);
    vi.stubEnv("AI_DECISION_ALLOW_FALLBACKS", "true");
    expect(createBaseConfig().ai.decision.allowFallbacks).toBe(true);
  });

  it("reads the decision provider fields and costs", () => {
    vi.stubEnv("AI_DECISION_PROVIDER", "openrouter");
    vi.stubEnv("AI_DECISION_API_KEY", "key");
    vi.stubEnv("AI_DECISION_URL", "https://openrouter.ai/api/alpha");
    vi.stubEnv("AI_DECISION_MODEL", "some/model");
    vi.stubEnv("AI_DECISION_REGION", "eu");
    vi.stubEnv("AI_DECISION_INPUT_COST_PER_1M_TOKENS", "0.1");
    vi.stubEnv("AI_DECISION_CACHED_INPUT_COST_PER_1M_TOKENS", "0.1");
    expect(createBaseConfig().ai.decision).toEqual({
      provider: "openrouter",
      apiKey: "key",
      url: "https://openrouter.ai/api/alpha",
      model: "some/model",
      region: "eu",
      allowFallbacks: true,
      inputCostPer1MTokens: 0.1,
      cachedInputCostPer1MTokens: 0.1,
    });
  });
});

describe("createBaseConfig — audio request timeout", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 600000 ms on both audio tiers when AUDIO_REQUEST_TIMEOUT_MS is unset", () => {
    vi.stubEnv("AUDIO_REQUEST_TIMEOUT_MS", undefined);
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.requestTimeoutMs).toBe(600000);
    expect(cfg.audioDiarize.requestTimeoutMs).toBe(600000);
  });

  it("reads AUDIO_REQUEST_TIMEOUT_MS on both audio tiers", () => {
    vi.stubEnv("AUDIO_REQUEST_TIMEOUT_MS", "1000");
    const cfg = createBaseConfig().ai;
    expect(cfg.audio.requestTimeoutMs).toBe(1000);
    expect(cfg.audioDiarize.requestTimeoutMs).toBe(1000);
  });
});

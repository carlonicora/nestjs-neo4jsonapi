import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BaseConfigInterface, ConfigAiInterface } from "../../../config/interfaces";
import { TokenUsageRatesInterface } from "../../../foundations/tokenusage/services/tokenusage.service";
import { AiCallError, AiConfigurationError } from "../errors/ai-call.error";
import { AiConnectionType, ResolvedAiCandidate } from "../interfaces/ai-candidate.interface";
import { AiServedBy, MOCK_SERVED_BY, servedByOf } from "../interfaces/ai-served-by.interface";
import { AiAttemptOutcome, runAiChain } from "./ai-chain-runner";
import { capDetail, classifyStatus } from "./ai-failure";
import { ModelService } from "./model.service";
import { ContentModerationError } from "./vision.llm.service";

const IMAGE_CONNECTION_TYPE: AiConnectionType = "image";

/**
 * Result of one image GENERATION call.
 *
 * `imageBase64` is the FULL data URL (`data:image/png;base64,…`) exactly as the
 * provider returned it, so a caller can render it directly or decode it for
 * upload without having to re-assemble the prefix.
 */
export interface ImageGenerationResult {
  /** Full data URL, e.g. "data:image/png;base64,…" */
  imageBase64: string;
  /** MIME type parsed out of the data URL prefix, e.g. "image/png" */
  mimeType: string;
  tokenUsage: { input: number; output: number };
  /**
   * What the provider ACTUALLY charged for this request (OpenRouter usage
   * accounting: `usage.cost`, in USD credits). Preferred over token-based
   * pricing because image models bill output image tokens at a different rate
   * than output text tokens, and both arrive lumped into `completion_tokens`.
   * Undefined when the provider does not report a cost.
   */
  cost?: number;
  /**
   * Per-1M-token rates of the CONNECTION THAT SERVED THE CALL — a DB-configured
   * AiConnection of type "image", or the IMAGE_* env block as the final link of
   * the chain. Fallback pricing only (used when `cost` is absent). Undefined
   * when the serving connection declares no rates, so the caller can tell
   * "no rates configured" apart from "rates of zero".
   */
  rates?: TokenUsageRatesInterface;
  /**
   * The connection that served the call (`env:image` for the IMAGE_* block,
   * `MOCK_SERVED_BY` under MOCK_AI). Optional in the type so callers' test
   * doubles still compile; always set by this service.
   */
  servedBy?: AiServedBy;
}

/** Parameters for an image generation call. */
interface ImageGenerationParams {
  prompt: string;
  /**
   * e.g. "1:1", "16:9". Chat-completions providers receive it as
   * `image_config.aspect_ratio`; Venice receives it as `aspect_ratio`, and only
   * when the connection pins no explicit width/height (a pixel-based Venice
   * model takes dimensions, not a ratio).
   */
  aspectRatio?: string;
  /**
   * Venice only. Per-call overrides of the connection's own defaults — a caller
   * that passes none produces exactly the connection-configured request.
   */
  negativePrompt?: string;
  width?: number;
  height?: number;
  /** Reproducibility control. Omitted when unset, so Venice picks a seed. */
  seed?: number;
}

/**
 * Minimal shape of the OpenRouter-style chat-completions response when
 * `modalities` includes `"image"`. Everything is optional because the parsing
 * path must fail with a clear message, never with a TypeError.
 */
interface ImageChatCompletionResponse {
  choices?: {
    message?: {
      content?: unknown;
      images?: { image_url?: { url?: unknown } }[];
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  error?: unknown;
}

/**
 * Minimal shape of a Venice `POST /image/generate` response. `images` holds RAW
 * base64 payloads — no `data:` prefix — which is why the Venice path
 * re-assembles the data URL this service's contract promises.
 */
interface VeniceImageResponse {
  id?: string;
  images?: unknown;
  error?: unknown;
}

/**
 * Minimal shape of an OpenRouter `POST /images` response — the endpoint that
 * dedicated image-generation models (Flux, Qwen Image, Krea, Muse…) answer on
 * instead of chat/completions. `b64_json` is RAW base64, no `data:` prefix.
 */
interface ImagesEndpointResponse {
  data?: { b64_json?: unknown; media_type?: unknown }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  error?: unknown;
}

/**
 * How an OpenAI-compatible connection is asked for an image. Models differ and
 * the provider says which one it wants only by refusing the others:
 *   - `chat-image-text` — chat/completions with `modalities: ["image","text"]`
 *     (Gemini, GPT image chat models). The default, tried first.
 *   - `chat-image` — chat/completions with `modalities: ["image"]` (image-only
 *     models such as Flux 2, Seedream, Recraft, MAI Image).
 *   - `images` — the dedicated `POST {url}/images` endpoint (models that refuse
 *     chat/completions altogether).
 */
type ImageWireFormat = "chat-image-text" | "chat-image" | "images";

/**
 * An upstream non-2xx answer. The message keeps the historical
 * `HTTP <status> — <body>` shape (rate-limit detection matches on it); status
 * and body are kept apart so the format fallback can read them precisely.
 */
class ImageUpstreamError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`HTTP ${status} — ${capDetail(body)}`);
  }
}

/**
 * A 2xx that carried no usable image (no image at all, or a payload that is not
 * a base64 data URL). Internal: the attempt reports it as retryable output with
 * no cooldown, because the connection itself works.
 */
class ImageNoImageError extends Error {}

/** The image returned under MOCK_AI: a 1×1 transparent PNG. */
const MOCK_IMAGE_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/**
 * What an upstream error refused about the request's FORMAT, or undefined when
 * it is any other failure. Matches OpenRouter's 404 refusal texts:
 *   - "<model> is an image generation model and cannot be used with the
 *     chat/completions endpoint. Use the /api/v1/images endpoint instead."
 *   - "No endpoints found that support the requested output modalities: image, text"
 */
function refusedWireFormat(error: unknown): "chat-endpoint" | "modalities" | undefined {
  if (!(error instanceof ImageUpstreamError) || error.status !== 404) return undefined;
  if (error.body.includes("cannot be used with the chat/completions endpoint")) return "chat-endpoint";
  if (error.body.includes("support the requested output modalities")) return "modalities";
  return undefined;
}

/** Venice `format` values, and the MIME type each one produces. */
const VENICE_FORMAT_MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/** Venice's own default when the request sends no `format`. */
const VENICE_DEFAULT_FORMAT = "webp";

/**
 * Image GENERATION service (the counterpart of `VisionLLMService`, which
 * ANALYSES images).
 *
 * Deliberately a plain `@Injectable()` over `fetch` rather than a LangChain
 * model: image output is not part of the LangChain chat surface. This mirrors
 * the direct HTTP path `AudioLLMService` already uses for transcription.
 *
 * TWO wire protocols, chosen by the serving connection's `provider`:
 *   - `venice` — Venice's native `POST {url}/image/generate`: a top-level
 *     prompt plus top-level generation knobs, answered with
 *     `{ images: [<raw base64>] }`, no usage block, and moderation reported in
 *     the `x-venice-*` response headers.
 *   - everything else — the OpenRouter chat-completions contract:
 *     `modalities: ["image","text"]` plus an optional `image_config`, with the
 *     image handed back as a data URL at
 *     `choices[0].message.images[0].image_url.url`. A model that refuses that
 *     format is retried with `modalities: ["image"]`, then on `POST {url}/images`,
 *     and the accepted format is remembered per model (`ImageWireFormat`).
 *
 * Configuration resolves through the "image" AI-connection chain
 * (`ModelService.getCandidatesForType`): database-configured `AiConnection`
 * nodes first (per-company, then global, administered from the AI-connections
 * page), with the IMAGE_* env block as the final link. There is deliberately
 * NO fallback onto the AI_* chat configuration — image generation defines its
 * own provider, key, endpoint and pricing. The chain is walked by
 * `runAiChain`: any failure moves to the next link, the last link retries only
 * retryable failures, and failing links are cooled down.
 */
@Injectable()
export class ImageLLMService {
  private readonly logger = new Logger(ImageLLMService.name);

  private readonly MAX_ATTEMPTS = 5;
  private readonly RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
  private readonly CALL_TIMEOUT_MS = 120000; // 120 second timeout for image generation calls

  /**
   * The wire format each model turned out to need, keyed by endpoint base and
   * model. Learnt from the provider's refusals, so switching IMAGE_MODEL (or an
   * image AI connection) needs no extra configuration: only the first call to a
   * model pays for the refused attempts, which are rejected before generation.
   */
  private readonly wireFormats = new Map<string, ImageWireFormat>();

  constructor(
    private readonly modelService: ModelService,
    private readonly config: ConfigService<BaseConfigInterface>,
  ) {}

  /** The serving connection's rates, or undefined when it declares none. */
  private ratesOf(candidate: ResolvedAiCandidate): TokenUsageRatesInterface | undefined {
    if (candidate.inputCostPer1MTokens === undefined && candidate.outputCostPer1MTokens === undefined) {
      return undefined;
    }
    return {
      inputCostPer1MTokens: candidate.inputCostPer1MTokens,
      outputCostPer1MTokens: candidate.outputCostPer1MTokens,
    };
  }

  /** Is this connection served by Venice's native image protocol? */
  private isVenice(candidate: ResolvedAiCandidate): boolean {
    return candidate.provider === "venice";
  }

  /**
   * Resolves a candidate's base URL into a full endpoint.
   *
   * The connection stores a BASE url (`https://api.venice.ai/api/v1`) and each
   * protocol appends its own path — but an operator may equally have configured
   * the full endpoint, or a gateway that exposes it somewhere else entirely.
   * Both are honoured: a url that already ends in `path` is used verbatim, so
   * the endpoint stays configurable without a second config field.
   */
  private endpointFor(candidate: ResolvedAiCandidate, path: string): string {
    const base = candidate.url.replace(/\/+$/, "");
    return base.endsWith(path) ? base : `${base}${path}`;
  }

  /**
   * POSTs a JSON body and returns the parsed response, or throws an
   * `ImageUpstreamError` with the upstream status and body. The runner's
   * `signal` aborts the request when the attempt times out.
   */
  private async postJson<T>(params: {
    endpoint: string;
    apiKey: string;
    body: unknown;
    signal: AbortSignal;
  }): Promise<{ json: T; headers: Headers }> {
    const response = await fetch(params.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // A `custom` connection may point at an unauthenticated endpoint.
        ...(params.apiKey ? { Authorization: `Bearer ${params.apiKey}` } : {}),
      },
      body: JSON.stringify(params.body),
      signal: params.signal,
    });

    if (!response.ok) {
      // Kept whole: AiCallError.details.detail carries the full text; logs and messages cap it.
      const bodyText = await response.text().catch(() => "");
      throw new ImageUpstreamError(response.status, bodyText);
    }

    return { json: (await response.json().catch(() => ({}))) as T, headers: response.headers };
  }

  /**
   * One image request to an OpenAI-compatible connection (OpenRouter and kin),
   * in whichever wire format the model accepts.
   *
   * Starts from the format remembered for this model (or `chat-image-text`),
   * and steps to the next format only when the provider refuses the request
   * BECAUSE of its format — see `nextWireFormat`. Every other failure (rate
   * limit, 5xx, moderation, missing image) propagates unchanged to the
   * attempt in `generate`, which classifies it. The format is remembered only
   * once a call succeeds with it.
   */
  private async callOpenAiCompatible(
    candidate: ResolvedAiCandidate,
    params: ImageGenerationParams,
    signal: AbortSignal,
  ): Promise<Omit<ImageGenerationResult, "rates" | "servedBy">> {
    const key = `${candidate.url}|${candidate.model}`;
    let format: ImageWireFormat = this.wireFormats.get(key) ?? "chat-image-text";

    for (;;) {
      try {
        const result = await this.callWithWireFormat(candidate, params, format, signal);
        this.wireFormats.set(key, format);
        return result;
      } catch (error) {
        const next = this.nextWireFormat(format, error);
        if (!next) throw error;
        this.logger.log(`image-generation: ${candidate.model} refused the ${format} format, retrying as ${next}`);
        format = next;
      }
    }
  }

  /**
   * The format to try after `format` was refused with `error`, or undefined
   * when the refusal is not about the format (or no format is left). Formats
   * only ever move forward, so the loop in `callOpenAiCompatible` ends.
   */
  private nextWireFormat(format: ImageWireFormat, error: unknown): ImageWireFormat | undefined {
    const refused = refusedWireFormat(error);
    if (refused === "chat-endpoint" && format !== "images") return "images";
    if (refused === "modalities" && format === "chat-image-text") return "chat-image";
    return undefined;
  }

  /** One round-trip in a single wire format. */
  private async callWithWireFormat(
    candidate: ResolvedAiCandidate,
    params: ImageGenerationParams,
    format: ImageWireFormat,
    signal: AbortSignal,
  ): Promise<Omit<ImageGenerationResult, "rates" | "servedBy">> {
    if (format === "images") {
      // Dedicated image endpoint: a top-level prompt and a top-level
      // aspect_ratio, omitted when unset so the provider default applies.
      const { json } = await this.postJson<ImagesEndpointResponse>({
        endpoint: this.endpointFor(candidate, "/images"),
        apiKey: candidate.apiKey,
        body: {
          model: candidate.model,
          prompt: params.prompt,
          ...(params.aspectRatio ? { aspect_ratio: params.aspectRatio } : {}),
        },
        signal,
      });
      return this.parseImagesEndpointResult(json);
    }

    // OpenRouter-documented image-output body: `modalities` opts the response
    // into image parts, `image_config` carries provider-specific generation
    // options (aspect_ratio among them) and is omitted entirely when unset.
    const { json } = await this.postJson<ImageChatCompletionResponse>({
      endpoint: this.endpointFor(candidate, "/chat/completions"),
      apiKey: candidate.apiKey,
      body: {
        model: candidate.model,
        modalities: format === "chat-image" ? ["image"] : ["image", "text"],
        messages: [{ role: "user", content: params.prompt }],
        ...(params.aspectRatio ? { image_config: { aspect_ratio: params.aspectRatio } } : {}),
      },
      signal,
    });
    return this.parseChatCompletionsResult(json);
  }

  /** A provider-reported charge, guarded to a finite number. */
  private costOf(usage: { cost?: number } | undefined): number | undefined {
    // OpenRouter always reports the actual charge; other providers may not.
    // Guarded to a finite number so a malformed value degrades to token-based
    // pricing instead of poisoning the caller's cost override.
    return typeof usage?.cost === "number" && Number.isFinite(usage.cost) ? usage.cost : undefined;
  }

  /**
   * Turns a `POST /images` response into the service's result shape. The
   * endpoint answers RAW base64 plus its media type, so the data URL this
   * service's contract promises is re-assembled here.
   *
   * @throws {ContentModerationError} when the refusal names a safety reason.
   */
  private parseImagesEndpointResult(json: ImagesEndpointResponse): Omit<ImageGenerationResult, "rates" | "servedBy"> {
    const image = json.data?.[0];
    const base64 = image?.b64_json;
    if (typeof base64 !== "string" || base64.length === 0) {
      this.throwForRefusal(JSON.stringify(json.error ?? ""), json);
    }

    const mimeType = typeof image?.media_type === "string" && image.media_type ? image.media_type : "image/png";

    return {
      imageBase64: `data:${mimeType};base64,${base64}`,
      mimeType,
      tokenUsage: {
        input: json.usage?.prompt_tokens ?? 0,
        output: json.usage?.completion_tokens ?? 0,
      },
      cost: this.costOf(json.usage),
    };
  }

  /**
   * Turns a chat-completions response into the service's result shape.
   *
   * @throws {ContentModerationError} when the refusal names a safety reason.
   */
  private parseChatCompletionsResult(
    json: ImageChatCompletionResponse,
  ): Omit<ImageGenerationResult, "rates" | "servedBy"> {
    const url = json.choices?.[0]?.message?.images?.[0]?.image_url?.url;

    if (typeof url !== "string" || url.length === 0) {
      // A refusal comes back as a 200 with text instead of an image, so the
      // moderation check belongs here rather than on the HTTP error path.
      const content = json.choices?.[0]?.message?.content;
      this.throwForRefusal(`${typeof content === "string" ? content : ""} ${JSON.stringify(json.error ?? "")}`, json);
    }

    // Data URL prefix is `data:<mime>;base64,` — anything else means the
    // provider handed back a remote URL, which this contract does not support.
    const mimeMatch = url.match(/^data:([^;,]+);base64,/);
    if (!mimeMatch) {
      throw new ImageNoImageError("Image generation returned an unexpected image payload (expected a base64 data URL)");
    }

    return {
      imageBase64: url,
      mimeType: mimeMatch[1],
      tokenUsage: {
        input: json.usage?.prompt_tokens ?? 0,
        output: json.usage?.completion_tokens ?? 0,
      },
      cost: this.costOf(json.usage),
    };
  }

  /**
   * One Venice `POST {url}/image/generate` round-trip.
   *
   * A DIFFERENT protocol from the chat-completions path above, not a dialect of
   * it: the prompt is a top-level string, the generation knobs are top-level
   * fields, and the answer is `{ images: [<raw base64>] }` with no usage block.
   * Every optional field is omitted when unset so the Venice server default
   * applies — sending `width: undefined` and sending nothing are the same on the
   * wire, but sending an explicit `safe_mode: false` is NOT the same as sending
   * nothing, which is why the config reads booleans as a tri-state.
   */
  private async callVeniceCandidate(
    candidate: ResolvedAiCandidate,
    params: ImageGenerationParams,
    signal: AbortSignal,
  ): Promise<{ json: VeniceImageResponse; headers: Headers }> {
    const width = params.width ?? candidate.width;
    const height = params.height ?? candidate.height;
    const negativePrompt = params.negativePrompt ?? candidate.negativePrompt;

    const body = {
      model: candidate.model,
      prompt: params.prompt,
      ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      // A pixel-based model takes width/height and IGNORES the ratio; a
      // ratio-based one takes the ratio. Explicit dimensions therefore win, and
      // the caller's aspect ratio only reaches Venice when none are configured.
      ...(width === undefined && height === undefined && params.aspectRatio
        ? { aspect_ratio: params.aspectRatio }
        : {}),
      ...(candidate.steps !== undefined ? { steps: candidate.steps } : {}),
      ...(candidate.cfgScale !== undefined ? { cfg_scale: candidate.cfgScale } : {}),
      ...(candidate.safeMode !== undefined ? { safe_mode: candidate.safeMode } : {}),
      ...(candidate.hideWatermark !== undefined ? { hide_watermark: candidate.hideWatermark } : {}),
      ...(candidate.imageFormat ? { format: candidate.imageFormat } : {}),
      ...(params.seed !== undefined ? { seed: params.seed } : {}),
    };

    return this.postJson<VeniceImageResponse>({
      endpoint: this.endpointFor(candidate, "/image/generate"),
      apiKey: candidate.apiKey,
      body,
      signal,
    });
  }

  /**
   * Turns a Venice response into the service's result shape.
   *
   * Venice answers RAW base64, so the `data:` prefix this service's contract
   * promises is re-assembled here from the `format` the request asked for —
   * there is nothing in the body to read it back from.
   *
   * Venice reports no usage at all, so token counts are zero and the cost comes
   * from the connection's flat `costPerImage`. A refusal is a 200 whose
   * `x-venice-is-content-violation` header is "true"; a blur is the softer
   * `x-venice-is-blurred`, which returns an image and is only logged.
   */
  private parseVeniceResult(
    json: VeniceImageResponse,
    headers: Headers,
    candidate: ResolvedAiCandidate,
  ): Omit<ImageGenerationResult, "rates" | "servedBy"> {
    if (headers.get("x-venice-is-content-violation") === "true") {
      throw new ContentModerationError(
        "Image generation was blocked by content moderation (Venice reported a content violation).",
      );
    }

    const base64 = Array.isArray(json.images) ? json.images[0] : undefined;
    if (typeof base64 !== "string" || base64.length === 0) {
      this.throwForRefusal(JSON.stringify(json.error ?? ""), json);
    }

    if (headers.get("x-venice-is-blurred") === "true") {
      this.logger.warn("image-generation: Venice returned a BLURRED image — safe_mode is on for this connection");
    }

    const format = (candidate.imageFormat || VENICE_DEFAULT_FORMAT).toLowerCase();
    const mimeType = VENICE_FORMAT_MIME[format] ?? `image/${format}`;

    return {
      imageBase64: `data:${mimeType};base64,${base64}`,
      mimeType,
      // Venice bills per image and reports no usage block, so there is nothing
      // honest to put here. `costPerImage` is what actually prices the call.
      tokenUsage: { input: 0, output: 0 },
      cost:
        typeof candidate.costPerImage === "number" && Number.isFinite(candidate.costPerImage)
          ? candidate.costPerImage
          : undefined,
    };
  }

  /**
   * Fails a response that carried no image, as a moderation error when the text
   * names a safety reason and as an `ImageNoImageError` otherwise.
   *
   * @throws always — the `never` return lets callers treat a call to this as an
   *   exit, so the value they were parsing narrows to non-undefined afterwards.
   */
  private throwForRefusal(haystack: string, json: unknown): never {
    if (
      haystack.includes("SAFETY") ||
      haystack.includes("blocked") ||
      haystack.includes("content policy") ||
      haystack.includes("HARM_CATEGORY")
    ) {
      throw new ContentModerationError(
        `Image generation was blocked by content moderation. Provider response: ${haystack.slice(0, 500)}`,
      );
    }

    throw new ImageNoImageError(
      `Image generation returned no image. Provider response: ${JSON.stringify(json).slice(0, 500)}`,
    );
  }

  /**
   * Generates ONE image from a text prompt.
   *
   * The wire protocol is chosen by the SERVING connection's provider, so one
   * chain may mix a Venice link with an OpenRouter one and each is called the
   * way it expects.
   *
   * @param params.prompt - The full image prompt.
   * @param params.aspectRatio - Optional aspect ratio (e.g. "16:9"). Sent as
   *   `image_config.aspect_ratio` on chat-completions providers, and as
   *   `aspect_ratio` on Venice — there only when the connection pins no explicit
   *   width/height. Omitted when unset so the provider default applies.
   * @param params.negativePrompt - Venice only; overrides the connection default.
   * @param params.width - Venice only; overrides the connection default.
   * @param params.height - Venice only; overrides the connection default.
   * @param params.seed - Venice only; omitted when unset so Venice picks one.
   * @returns The image as a data URL, its MIME type, token usage, the cost when
   *   the provider reports one (or the connection's flat per-image price), and
   *   the serving connection's rates.
   * @throws {Error} If no image connection is configured, the endpoint fails,
   *   or no image comes back.
   * @throws {ContentModerationError} If the provider refused on safety grounds.
   */
  async generate(params: ImageGenerationParams): Promise<ImageGenerationResult> {
    if (this.config.get<ConfigAiInterface>("ai")?.mock) {
      return {
        imageBase64: MOCK_IMAGE_DATA_URL,
        mimeType: "image/png",
        tokenUsage: { input: 0, output: 0 },
        cost: 0,
        rates: undefined,
        servedBy: MOCK_SERVED_BY,
      };
    }

    try {
      // DB-configured connections first (company chain, then global), the
      // IMAGE_* env block last. A link without a model or url cannot serve an
      // image call — with an empty IMAGE_* block that is exactly the bare env
      // placeholder the resolver always appends.
      const { value, link } = await runAiChain<Omit<ImageGenerationResult, "rates" | "servedBy">>(
        this.modelService,
        {
          type: IMAGE_CONNECTION_TYPE,
          usable: (candidate) => !!candidate.model && !!candidate.url,
          label: "image-generation",
          timeoutMs: this.CALL_TIMEOUT_MS,
          maxAttempts: this.MAX_ATTEMPTS,
          retryDelaysMs: this.RETRY_DELAYS_MS,
          attempt: (candidate, { signal }) => this.attemptOn(candidate, params, signal),
        },
        this.logger,
      );
      return { ...value, rates: this.ratesOf(link), servedBy: servedByOf(link) };
    } catch (error) {
      if (error instanceof AiConfigurationError) {
        throw new Error(
          'Image generation is not configured: define an AI connection of type "image" in Administration, ' +
            "or set IMAGE_PROVIDER, IMAGE_MODEL, IMAGE_URL and IMAGE_API_KEY. " +
            "Image generation deliberately does not fall back to the AI_* chat configuration.",
        );
      }
      if (error instanceof AiCallError) {
        const { status, detail } = error.details;
        // Assigned rather than passed to the constructor: this package targets
        // ES2021, whose Error takes one argument.
        throw Object.assign(
          new Error(
            status !== undefined
              ? `HTTP ${status} — ${capDetail(detail)}`
              : `Image generation failed — ${capDetail(detail)}`,
          ),
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * One attempt on one link, in the link's own wire protocol. Outcomes are
   * recognised by error class: a moderation refusal is fatal (no other link is
   * tried), a 2xx without a usable image is retryable output that never cools
   * the link, and a non-2xx is classified by its status.
   */
  private async attemptOn(
    candidate: ResolvedAiCandidate,
    params: ImageGenerationParams,
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<Omit<ImageGenerationResult, "rates" | "servedBy">>> {
    try {
      if (this.isVenice(candidate)) {
        const { json, headers } = await this.callVeniceCandidate(candidate, params, signal);
        return { kind: "success", value: this.parseVeniceResult(json, headers, candidate) };
      }
      return { kind: "success", value: await this.callOpenAiCompatible(candidate, params, signal) };
    } catch (error) {
      if (error instanceof ContentModerationError) return { kind: "fatal", error };
      if (error instanceof ImageNoImageError) {
        return { kind: "failure", failureClass: "retryable", noCooldown: true, detail: error.message };
      }
      if (error instanceof ImageUpstreamError) {
        return {
          kind: "failure",
          failureClass: classifyStatus(error.status),
          status: error.status,
          detail: error.body,
        };
      }
      throw error;
    }
  }
}

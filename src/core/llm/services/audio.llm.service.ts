import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import { TOKEN_USAGE_RECORDER, TokenUsageRecorderInterface } from "../../../common/tokens";
import { BaseConfigInterface, ConfigAiInterface } from "../../../config/interfaces";
import { TokenUsageService } from "../../../foundations/tokenusage/services/tokenusage.service";
import { AiCallError, AiConfigurationError } from "../errors/ai-call.error";
import { ResolvedAiCandidate } from "../interfaces/ai-candidate.interface";
import { AiAttemptOutcome, runAiChain } from "./ai-chain-runner";
import { capDetail, classifyStatus } from "./ai-failure";
import { transcodeForDirect, type TranscodeOptions, type TranscodeResult } from "./audio/ffmpeg-transcode";
import { hasSegmentSpans, spansFromWords, type DiarizedWord } from "./audio/diarization-spans";
import { DumpSession, LLMCallDumper } from "./llm-call-dumper.service";
import { ModelService } from "./model.service";

/** Default `tokenUsageType` written when a caller attributes a call but names no category. */
const DEFAULT_AUDIO_TOKEN_USAGE_TYPE = "transcription";

/**
 * Parameters for AudioLLMService.call. Engine-agnostic: the service decides
 * how to use `prompt` based on whether the serving link has a `directUrl`.
 */
export interface AudioCallParams {
  audioPath: string;
  /**
   * Free-form prompt. Caller sizes/shapes it for the serving link's engine:
   *   - link directUrl unset → used verbatim as the chat-LLM system prompt
   *   - link directUrl set   → passed as the multipart /audio/transcriptions `prompt`
   *     parameter; the upstream API typically truncates at ~224 tokens and
   *     treats it as vocabulary biasing (no instruction-following).
   */
  prompt: string;
  temperature?: number;
  /**
   * Optional in-pass audio cleanup applied during the universal transcode
   * (high-pass, silence trim). Omit for the plain resample. See TranscodeOptions.
   */
  transcode?: TranscodeOptions;
  /**
   * Cost-attribution category written to the usage record. Free-form so each
   * application owns its own vocabulary; defaults to "transcription".
   */
  tokenUsageType?: string;
  /**
   * Opt-in cost attribution, exactly like `LLMCallParams`: BOTH of these must
   * be present or no usage record is written at all. The package stays
   * domain-agnostic — the caller decides what the transcription is billed
   * against (narr8: the Session the recording belongs to).
   */
  relationshipId?: string;
  relationshipType?: string;
  /**
   * Stable id for the usage record. A second call with the same id writes no
   * second record and charges nothing.
   */
  usageId?: string;
}

export interface TranscriptionResult {
  text: string;
  /**
   * Tokens the engine reported. {0, 0} when it reports none — which is common on
   * the direct `/audio/transcriptions` path, where a duration-priced model
   * (whisper-large-v3-turbo) charges by the second and reports no tokens at all.
   */
  tokenUsage: { input: number; output: number };
  /** Duration of the audio actually sent (from ffmpeg's Duration line). */
  audioSeconds: number;
  /**
   * The price the PROVIDER invoiced for this request, when it reports one
   * (OpenRouter's `/audio/transcriptions` returns `usage.cost`). Absent
   * otherwise. A measured figure rather than an estimate, so `persistUsage`
   * bills it in preference to both the token and the duration clock.
   *
   * NEVER ASSUME IT IS THERE. Reporting a cost is an OpenRouter courtesy, not
   * part of the OpenAI-style contract this path speaks: an endpoint on Azure,
   * Vertex, OpenAI itself or a self-hosted Whisper reports tokens or a duration
   * at best, and often nothing at all. Every such call falls through to the
   * manual clocks in {@link AudioLLMService.persistUsage}, which is why those
   * clocks remain load-bearing rather than legacy.
   *
   * CURRENCY IS THE PROVIDER'S. OpenRouter reports USD; `credits.creditCost`
   * is nominally euro-denominated. The gap is the same one the configured
   * `*CostPer1MTokens` rates already carry (they are copied off provider
   * pricing pages in USD too), so nothing is converted here — a deployment
   * that needs euro-exact accounting must price its credits accordingly.
   */
  providerCost?: number;
  /**
   * Audio duration the PROVIDER measured and billed, when it reports one
   * (OpenAI-style endpoints return `usage: {type: "duration", seconds}`).
   * Preferred over the locally measured `audioSeconds` by the duration clock,
   * because it is the number the invoice was calculated from. Absent when the
   * endpoint reports no usage at all.
   */
  providerSeconds?: number;
}

/**
 * Parameters for {@link AudioLLMService.diarize}. No `prompt` and no
 * `temperature`: a diarizing STT endpoint takes neither, and no `transcode`
 * because the caller already produced the file that goes on the wire.
 */
export interface DiarizeCallParams {
  audioPath: string;
  /**
   * Cost-attribution category written to the usage record. Free-form so each
   * application owns its own vocabulary; defaults to "transcription".
   */
  tokenUsageType?: string;
  /**
   * Opt-in cost attribution, exactly like {@link AudioCallParams}: BOTH of
   * these must be present or no usage record is written at all.
   */
  relationshipId?: string;
  relationshipType?: string;
  /**
   * Stable id for the usage record. A second call with the same id writes no
   * second record and charges nothing.
   */
  usageId?: string;
}

/** One diarized speech segment. Times are SECONDS from the start of the file sent. */
export interface DiarizedSegment {
  start: number;
  end: number;
  text: string;
  /** Provider speaker index within THIS request; -1 when the provider sent none. */
  speaker: number;
}

export interface DiarizationResult extends TranscriptionResult {
  segments: DiarizedSegment[];
  language?: string;
}

/** Narrows the provider's `words` array (needs "word" in timestamp_granularities); malformed entries are dropped. */
function parseDiarizedWords(raw: unknown): DiarizedWord[] {
  if (!Array.isArray(raw)) return [];
  const out: DiarizedWord[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    const start = usageNumber(entry?.start);
    const end = usageNumber(entry?.end);
    if (start === undefined || end === undefined || end < start || typeof entry.word !== "string") continue;
    out.push({
      word: entry.word,
      start,
      end,
      speaker: typeof entry.speaker === "number" && Number.isInteger(entry.speaker) ? entry.speaker : -1,
    });
  }
  return out;
}

/** Narrows the provider's `segments` array; malformed entries are dropped, a missing speaker becomes -1. */
function parseDiarizedSegments(raw: unknown): DiarizedSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: DiarizedSegment[] = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    const start = usageNumber(entry?.start);
    const end = usageNumber(entry?.end);
    if (start === undefined || end === undefined || end < start) continue;
    out.push({
      start,
      end,
      text: typeof entry.text === "string" ? entry.text.trim() : "",
      speaker: typeof entry.speaker === "number" && Number.isInteger(entry.speaker) ? entry.speaker : -1,
    });
  }
  return out;
}

/**
 * `usage` block returned by OpenAI-style `/audio/transcriptions` endpoints.
 * Every field is optional because the shape varies by vendor: OpenRouter
 * returns `{seconds, total_tokens, input_tokens, output_tokens, cost}`, while
 * OpenAI returns a discriminated `{type: "tokens", ...}` / `{type: "duration",
 * seconds}` with no cost at all. Read defensively — see {@link parseDirectUsage}.
 */
interface DirectUsagePayload {
  seconds?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cost?: unknown;
}

/**
 * Narrows one field of an untrusted `usage` block to a usable number.
 *
 * Anything that is not a finite, non-negative number — a string, null, NaN, a
 * field the vendor renamed — becomes `undefined` and the caller falls back to
 * the next pricing clock. Billing must degrade to an estimate when the wire
 * shape changes upstream, never to a `NaN` cost silently written to every
 * usage row.
 */
function usageNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Extracts whatever a direct endpoint chose to report. Each field is
 * independent on purpose: providers report wildly different subsets (OpenRouter
 * all four, OpenAI/Azure a duration OR token counts, a self-hosted Whisper
 * nothing), and a caller that demanded the full block would throw away the one
 * number a given provider did give it.
 */
function parseDirectUsage(usage: unknown): {
  tokens: { input: number; output: number };
  providerCost?: number;
  providerSeconds?: number;
} {
  const block = (typeof usage === "object" && usage !== null ? usage : {}) as DirectUsagePayload;
  return {
    tokens: {
      input: usageNumber(block.input_tokens) ?? 0,
      output: usageNumber(block.output_tokens) ?? 0,
    },
    providerCost: usageNumber(block.cost),
    providerSeconds: usageNumber(block.seconds),
  };
}

/**
 * LangChain AIMessage shape we consume from `BaseChatModel.invoke(...)`.
 * `.content` is either a single string or an array of content parts (Gemini
 * sometimes returns the latter); we coerce both into a plain transcript.
 */
interface ChatInvokeResponse {
  content?: string | Array<{ type: string; text?: string }>;
  usage_metadata?: { input_tokens?: number; output_tokens?: number };
  response_metadata?: { finish_reason?: string; [k: string]: unknown };
}

function extractText(content: ChatInvokeResponse["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text as string)
      .join("");
  }
  return "";
}

/** Text every mocked transcription and diarization returns under MOCK_AI. */
const MOCK_TRANSCRIPTION = "mock transcription";

/**
 * Per-attempt budget used when the config carries no `requestTimeoutMs` for the
 * audio tier (a test harness or a hand-built config). Same value as the
 * `AUDIO_REQUEST_TIMEOUT_MS` default in `base.config.ts`.
 */
const DEFAULT_AUDIO_REQUEST_TIMEOUT_MS = 600_000;

/** `connectionId` of the single `.env` link `diarize` walks. */
const DIARIZE_CONNECTION_ID = "env:audioDiarize";

/**
 * The fields `callChat` / `callDirect` / `persistUsage` read, taken from the
 * link that serves the attempt. For the `.env` link these are today's
 * `AUDIO_*` values, so an `.env`-only setup sends the same request as before.
 */
interface AudioLinkSettings {
  directUrl?: string;
  directFormat?: string;
  directProvider?: string;
  language?: string;
  apiKey: string;
  model: string;
  provider: string;
  url: string;
  inputCostPer1MTokens?: number;
  outputCostPer1MTokens?: number;
  costPerMinute?: number;
}

/**
 * Audio `call()` usable rule (spec § "usable per service"): a chat link needs a
 * provider and a model; a direct link needs only a model, so a keyless or
 * provider-less direct setup keeps working as before.
 */
function isUsableAudioLink(link: ResolvedAiCandidate): boolean {
  if (link.directUrl) return !!link.model;
  return !!link.provider && !!link.model;
}

/**
 * Audio transcription facade. Each link of the `audio` connection chain picks
 * its own engine: a link with a `directUrl` uses the direct engine, a link
 * without one the chat engine. The ffmpeg transcode to 16 kHz mono runs for
 * **both** engines (universal pre-normalisation):
 *
 *   - The recorder writes hand-rolled OGG/Opus framing; OpenAI's audio chat
 *     models (gpt-audio*, gpt-4o-audio-preview) reject OGG outright in
 *     `input_audio` content parts, and even compliant OGG occasionally trips
 *     up STT endpoints. Transcoding once at the boundary makes every backend
 *     accept the same bytes.
 *
 *   - chat-LLM (link `directUrl` unset): a chat model built for exactly the
 *     serving link (`ModelService.buildChatModelForCandidate`) receives an
 *     `input_audio` content part with the transcoded MP3 and a system prompt.
 *     Plain `invoke` — no structured output (OpenAI's gpt-audio* family
 *     rejects `response_format: json_schema`, and the response.content is
 *     already plain text per the system prompt).
 *
 *   - direct (link `directUrl` set): the transcoded audio is POSTed to that
 *     URL using the link's `apiKey` as Bearer auth. Any OpenAI-style
 *     transcription endpoint works (api.openai.com, Groq, self-hosted
 *     Whisper, ...). No provider whitelist.
 *
 * The chain is walked by `runAiChain`: up to 3 attempts, next link after any
 * failure, same-link retries only for retryable failures on the last link, and
 * a timed-out link is never cooled down (one large file must not park the main
 * connection).
 */
@Injectable()
export class AudioLLMService {
  private readonly logger = new Logger(AudioLLMService.name);

  constructor(
    private readonly modelService: ModelService,
    private readonly config: ConfigService<BaseConfigInterface>,
    private readonly dumper: LLMCallDumper,
    // Both usage dependencies are @Optional() — same shape as EmbedderService —
    // so consumers that never mount the tokenusage module (and apps that bind
    // no TOKEN_USAGE_RECORDER) keep booting and simply record nothing.
    @Optional() private readonly tokenUsageService?: TokenUsageService,
    @Optional() @Inject(TOKEN_USAGE_RECORDER) private readonly tokenUsageRecorder?: TokenUsageRecorderInterface,
  ) {}

  async call(params: AudioCallParams): Promise<TranscriptionResult> {
    const ai = this.config.get<ConfigAiInterface>("ai");

    // MOCK_AI: no chain, no ffmpeg, no usage record.
    if (ai?.mock) return { text: MOCK_TRANSCRIPTION, tokenUsage: { input: 0, output: 0 }, audioSeconds: 0 };

    const timeoutMs = ai?.audio?.requestTimeoutMs ?? DEFAULT_AUDIO_REQUEST_TIMEOUT_MS;
    const temperature = params.temperature ?? 0.1;

    // Universal ffmpeg pre-normalisation, run lazily at most once per output
    // format: the JSON STT path needs WAV (some OpenRouter STT providers reject
    // mp3), chat + multipart keep mp3. Every file made is deleted in `finally`.
    const transcodes = new Map<"wav" | "mp3", TranscodeResult>();

    try {
      const { value, link } = await runAiChain<TranscriptionResult>(
        this.modelService,
        {
          type: "audio",
          usable: isUsableAudioLink,
          label: "audio-call",
          timeoutMs,
          coolOnTimeout: false,
          attempt: async (link, { signal }): Promise<AiAttemptOutcome<TranscriptionResult>> => {
            const settings = this.settingsOf(link);
            this.logger.log(
              `audio-call: connection=${link.connectionId} branch=${settings.directUrl ? "direct" : "chat"} ` +
                `provider=${settings.provider} model=${settings.model} url=${settings.url || "(default)"} ` +
                `directUrl=${settings.directUrl || "(unset)"} language=${settings.language || "(unset)"} ` +
                `audioPath=${params.audioPath} promptLength=${params.prompt.length} temperature=${temperature}`,
            );

            const outputFormat = settings.directUrl && settings.directFormat === "json" ? "wav" : "mp3";
            let transcode = transcodes.get(outputFormat);
            if (!transcode) {
              try {
                transcode = await transcodeForDirect(params.audioPath, { ...params.transcode, outputFormat, signal });
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                this.logger.error(`audio-call: ffmpeg failed for ${params.audioPath}: ${message}`);
                // A local fault the next provider cannot fix.
                return { kind: "fatal", error: new Error(`Audio LLM service error: ffmpeg failed: ${message}`) };
              }
              if (signal.aborted) {
                // Finished after the runner gave up on this attempt: nobody will
                // clean it up later, so delete it now.
                await this.cleanupTranscode(transcode);
                return { kind: "failure", failureClass: "retryable", detail: "aborted" };
              }
              transcodes.set(outputFormat, transcode);
              this.logger.log(
                `audio-call: transcode done → ${transcode.path} durationSeconds=${transcode.durationSeconds.toFixed(2)}`,
              );
            }

            return settings.directUrl
              ? this.callDirect(params, settings, transcode, signal)
              : this.callChat(params, link, settings, transcode, timeoutMs, signal);
          },
        },
        this.logger,
      );

      const settings = this.settingsOf(link);
      this.warnIfDirectPathUnbilled(link.connectionId, settings, value.tokenUsage, value.providerCost);
      // Duration for the fallback clock: the provider's own measurement when it
      // gave one (that is the number it billed), else ffmpeg's.
      await this.persistUsage(
        params,
        settings,
        value.tokenUsage,
        value.providerSeconds ?? value.audioSeconds,
        value.providerCost,
      );
      return value;
    } catch (error) {
      throw this.mapChainError(error);
    } finally {
      for (const transcode of transcodes.values()) await this.cleanupTranscode(transcode);
    }
  }

  /**
   * Speaker-diarized transcription of ONE audio file through the DIARIZE tier
   * (`ai.audioDiarize`, env `AUDIO_*_DIARIZE`). Direct JSON endpoint only —
   * there is no chat-model diarization. No transcode: the caller already
   * produced a 16 kHz mono mp3 sized under the provider's payload cap, and the
   * universal transcode would re-encode to WAV and blow through it.
   *
   * Walks a one-link chain (the `.env` diarize tier, `connectionId
   * "env:audioDiarize"`). A timeout ends the call: no same-link retry and no
   * cooldown.
   */
  async diarize(params: DiarizeCallParams): Promise<DiarizationResult> {
    const ai = this.config.get<ConfigAiInterface>("ai");

    // MOCK_AI: one placeholder segment, no "not configured" check, no record.
    if (ai?.mock) {
      return {
        text: MOCK_TRANSCRIPTION,
        segments: [{ start: 0, end: 1, text: MOCK_TRANSCRIPTION, speaker: 0 }],
        tokenUsage: { input: 0, output: 0 },
        audioSeconds: 0,
      };
    }

    const tier = ai?.audioDiarize;
    if (!tier?.directUrl) {
      throw new Error("Audio LLM service error: diarization needs AUDIO_DIRECT_URL (or AUDIO_DIRECT_URL_DIARIZE)");
    }
    if (!tier.model) throw new Error("Audio LLM service error: diarization needs AUDIO_MODEL_DIARIZE");

    const envLink: ResolvedAiCandidate = {
      source: "env",
      connectionId: DIARIZE_CONNECTION_ID,
      connectionType: "audio",
      provider: tier.provider,
      apiKey: tier.apiKey,
      model: tier.model,
      url: tier.url,
      region: tier.region,
      instance: tier.instance,
      apiVersion: tier.apiVersion,
      googleCredentialsBase64: tier.googleCredentialsBase64,
      inputCostPer1MTokens: tier.inputCostPer1MTokens,
      outputCostPer1MTokens: tier.outputCostPer1MTokens,
      costPerMinute: tier.costPerMinute,
      directUrl: tier.directUrl,
      language: tier.language,
      directFormat: tier.directFormat,
      directProvider: tier.directProvider,
    };

    try {
      const { value, link } = await runAiChain<DiarizationResult>(
        this.modelService,
        {
          type: "audio",
          chain: [envLink],
          usable: (candidate) => !!candidate.directUrl,
          label: "audio-diarize",
          timeoutMs: tier.requestTimeoutMs ?? DEFAULT_AUDIO_REQUEST_TIMEOUT_MS,
          timeoutIsRetryable: false,
          coolOnTimeout: false,
          attempt: (candidate, { signal }) => this.diarizeAttempt(params, candidate, signal),
        },
        this.logger,
      );

      const settings = this.settingsOf(link);
      this.warnIfDirectPathUnbilled(link.connectionId, settings, value.tokenUsage, value.providerCost);
      await this.persistUsage(
        params,
        settings,
        value.tokenUsage,
        value.providerSeconds ?? value.audioSeconds,
        value.providerCost,
      );
      return value;
    } catch (error) {
      if (error instanceof AiConfigurationError) {
        throw Object.assign(
          new Error("Audio LLM service error: diarization needs AUDIO_DIRECT_URL (or AUDIO_DIRECT_URL_DIARIZE)"),
          { cause: error },
        );
      }
      throw this.mapChainError(error);
    }
  }

  /** One diarization request to one link. Opens its own dumper session stamped with that link. */
  private async diarizeAttempt(
    params: DiarizeCallParams,
    link: ResolvedAiCandidate,
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<DiarizationResult>> {
    const settings = this.settingsOf(link);
    // `providerOptions` has no place on a connection link: read it from the tier.
    const providerOptions = this.config.get<ConfigAiInterface>("ai")?.audioDiarize?.providerOptions ?? {};
    const directUrl = settings.directUrl as string; // `usable` guarantees it

    this.logger.log(
      `audio-diarize: connection=${link.connectionId} provider=${settings.provider} model=${settings.model} ` +
        `directUrl=${directUrl} language=${settings.language || "(unset)"} audioPath=${params.audioPath}`,
    );

    const session: DumpSession = this.dumper.startSession({
      metadata: { nodeName: "audio_diarization", agentName: "audio_diarization", node_type: "audio_diarization" },
      model: settings.model,
      provider: settings.provider,
      temperature: 0,
    });

    try {
      const audioBuffer = await fs.promises.readFile(params.audioPath);
      const format = params.audioPath.toLowerCase().endsWith(".wav") ? "wav" : "mp3";
      const body = JSON.stringify({
        model: settings.model,
        input_audio: { data: audioBuffer.toString("base64"), format },
        response_format: "verbose_json",
        // Words as well as segments: the diarization path sometimes returns
        // every segment span as zero while the words keep theirs (see
        // spansFromWords). Same price either way.
        timestamp_granularities: ["segment", "word"],
        ...(settings.language ? { language: settings.language } : {}),
        ...(Object.keys(providerOptions).length > 0 ? { provider: { options: providerOptions } } : {}),
      });

      const response = await fetch(directUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" },
        body,
        signal,
      });
      this.logger.log(`audio-diarize: response status=${response.status} audioBytes=${audioBuffer.length}`);
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        this.logger.error(`audio-diarize: UPSTREAM ERROR — status=${response.status} body=${capDetail(bodyText)}`);
        session.close({
          finalStatus: "error",
          errorMessage: `HTTP ${response.status} — ${capDetail(bodyText)}`,
          totalTokens: { input: 0, output: 0 },
        });
        return {
          kind: "failure",
          failureClass: classifyStatus(response.status),
          status: response.status,
          detail: bodyText,
        };
      }

      const json = (await response.json().catch(() => ({}))) as {
        text?: unknown;
        language?: unknown;
        duration?: unknown;
        segments?: unknown;
        words?: unknown;
        usage?: unknown;
      };
      const text = typeof json.text === "string" ? json.text : "";
      let segments = parseDiarizedSegments(json.segments);
      if (!hasSegmentSpans(segments)) {
        const words = parseDiarizedWords(json.words);
        this.logger.warn(
          `audio-diarize: ${segments.length} segments came back without spans — ` +
            (words.length > 0
              ? `rebuilding them from ${words.length} timestamped words`
              : "and no words to rebuild from"),
        );
        if (words.length > 0) segments = spansFromWords(segments, words);
      }
      const { tokens, providerCost, providerSeconds } = parseDirectUsage(json.usage);
      const audioSeconds = usageNumber(json.duration) ?? providerSeconds ?? 0;

      this.logger.log(
        `audio-diarize: segments=${segments.length} speakers=${new Set(segments.map((s) => s.speaker)).size} ` +
          `durationSeconds=${audioSeconds} providerCost=${providerCost ?? "(not reported)"}`,
      );

      session.recordResponse({ content: text, tokenUsage: tokens });
      session.close({ finalStatus: "success", totalTokens: tokens });

      return {
        kind: "success",
        value: {
          text,
          segments,
          ...(typeof json.language === "string" ? { language: json.language } : {}),
          tokenUsage: tokens,
          audioSeconds,
          ...(providerCost !== undefined ? { providerCost } : {}),
          ...(providerSeconds !== undefined ? { providerSeconds } : {}),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 10).join("\n") : undefined;
      this.dumpUpstreamError("audio-diarize", error);
      session.close({
        finalStatus: "error",
        errorMessage: message,
        errorStack: stack,
        totalTokens: { input: 0, output: 0 },
      });
      throw error;
    }
  }

  /** The settings one attempt reads, taken from the serving link. */
  private settingsOf(link: ResolvedAiCandidate): AudioLinkSettings {
    return {
      directUrl: link.directUrl || undefined,
      directFormat: link.directFormat || undefined,
      directProvider: link.directProvider || undefined,
      language: link.language || undefined,
      apiKey: link.apiKey,
      model: link.model,
      provider: link.provider,
      url: link.url,
      inputCostPer1MTokens: link.inputCostPer1MTokens,
      outputCostPer1MTokens: link.outputCostPer1MTokens,
      costPerMinute: link.costPerMinute,
    };
  }

  /**
   * The runner's errors as this service has always thrown them: one
   * `Audio LLM service error: ` prefix, the capped detail, the runner's error as
   * `cause`. Anything else (a `fatal` ffmpeg error) passes through unchanged.
   */
  private mapChainError(error: unknown): unknown {
    if (error instanceof AiCallError) {
      return Object.assign(new Error(`Audio LLM service error: ${capDetail(error.details.detail)}`), { cause: error });
    }
    if (error instanceof AiConfigurationError) {
      return Object.assign(new Error(`Audio LLM service error: ${error.message}`), { cause: error });
    }
    return error;
  }

  private async cleanupTranscode(transcode: TranscodeResult): Promise<void> {
    await transcode.cleanup().catch((err) => {
      this.logger.warn(`audio-transcode: cleanup failed for ${transcode.path}: ${(err as Error).message}`);
    });
  }

  /**
   * Connection ids the "direct STT reports no tokens" warning has already been
   * emitted for. The audio service is a singleton, so this throttles the
   * warning to once per process per connection instead of once per utterance.
   */
  private readonly directPathUnbilledWarned = new Set<string>();

  /**
   * Makes an unbillable engine LOUD instead of silent.
   *
   * Some direct `/audio/transcriptions` engines report no usage of their own —
   * no tokens, no cost. The zero-token rule in {@link persistUsage} then writes
   * no usage record, so pointing an application at such an engine silently
   * turns transcription into completely unbilled work. Inventing a token count
   * would be a lie, so the honest fix is a warning that names the consequence,
   * the connection and the one setting that fixes it.
   *
   * NOT every direct engine is in that position: OpenRouter returns a full
   * `usage` block (tokens AND its own `cost`), which {@link parseDirectUsage}
   * reads, so those calls bill exactly and must not be warned about. The
   * warning fires only when the engine reported NOTHING billable and the
   * serving connection has no per-minute rate either.
   *
   * Emitted once per process per connection — never in the hot per-utterance
   * path beyond a set lookup.
   */
  private warnIfDirectPathUnbilled(
    connectionId: string,
    settings: AudioLinkSettings,
    tokens: { input: number; output: number },
    providerCost?: number,
  ): void {
    if (!settings.directUrl) return;
    // The engine priced the call itself — nothing to warn about.
    if ((providerCost ?? 0) > 0) return;
    if (tokens.input + tokens.output > 0) return;
    // A per-minute rate is exactly the fallback this warning asks for: with one
    // configured the duration clock bills the call.
    if ((settings.costPerMinute ?? 0) > 0) return;
    if (this.directPathUnbilledWarned.has(connectionId)) return;
    this.directPathUnbilledWarned.add(connectionId);
    this.logger.warn(
      `audio-billing: TRANSCRIPTION USAGE IS NOT BEING BILLED — the direct STT endpoint of connection ` +
        `${connectionId} (directUrl=${settings.directUrl}, model=${settings.model}) reported neither token counts ` +
        `nor a usage.cost, and the connection has no cost per minute, so every transcription it serves records ` +
        `zero usage and deducts no credits. Set a cost per minute on this connection to bill it by measured audio ` +
        `duration, or remove its direct URL to use the chat engine, which reports real tokens. ` +
        `Logged once per process per connection.`,
    );
  }

  /**
   * Records transcription usage. Attribution is opt-in — same contract as
   * `LLMService.persistUsage`: no relationship, no record, so the package stays
   * domain-agnostic. Cost and labels come from the serving link's settings
   * rather than `computeCost()`, which only knows the text tiers, hence
   * `costOverride`.
   *
   * THREE PRICING CLOCKS, in priority order:
   *
   * 0. PROVIDER COST, when the engine invoices the call itself. OpenRouter's
   *    `/audio/transcriptions` returns `usage.cost` — what it actually charged,
   *    not what we estimate it charged — so it outranks both estimates below.
   *    It is also the ONLY correct clock for a duration-priced model such as
   *    whisper-large-v3-turbo, which reports a real cost alongside ZERO tokens:
   *    the token clock prices that call at nothing and the zero-token rule then
   *    drops the record entirely, which is exactly how a full session of 665
   *    utterances once billed nobody.
   * 1. TOKENS, when the engine reports counts but no cost. The chat engine
   *    counts the audio itself as input tokens, so this is the truer measure
   *    wherever a provider cost is unavailable.
   * 2. DURATION, when the engine reports neither and the link's
   *    `costPerMinute` is set. A pure estimate, and the last line of defence:
   *    without it an engine that reports nothing records NOTHING, silently
   *    turning transcription into unbilled work.
   *
   * They are never combined — billing one call by two clocks would charge it
   * twice. A call that reports no cost, no tokens and no priced duration still
   * records nothing, because `recordTokenUsage` floors every row at
   * `minCreditsPerRecord` and such a row would invent a charge for work nobody
   * can measure. That case is what {@link warnIfDirectPathUnbilled} shouts
   * about.
   *
   * Only successful calls are recorded: a failed call has no serving link and
   * reports no usage.
   *
   * FLOOR-EXEMPT (`applyMinimum: false`), same rationale as EmbedderService:
   * transcription is per-utterance, not per-request. A session averages a few
   * hundred segments and can exceed a thousand, each truly worth a fraction of
   * a credit, so applying the per-record floor to every one of them would bill
   * a large multiple of the real cost.
   *
   * Writes through the application-provided `TOKEN_USAGE_RECORDER` when one is
   * bound, falling back to the module-local `TokenUsageService` otherwise (see
   * the token's docblock for why package code must use this seam).
   *
   * Never throws: a persistence failure logs a warning and the transcription
   * result stands.
   */
  private async persistUsage(
    params: { tokenUsageType?: string; relationshipId?: string; relationshipType?: string; usageId?: string },
    settings: AudioLinkSettings,
    tokens: { input: number; output: number },
    audioSeconds?: number,
    providerCost?: number,
  ): Promise<void> {
    if (!params.relationshipId || !params.relationshipType) return;

    const recorder = this.tokenUsageRecorder ?? this.tokenUsageService;
    if (!recorder) return;

    const costPerMinute = settings.costPerMinute ?? 0;
    const hasProviderCost = (providerCost ?? 0) > 0;
    const hasTokens = tokens.input + tokens.output > 0;
    const billableSeconds = audioSeconds ?? 0;

    // Nothing measurable to bill by: no invoice from the provider, no tokens,
    // no priced duration. Recording here would invent a charge (see the floor
    // note above), so the honest outcome is no row — and a loud warning from
    // warnIfDirectPathUnbilled.
    if (!hasProviderCost && !hasTokens && (costPerMinute <= 0 || billableSeconds <= 0)) return;

    // Strictly ordered, never combined. The provider's own figure is measured
    // rather than estimated, so it wins outright; tokens beat duration for the
    // same reason one rung down.
    const cost = hasProviderCost
      ? (providerCost as number)
      : hasTokens
        ? (tokens.input * (settings.inputCostPer1MTokens ?? 0) +
            tokens.output * (settings.outputCostPer1MTokens ?? 0)) /
          1_000_000
        : (billableSeconds / 60) * costPerMinute;

    // Which clock priced this row. Three clocks can produce three different
    // numbers for the same audio (a provider invoice, our token rates, our
    // per-minute rate), and nothing on the TokenUsage node records which one
    // ran — so without this line a disputed bill cannot be traced back to the
    // basis it was calculated on.
    this.logger.log(
      `audio-billing: clock=${hasProviderCost ? "provider-cost" : hasTokens ? "tokens" : "duration"} ` +
        `cost=${cost} tokensIn=${tokens.input} tokensOut=${tokens.output} seconds=${billableSeconds} ` +
        `model=${settings.model} provider=${settings.provider}`,
    );

    try {
      await recorder.recordTokenUsage({
        tokens,
        type: params.tokenUsageType ?? DEFAULT_AUDIO_TOKEN_USAGE_TYPE,
        relationshipId: params.relationshipId,
        relationshipType: params.relationshipType,
        costOverride: cost,
        applyMinimum: false,
        // Priced with costOverride at the serving link's rate (or per minute),
        // so the recorder cannot infer the tier — name it explicitly.
        model: settings.model,
        provider: settings.provider,
        ...(params.usageId ? { id: params.usageId } : {}),
      });
    } catch (err) {
      this.logger.warn(`Transcription usage persistence failed — continuing: ${String(err)}`);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Chat-LLM engine (link `directUrl` unset)
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * One chat-engine attempt on `link`. Errors propagate untouched to the
   * runner, which classifies them.
   */
  private async callChat(
    params: AudioCallParams,
    link: ResolvedAiCandidate,
    settings: AudioLinkSettings,
    transcode: TranscodeResult,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<TranscriptionResult>> {
    const temperature = params.temperature ?? 0.1;
    const session: DumpSession = this.dumper.startSession({
      metadata: {
        nodeName: "audio_transcription",
        agentName: "audio_transcription",
        node_type: "audio_transcription",
      },
      model: settings.model,
      provider: settings.provider,
      temperature,
    });

    try {
      const audioBuffer = await fs.promises.readFile(transcode.path);
      const audioBase64 = audioBuffer.toString("base64");

      // Send the prompt as a SystemMessage (instruction) and the audio in its own
      // HumanMessage (data). Mixing both in a single user message caused some
      // audio-chat models (e.g. OpenAI gpt-audio-mini) to treat the text as the
      // primary request and respond as a chat assistant — refusing to transcribe.
      const messages = [
        new SystemMessage(params.prompt),
        new HumanMessage({
          content: [{ type: "input_audio", input_audio: { data: audioBase64, format: "mp3" } }],
        }),
      ];

      const baseModel = this.modelService.buildChatModelForCandidate(link, {
        temperature,
        purpose: "audio",
        timeoutMs,
      });

      this.logger.log(
        `audio-chat: invoking connection=${link.connectionId} model=${settings.model} provider=${settings.provider} ` +
          `format=mp3 audioBase64Bytes=${audioBase64.length}`,
      );

      // Plain invoke — no structured output. OpenAI's gpt-audio* family
      // explicitly rejects `response_format: json_schema`, and for transcription
      // we only want the text content anyway. The system prompt instructs the
      // model to return plain text; the response.content is exactly that.
      const response = (await baseModel.invoke(messages, { signal })) as unknown as ChatInvokeResponse;

      const text = extractText(response.content);
      const input = response.usage_metadata?.input_tokens ?? 0;
      const output = response.usage_metadata?.output_tokens ?? 0;
      const finishReason = response.response_metadata?.finish_reason;
      this.logger.log(
        `audio-chat: invoke returned textLength=${text.length} ` +
          `tokensIn=${input} tokensOut=${output} finishReason=${finishReason ?? "(none)"}`,
      );

      session.recordResponse({
        content: text,
        tokenUsage: { input, output },
        finishReason,
      });
      session.close({ finalStatus: "success", totalTokens: { input, output } });
      return {
        kind: "success",
        value: {
          text,
          tokenUsage: { input, output },
          audioSeconds: transcode.durationSeconds,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 10).join("\n") : undefined;
      this.dumpUpstreamError("audio-chat", error);
      session.close({
        finalStatus: "error",
        errorMessage: message,
        errorStack: stack,
        totalTokens: { input: 0, output: 0 },
      });
      throw error;
    }
  }

  /**
   * Dump the full upstream error for diagnostics. LangChain wraps the openai
   * SDK's APIError which carries the upstream body in `.error` (or
   * `.response.data` depending on transport); without printing it we only see
   * the generic "400 Provider returned error" wrapper from OpenRouter, hiding
   * the real OpenAI rejection underneath.
   */
  private dumpUpstreamError(prefix: string, error: unknown): void {
    const e = error as Record<string, unknown> & {
      status?: number;
      message?: string;
      cause?: unknown;
      response?: { status?: number; data?: unknown; headers?: unknown };
      error?: unknown;
      headers?: unknown;
    };
    const parts: string[] = [];
    parts.push(`message="${e?.message ?? "(none)"}"`);
    parts.push(`status=${e?.status ?? e?.response?.status ?? "n/a"}`);
    if (e?.error !== undefined) {
      try {
        parts.push(`error=${JSON.stringify(e.error)}`);
      } catch {
        parts.push(`error=(unserializable: ${String(e.error)})`);
      }
    }
    if (e?.response?.data !== undefined) {
      try {
        parts.push(`response.data=${JSON.stringify(e.response.data)}`);
      } catch {
        parts.push(`response.data=(unserializable)`);
      }
    }
    if (e?.cause !== undefined) {
      try {
        parts.push(`cause=${JSON.stringify(e.cause)}`);
      } catch {
        parts.push(`cause=${String(e.cause)}`);
      }
    }
    this.logger.error(`${prefix}: UPSTREAM ERROR — ${capDetail(parts.join(" | "))}`);

    // Best-effort full dump including non-enumerable properties.
    try {
      const own = Object.getOwnPropertyNames(e);
      const dump: Record<string, unknown> = {};
      for (const k of own) dump[k] = (e as Record<string, unknown>)[k];
      this.logger.error(`${prefix}: FULL ERROR DUMP — ${capDetail(JSON.stringify(dump))}`);
    } catch {
      /* swallow circular */
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Direct engine (link `directUrl` set) — OpenAI-style /audio/transcriptions
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * One direct-engine attempt. A non-2xx answer is a `failure` classified by
   * its status; a thrown error (network) propagates to the runner.
   */
  private async callDirect(
    params: AudioCallParams,
    settings: AudioLinkSettings,
    transcode: TranscodeResult,
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<TranscriptionResult>> {
    const directUrl = settings.directUrl as string; // narrowed by the caller

    const session: DumpSession = this.dumper.startSession({
      metadata: {
        nodeName: "audio_transcription",
        agentName: "audio_transcription",
        node_type: "audio_transcription",
      },
      model: settings.model,
      provider: settings.provider,
      temperature: params.temperature ?? 0.1,
    });

    try {
      const audioBuffer = await fs.promises.readFile(transcode.path);

      // Request shape is CONFIG-DRIVEN (the link's directFormat) — never inferred:
      //   - "json"      → OpenRouter-style: JSON body with base64 `input_audio`
      //                   (no biasing prompt — a dedicated STT needs none).
      //   - "multipart" → OpenAI / self-hosted Whisper: multipart form-data (default).
      let headers: Record<string, string>;
      let body: string | FormData;
      if (settings.directFormat === "json") {
        // OpenRouter STT: the documented "complete working example" is ONLY the
        // required fields (model + input_audio). Optional language/temperature get
        // forwarded to the provider and some reject them (→ "Provider returned
        // 400"), so we keep the body minimal. `data` is raw base64, NOT a data URI.
        // `format` matches the transcode output (wav for STT). `directProvider`
        // pins a provider (e.g. "Together") to route around dead ones (Groq's
        // whisper-large-v3 endpoint 400s everything).
        const audioFormat = transcode.path.endsWith(".wav") ? "wav" : "mp3";
        headers = { Authorization: `Bearer ${settings.apiKey}`, "Content-Type": "application/json" };
        body = JSON.stringify({
          model: settings.model,
          input_audio: { data: audioBuffer.toString("base64"), format: audioFormat },
          ...(settings.directProvider
            ? { provider: { order: [settings.directProvider], allow_fallbacks: false } }
            : {}),
        });
      } else {
        const formData = new FormData();
        formData.append("file", new Blob([new Uint8Array(audioBuffer)], { type: "audio/mpeg" }), "audio.mp3");
        formData.append("model", settings.model);
        formData.append("prompt", params.prompt);
        if (settings.language) formData.append("language", settings.language);
        formData.append("temperature", String(params.temperature ?? 0.1));
        formData.append("response_format", "json");
        headers = { Authorization: `Bearer ${settings.apiKey}` };
        body = formData;
      }

      this.logger.log(
        `audio-direct: POST ${directUrl} format=${settings.directFormat || "multipart"} model=${settings.model} ` +
          `language=${settings.language || "(unset)"} audioBytes=${audioBuffer.length} provider=${settings.provider}`,
      );

      const response = await fetch(directUrl, { method: "POST", headers, body, signal });

      this.logger.log(`audio-direct: response status=${response.status}`);

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        this.logger.error(`audio-direct: UPSTREAM ERROR — status=${response.status} body=${capDetail(bodyText)}`);
        session.close({
          finalStatus: "error",
          errorMessage: `HTTP ${response.status} — ${capDetail(bodyText)}`,
          totalTokens: { input: 0, output: 0 },
        });
        return {
          kind: "failure",
          failureClass: classifyStatus(response.status),
          status: response.status,
          detail: bodyText,
        };
      }

      const json = (await response.json().catch(() => ({}))) as { text?: unknown; usage?: unknown };
      const text = typeof json.text === "string" ? json.text : "";

      // The usage block is the engine's own accounting: OpenRouter reports
      // `{seconds, input_tokens, output_tokens, cost}`, cost being what it
      // actually charged. Reading it is what makes this path billable at all.
      // Endpoints that report nothing yield {0,0}/undefined and fall through to
      // the per-minute clock.
      const { tokens, providerCost, providerSeconds } = parseDirectUsage(json.usage);

      this.logger.log(
        `audio-direct: usage tokensIn=${tokens.input} tokensOut=${tokens.output} ` +
          `providerCost=${providerCost ?? "(not reported)"} providerSeconds=${providerSeconds ?? "(not reported)"} ` +
          `generationId=${response.headers?.get?.("x-generation-id") ?? "(none)"}`,
      );

      session.recordResponse({ content: text, tokenUsage: tokens });
      session.close({ finalStatus: "success", totalTokens: tokens });
      return {
        kind: "success",
        value: {
          text,
          tokenUsage: tokens,
          audioSeconds: transcode.durationSeconds,
          ...(providerCost !== undefined ? { providerCost } : {}),
          ...(providerSeconds !== undefined ? { providerSeconds } : {}),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? (error.stack ?? "").split("\n").slice(0, 10).join("\n") : undefined;
      session.close({
        finalStatus: "error",
        errorMessage: message,
        errorStack: stack,
        totalTokens: { input: 0, output: 0 },
      });
      throw error;
    }
  }
}

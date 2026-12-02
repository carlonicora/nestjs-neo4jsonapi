import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { TOKEN_USAGE_RECORDER, TokenUsageRecorderInterface } from "../../../common/tokens";
import { BaseConfigInterface, ConfigAiInterface } from "../../../config/interfaces";
import { TokenUsageType } from "../../../foundations/tokenusage/enums/tokenusage.type";
import { TokenUsageService } from "../../../foundations/tokenusage/services/tokenusage.service";
import { AiCallError, AiConfigurationError } from "../errors/ai-call.error";
import { DecisionCallError, DecisionConfigurationError } from "../errors/decision-call.error";
import { AiConnectionType, ResolvedAiCandidate } from "../interfaces/ai-candidate.interface";
import { MOCK_SERVED_BY } from "../interfaces/ai-served-by.interface";
import {
  DECISION_DEFAULT_URLS,
  DecisionAnswer,
  DecisionParseOutcome,
  DecisionQuestion,
  DecisionRequest,
  DecisionResult,
  DecisionWireUsage,
  isDecisionProvider,
  unhandledQuestionType,
} from "../interfaces/decision.interface";
import { buildOpenAiDecisionBody, parseOpenAiDecisionResponse } from "./decision/openai.translator";
import {
  buildOpenRouterDecisionBody,
  isOpenRouterQuestionRefusal,
  parseOpenRouterDecisionResponse,
} from "./decision/openrouter.translator";
import { decisionRoutingBlock } from "./decision/openrouter-routing";
import { AiAttemptOutcome, AiChainResult, runAiChain } from "./ai-chain-runner";
import { capDetail, classifyStatus } from "./ai-failure";
import { ModelService } from "./model.service";

const DECISION_CONNECTION_TYPE: AiConnectionType = "decision";

/** Per-attempt timeout. Attempts (3), same-link delays (1 s, 2 s) and jitter are the runner's defaults. */
const CALL_TIMEOUT_MS = 30_000;

const MAX_QUESTIONS = 400;
const KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const IMAGE_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,/;
const MIN_LEVELS = 2;
const MAX_LEVELS = 10;

/** What a successful attempt carries back through the runner. */
interface AttemptSuccess {
  answers: Record<string, DecisionAnswer>;
  usage: DecisionWireUsage;
}

/**
 * Decision calls: one input, several named questions (yes/no, pick one,
 * score), one typed answer per question with its probability.
 *
 * Decision models are not chat models, so this service does not build a chat
 * model: it POSTs to the provider's decisions endpoint through `fetch`, like
 * the image, audio and document-reading services. Provider, model and key come
 * only from the "decision" connection chain
 * (`ModelService.getCandidatesForType`): admin AiConnections first, the
 * AI_DECISION_* env block last. There is NO fallback onto the AI_* chat block.
 *
 * Failures retry, quality never: only a failed attempt (transport error,
 * timeout, retryable status, unreadable body) is retried, through the shared
 * `runAiChain` walk (3 attempts per call). Every link the call failed on with
 * a retryable or broken failure is cooled down once, when the call returns or
 * throws.
 *
 * The caller applies thresholds: the service never turns a probability into
 * a boolean, and never invents an answer when the call fails.
 */
@Injectable()
export class DecisionLLMService {
  private readonly logger = new Logger(DecisionLLMService.name);

  constructor(
    private readonly modelService: ModelService,
    private readonly config: ConfigService<BaseConfigInterface>,
    private readonly tokenUsageService: TokenUsageService,
    // Optional application-provided sink for usage records. See
    // TOKEN_USAGE_RECORDER in common/tokens.ts: when bound, usage is written
    // through the app's implementation; otherwise the package TokenUsageService.
    @Optional() @Inject(TOKEN_USAGE_RECORDER) private readonly tokenUsageRecorder?: TokenUsageRecorderInterface,
  ) {}

  /**
   * Asks every question of the request in one provider call.
   *
   * @throws Error when the request is invalid (even under MOCK_AI)
   * @throws DecisionConfigurationError when no usable decision connection exists
   * @throws DecisionCallError when every attempt failed; carries the last attempt's details
   */
  async decide(request: DecisionRequest): Promise<DecisionResult> {
    this.validate(request);
    const label = this.labelOf(request);
    const questionKeys = Object.keys(request.questions);

    if (this.config.get<ConfigAiInterface>("ai")?.mock) {
      const answers = this.mockAnswers(request.questions);
      this.logAnswers(answers, label);
      this.logger.log(
        `Decision call${label}: provider=mock model=mock questions=${questionKeys.length} inputTokens=0 durationMs=0 attempts=0`,
      );
      return {
        answers,
        usage: { input: 0, cached: 0 },
        provider: MOCK_SERVED_BY.provider,
        model: MOCK_SERVED_BY.model,
        connectionId: MOCK_SERVED_BY.connectionId,
      };
    }

    const startedAt = Date.now();
    let result: AiChainResult<AttemptSuccess>;
    try {
      result = await runAiChain<AttemptSuccess>(
        this.modelService,
        {
          type: DECISION_CONNECTION_TYPE,
          usable: (candidate) => this.isUsable(candidate, label),
          label: `Decision call${label}`,
          timeoutMs: CALL_TIMEOUT_MS,
          attempt: (link, ctx) => this.attempt(request, link, ctx.isSameLinkRetry, label, ctx.signal),
          hooks: {
            onAttemptFailed: ({ link, attempt, maxAttempts, failureClass, status, detail }) =>
              this.logger.warn(
                `Decision attempt ${attempt}/${maxAttempts}${label} failed (${failureClass}): ` +
                  `provider=${link.provider} model=${link.model} connection=${link.connectionId} ` +
                  `status=${status ?? "none"} detail=${capDetail(detail)}`,
              ),
            onCallFailed: ({ link, attempts, status, detail, durationMs }) =>
              this.logger.error(
                `Decision call${label} failed: provider=${link.provider} model=${link.model} ` +
                  `connection=${link.connectionId} questions=${questionKeys.length} durationMs=${durationMs} ` +
                  `inputTokens=0 attempts=${attempts} status=${status ?? "none"} detail=${capDetail(detail)}`,
              ),
          },
        },
        this.logger,
        (ms) => this.sleep(ms),
      );
    } catch (error) {
      if (error instanceof AiConfigurationError) throw new DecisionConfigurationError();
      if (error instanceof AiCallError) {
        const { provider, model, connectionId, status, detail, attempts } = error.details;
        throw new DecisionCallError({ provider, model, connectionId, status, detail, attempts });
      }
      throw error;
    }

    const { value: outcome, link, attempts } = result;
    const usage = this.resultUsage(outcome.usage);
    this.logAnswers(outcome.answers, label);
    this.logger.log(
      `Decision call${label}: provider=${link.provider} model=${link.model} questions=${questionKeys.length} ` +
        `inputTokens=${usage.input} durationMs=${Date.now() - startedAt} attempts=${attempts}`,
    );
    await this.recordUsage(request, link, outcome.usage);
    return {
      answers: outcome.answers,
      usage,
      provider: link.provider,
      model: link.model,
      connectionId: link.connectionId,
    };
  }

  /** One POST to one link, classified. Never throws. */
  private async attempt(
    request: DecisionRequest,
    link: ResolvedAiCandidate,
    isSameLinkRetry: boolean,
    label: string,
    signal: AbortSignal,
  ): Promise<AiAttemptOutcome<AttemptSuccess>> {
    const provider = link.provider;
    // isUsable admits only decision providers; this narrows the type and guards a direct call.
    if (!isDecisionProvider(provider)) {
      return {
        kind: "fatal",
        error: new Error(`Decision connection ${link.connectionId} has unsupported provider "${link.provider}"`),
      };
    }
    const body =
      provider === "openrouter"
        ? buildOpenRouterDecisionBody(
            request,
            link.model,
            decisionRoutingBlock({ region: link.region, allowFallbacks: link.allowFallbacks }, isSameLinkRetry),
          )
        : buildOpenAiDecisionBody(request, link.model);
    const baseUrl = (link.url || DECISION_DEFAULT_URLS[provider]).replace(/\/+$/, "");

    let status: number | undefined;
    let text: string;
    try {
      const response = await fetch(`${baseUrl}/decisions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${link.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      status = response.status;
      text = await response.text();
      if (!response.ok) {
        if (provider === "openrouter" && isOpenRouterQuestionRefusal(response.status, text)) {
          this.logger.debug(`Decision call${label}: the provider refused a question (HTTP ${status}): ${text}`);
          return this.refusedAll(request, { input: 0, cached: 0 });
        }
        return { kind: "failure", failureClass: classifyStatus(response.status), status, detail: text };
      }
    } catch (error) {
      // A network error has no status, even when it happens while reading the
      // body after the headers arrived. A timeout is decided by the runner,
      // which owns the signal ("timed out after 30000 ms").
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "failure", failureClass: "retryable", status: undefined, detail };
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      return { kind: "failure", failureClass: "retryable", status, detail: text };
    }

    const outcome: DecisionParseOutcome =
      provider === "openrouter"
        ? parseOpenRouterDecisionResponse(parsedBody, request.questions)
        : parseOpenAiDecisionResponse(parsedBody, request.questions);

    switch (outcome.kind) {
      case "answers":
        if (outcome.ignoredKeys.length > 0) {
          this.logger.debug(`Decision call${label}: ignored unrequested answer keys ${outcome.ignoredKeys.join(", ")}`);
        }
        return { kind: "success", value: { answers: outcome.answers, usage: outcome.usage } };
      case "refusedWhole":
        this.logger.debug(`Decision call${label}: the provider refused the whole request`);
        return this.refusedAll(request, outcome.usage);
      default:
        // The failure detail is the response body itself (spec: "detail (response body ...)").
        this.logger.debug(`Decision call${label}: unreadable response (${outcome.detail})`);
        return { kind: "failure", failureClass: "retryable", status, detail: text };
    }
  }

  /**
   * The provider declined the input itself: every requested key is notAnswered/refused and the
   * call returns normally, with no retry and no cooldown (the input is the problem, not the link).
   */
  private refusedAll(request: DecisionRequest, usage: DecisionWireUsage): AiAttemptOutcome<AttemptSuccess> {
    const answers: Record<string, DecisionAnswer> = {};
    for (const key of Object.keys(request.questions)) answers[key] = { type: "notAnswered", reason: "refused" };
    return { kind: "success", value: { answers, usage } };
  }

  /**
   * A link is usable when provider, model and key are set and the provider is
   * one this service speaks. Half-configured links are dropped silently; an
   * unknown provider is a configuration mistake and is logged.
   */
  private isUsable(candidate: ResolvedAiCandidate, label: string): boolean {
    if (!candidate.provider || !candidate.model || !candidate.apiKey) return false;
    if (!isDecisionProvider(candidate.provider)) {
      this.logger.error(
        `Decision connection${label} ${candidate.connectionId} has unsupported provider "${candidate.provider}" — skipped`,
      );
      return false;
    }
    return true;
  }

  private resultUsage(usage: DecisionWireUsage): DecisionResult["usage"] {
    return {
      input: usage.input,
      cached: usage.cached,
      ...(this.isReportedCost(usage.cost) ? { cost: usage.cost } : {}),
    };
  }

  private isReportedCost(cost: number | undefined): cost is number {
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
  }

  /**
   * Records usage when the caller attributed the call. Never throws. The
   * provider's reported cost wins (0 included); otherwise the serving link's
   * own rates price the call, never the chat tier's. Decision calls are never
   * floored at the per-record minimum.
   */
  private async recordUsage(request: DecisionRequest, link: ResolvedAiCandidate, usage: DecisionWireUsage) {
    const { relationshipId, relationshipType } = request;
    if (!relationshipId && !relationshipType) return;
    if (!relationshipId || !relationshipType) {
      this.logger.warn(
        `Decision call${this.labelOf(request)}: relationshipId and relationshipType must be given together — usage not recorded`,
      );
      return;
    }
    const cost = this.isReportedCost(usage.cost) ? usage.cost : undefined;
    const hasCost = cost !== undefined;
    if (usage.input + usage.cached <= 0 && !(hasCost && cost > 0)) return;

    try {
      // Built as a variable rather than inline so `rates` reaches the package
      // TokenUsageService without widening the published
      // TokenUsageRecorderInterface (same as LLMService.persistUsage).
      const record = {
        tokens: { input: usage.input, output: 0, cached: usage.cached },
        type: request.tokenUsageType ?? TokenUsageType.Decision,
        relationshipId,
        relationshipType,
        model: link.model,
        provider: link.provider,
        applyMinimum: false,
        ...(hasCost
          ? { costOverride: cost }
          : {
              rates: {
                inputCostPer1MTokens: link.inputCostPer1MTokens ?? 0,
                cachedInputCostPer1MTokens: link.cachedInputCostPer1MTokens ?? 0,
                outputCostPer1MTokens: 0,
              },
            }),
      };
      await (this.tokenUsageRecorder ?? this.tokenUsageService).recordTokenUsage(record);
    } catch (error) {
      this.logger.warn(
        `Decision call${this.labelOf(request)}: TokenUsage persistence failed — continuing: ${String(error)}`,
      );
    }
  }

  private mockAnswers(questions: DecisionRequest["questions"]): Record<string, DecisionAnswer> {
    const answers: Record<string, DecisionAnswer> = {};
    for (const [key, question] of Object.entries(questions)) {
      switch (question.type) {
        case "yesNo":
          answers[key] = { type: "yesNo", probability: 0.5 };
          break;
        case "pickOne": {
          const keys = Object.keys(question.options);
          const probabilities = Object.fromEntries(keys.map((k) => [k, 1 / keys.length]));
          answers[key] = { type: "pickOne", choice: keys[0], probabilities };
          break;
        }
        case "score": {
          const level = Math.floor((question.levels.length - 1) / 2);
          const probabilities = question.levels.map((_, index) => (index === level ? 1 : 0));
          answers[key] = { type: "score", score: level, level, probabilities };
          break;
        }
        default:
          unhandledQuestionType(question);
      }
    }
    return answers;
  }

  private logAnswers(answers: Record<string, DecisionAnswer>, label: string): void {
    for (const [key, answer] of Object.entries(answers)) {
      let detail: string;
      switch (answer.type) {
        case "yesNo":
          detail = `probability=${answer.probability}`;
          break;
        case "pickOne":
          detail = `choice=${answer.choice} probability=${answer.probabilities[answer.choice]}`;
          break;
        case "score":
          detail = `score=${answer.score} level=${answer.level} probability=${answer.probabilities[answer.level]}`;
          break;
        default:
          detail = `reason=${answer.reason}`;
      }
      this.logger.debug(`Decision answer${label}: key=${key} type=${answer.type} ${detail}`);
    }
  }

  /** Caller label for every log line: " [agent/node]", or "" when no metadata. */
  private labelOf(request: DecisionRequest): string {
    const parts = [request.metadata?.agentName, request.metadata?.nodeName].filter((part) => !!part);
    return parts.length > 0 ? ` [${parts.join("/")}]` : "";
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Rejects a malformed request with a plain Error, before any network call. */
  private validate(request: DecisionRequest): void {
    const blank = (value: unknown) => typeof value !== "string" || value.trim().length === 0;

    if (blank(request?.input)) throw new Error("Decision request: input must be a non-empty string");
    if (request.image !== undefined && (typeof request.image !== "string" || !IMAGE_PATTERN.test(request.image))) {
      throw new Error("Decision request: image must be an inline data URL (data:image/...;base64,...)");
    }

    const questions = request.questions;
    if (!questions || typeof questions !== "object") throw new Error("Decision request: questions are required");
    const entries = Object.entries(questions);
    if (entries.length < 1) throw new Error("Decision request: at least one question is required");
    if (entries.length > MAX_QUESTIONS) {
      throw new Error(`Decision request: at most ${MAX_QUESTIONS} questions are allowed`);
    }

    for (const [key, question] of entries as [string, DecisionQuestion][]) {
      if (!KEY_PATTERN.test(key)) throw new Error(`Decision request: invalid question key "${key}"`);
      if (blank(question?.instructions)) throw new Error(`Decision question "${key}": instructions must not be empty`);

      switch (question.type) {
        case "yesNo":
          if (question.trueMeans !== undefined && blank(question.trueMeans)) {
            throw new Error(`Decision question "${key}": trueMeans must not be empty`);
          }
          if (question.falseMeans !== undefined && blank(question.falseMeans)) {
            throw new Error(`Decision question "${key}": falseMeans must not be empty`);
          }
          break;
        case "pickOne": {
          const options = Object.entries(question.options ?? {});
          if (options.length < 2) throw new Error(`Decision question "${key}": pickOne needs at least 2 options`);
          for (const [optionKey, description] of options) {
            if (!KEY_PATTERN.test(optionKey)) {
              throw new Error(`Decision question "${key}": invalid option key "${optionKey}"`);
            }
            if (blank(description)) {
              throw new Error(`Decision question "${key}": option "${optionKey}" needs a description`);
            }
          }
          break;
        }
        case "score": {
          const levels = Array.isArray(question.levels) ? question.levels : [];
          if (levels.length < MIN_LEVELS || levels.length > MAX_LEVELS) {
            throw new Error(`Decision question "${key}": score needs ${MIN_LEVELS} to ${MAX_LEVELS} levels`);
          }
          if (levels.some((level) => blank(level))) {
            throw new Error(`Decision question "${key}": level labels must not be empty`);
          }
          if (new Set(levels).size !== levels.length) {
            throw new Error(`Decision question "${key}": level labels must be unique`);
          }
          break;
        }
        default:
          throw new Error(
            `Decision question "${key}": unknown type "${String((question as { type?: unknown })?.type)}"`,
          );
      }
    }
  }
}

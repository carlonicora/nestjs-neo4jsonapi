import { Logger } from "@nestjs/common";
import { AiCallError, AiConfigurationError } from "../errors/ai-call.error";
import { AiConnectionType, ResolvedAiCandidate } from "../interfaces/ai-candidate.interface";
import {
  AiFailureClass,
  capDetail,
  classifyError,
  isTimeoutError,
  isTransientNetworkError,
  statusOf,
} from "./ai-failure";
import type { ModelService } from "./model.service";

/** What one attempt against one link produced. */
export type AiAttemptOutcome<T> =
  | { kind: "success"; value: T }
  | { kind: "failure"; failureClass: AiFailureClass; status?: number; detail: string; noCooldown?: boolean }
  | { kind: "fatal"; error: unknown };

export interface AiChainOptions<T> {
  /** The connection type; the chain is `getCandidatesForType(type, usable)`. Names the call in errors. */
  type: AiConnectionType;
  /** Explicit chain used instead of resolving `type`: `usable` applies, the cooling skip does not. */
  chain?: ResolvedAiCandidate[];
  /** Predicate a link must pass to be called. */
  usable?: (link: ResolvedAiCandidate) => boolean;
  /** Text printed at the start of every log line. */
  label: string;
  /** Per-attempt timeout; the runner owns an AbortController and passes its signal. */
  timeoutMs: number;
  /** Default 3. */
  maxAttempts?: number;
  /** Delays before same-link retries; default [1000, 2000], plus up to 500 ms jitter. */
  retryDelaysMs?: number[];
  /** Default true; false treats a timed-out attempt as rejected (next link if any, no same-link retry). */
  timeoutIsRetryable?: boolean;
  /** Default true; false never cools a link down for a timeout. */
  coolOnTimeout?: boolean;
  /** One call to one link. */
  attempt: (
    link: ResolvedAiCandidate,
    ctx: { isSameLinkRetry: boolean; signal: AbortSignal },
  ) => Promise<AiAttemptOutcome<T>>;
  /** When given, the runner does not write the matching log line itself. */
  hooks?: {
    onAttemptFailed?: (info: {
      link: ResolvedAiCandidate;
      attempt: number;
      maxAttempts: number;
      failureClass: AiFailureClass;
      status?: number;
      detail: string;
    }) => void;
    onCallFailed?: (info: {
      link: ResolvedAiCandidate;
      attempts: number;
      status?: number;
      detail: string;
      durationMs: number;
    }) => void;
  };
}

export interface AiChainResult<T> {
  value: T;
  /** The link that produced `value`. */
  link: ResolvedAiCandidate;
  attempts: number;
}

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAYS_MS = [1000, 2000];
const RETRY_JITTER_MS = 500;

interface NormalisedFailure {
  failureClass: AiFailureClass;
  status?: number;
  detail: string;
  noCooldown: boolean;
  timedOut: boolean;
}

type SettledAttempt<T> =
  { kind: "success"; value: T } | { kind: "failure"; failure: NormalisedFailure } | { kind: "fatal"; error: unknown };

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Walks one AI connection chain for one call.
 *
 * The chain is resolved once at the start (or `options.chain`, filtered by
 * `usable`). After a failure the walk moves to the next link if there is one;
 * on the last link only a retryable failure is retried, after the next delay
 * (the delay schedule counts same-link retries only). The walk stops at
 * `maxAttempts`, even when links remain untried. Every link that failed
 * retryable or broken (and not `noCooldown`), or timed out with
 * `coolOnTimeout`, is cooled down once through
 * `ModelService.notifyCandidateFailure` when the call ends, whichever way it
 * ends. A `fatal` outcome is rethrown unchanged at once.
 *
 * @throws AiConfigurationError when no usable link exists (no network call)
 * @throws AiCallError when every attempt failed; carries the last attempt's details
 */
export async function runAiChain<T>(
  modelService: ModelService,
  options: AiChainOptions<T>,
  logger: Logger,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<AiChainResult<T>> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`runAiChain: maxAttempts must be an integer of 1 or more, got ${maxAttempts}`);
  }
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const coolOnTimeout = options.coolOnTimeout ?? true;

  const chain = options.chain
    ? options.chain.filter((link) => !options.usable || options.usable(link))
    : options.usable
      ? modelService.getCandidatesForType(options.type, options.usable)
      : modelService.getCandidatesForType(options.type);
  if (chain.length === 0) throw new AiConfigurationError(options.type);

  const startedAt = Date.now();
  const linksToCool = new Set<ResolvedAiCandidate>();
  let linkIndex = 0;
  let sameLinkRetries = 0;
  let previousConnectionId: string | undefined;
  let lastFailure: NormalisedFailure | undefined;
  let lastLink: ResolvedAiCandidate = chain[0];
  let attempts = 0;

  try {
    while (attempts < maxAttempts) {
      const link = chain[linkIndex];
      const isSameLinkRetry = previousConnectionId === link.connectionId;
      attempts++;
      lastLink = link;
      previousConnectionId = link.connectionId;

      const outcome = await runOneAttempt(options, link, isSameLinkRetry);
      if (outcome.kind === "fatal") throw outcome.error;
      if (outcome.kind === "success") return { value: outcome.value, link, attempts };

      const failure = outcome.failure;
      lastFailure = failure;
      const cools = failure.timedOut ? coolOnTimeout : !failure.noCooldown && failure.failureClass !== "rejected";
      if (cools) linksToCool.add(link);

      if (options.hooks?.onAttemptFailed) {
        options.hooks.onAttemptFailed({
          link,
          attempt: attempts,
          maxAttempts,
          failureClass: failure.failureClass,
          status: failure.status,
          detail: failure.detail,
        });
      } else {
        logger.warn(
          `${options.label} attempt ${attempts}/${maxAttempts} failed (${failure.failureClass}): ` +
            `provider=${link.provider} model=${link.model} connection=${link.connectionId} ` +
            `status=${failure.status ?? "none"} detail=${capDetail(failure.detail)}`,
        );
      }

      if (attempts >= maxAttempts) break;
      if (linkIndex < chain.length - 1) {
        linkIndex++;
      } else if (failure.failureClass === "retryable") {
        const delay = retryDelaysMs.length > 0 ? retryDelaysMs[Math.min(sameLinkRetries, retryDelaysMs.length - 1)] : 0;
        sameLinkRetries++;
        await sleep(delay + Math.random() * RETRY_JITTER_MS);
      } else {
        break;
      }
    }

    // Unreachable: maxAttempts >= 1 and every attempt that does not return records a failure.
    if (!lastFailure) throw new AiConfigurationError(options.type);
    const failure = lastFailure;
    const durationMs = Date.now() - startedAt;
    if (options.hooks?.onCallFailed) {
      options.hooks.onCallFailed({
        link: lastLink,
        attempts,
        status: failure.status,
        detail: failure.detail,
        durationMs,
      });
    } else {
      logger.error(
        `${options.label} failed: provider=${lastLink.provider} model=${lastLink.model} ` +
          `connection=${lastLink.connectionId} attempts=${attempts} status=${failure.status ?? "none"} ` +
          `detail=${capDetail(failure.detail)}`,
      );
    }
    throw new AiCallError({
      type: options.type,
      provider: lastLink.provider,
      model: lastLink.model,
      connectionId: lastLink.connectionId,
      status: failure.status,
      detail: failure.detail,
      attempts,
    });
  } finally {
    for (const link of linksToCool) modelService.notifyCandidateFailure(link);
  }
}

/**
 * One attempt raced against the runner's own timer, so an attempt that
 * ignores the signal still ends at the timeout (its late result is ignored).
 * A result returned before the timer fired is kept.
 */
async function runOneAttempt<T>(
  options: AiChainOptions<T>,
  link: ResolvedAiCandidate,
  isSameLinkRetry: boolean,
): Promise<SettledAttempt<T>> {
  const timeoutIsRetryable = options.timeoutIsRetryable ?? true;
  const timeoutFailure = (): SettledAttempt<T> => ({
    kind: "failure",
    failure: {
      failureClass: timeoutIsRetryable ? "retryable" : "rejected",
      status: undefined,
      detail: `timed out after ${options.timeoutMs} ms`,
      noCooldown: false,
      timedOut: true,
    },
  });

  const controller = new AbortController();
  let settled = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      controller.abort();
      resolve({ kind: "timeout" });
    }, options.timeoutMs);
  });

  const call = new Promise<AiAttemptOutcome<T>>((resolve) =>
    resolve(options.attempt(link, { isSameLinkRetry, signal: controller.signal })),
  ).then(
    (outcome) => {
      if (!timedOut) settled = true;
      return { kind: "outcome" as const, outcome };
    },
    (error: unknown) => {
      if (!timedOut) settled = true;
      return { kind: "thrown" as const, error };
    },
  );

  try {
    const raced = await Promise.race([call, timeout]);
    if (raced.kind === "timeout" || timedOut) return timeoutFailure();
    if (raced.kind === "thrown") {
      // An error carrying an HTTP status (a 408 or 504 whose text says "timeout"
      // included) is classified by that status, and a transient network error
      // (ETIMEDOUT included) by classifyError; only a remaining SDK timeout, which
      // fires with the per-attempt timeout given to the client, counts as the
      // runner's own timeout.
      const status = statusOf(raced.error);
      if (status === undefined && !isTransientNetworkError(raced.error) && isTimeoutError(raced.error))
        return timeoutFailure();
      return {
        kind: "failure",
        failure: {
          failureClass: classifyError(raced.error),
          status,
          detail: raced.error instanceof Error ? raced.error.message : String(raced.error),
          noCooldown: false,
          timedOut: false,
        },
      };
    }
    const outcome = raced.outcome;
    if (outcome.kind === "success") return { kind: "success", value: outcome.value };
    if (outcome.kind === "fatal") return { kind: "fatal", error: outcome.error };
    return {
      kind: "failure",
      failure: {
        failureClass: outcome.failureClass,
        status: outcome.status,
        detail: outcome.detail,
        noCooldown: outcome.noCooldown === true,
        timedOut: false,
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

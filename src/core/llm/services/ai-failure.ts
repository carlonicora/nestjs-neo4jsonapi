/**
 * The shared failure classifier for every AI call that walks a connection
 * chain (`runAiChain`). One rule for every service, so a status means the same
 * thing whichever modality saw it.
 */

/**
 * How one failed attempt is handled.
 * - retryable: the same link may be retried (last link only); the link cools down.
 * - broken: the connection itself is wrong (auth, payment, missing model); the link cools down.
 * - rejected: the provider refused this request; the link stays healthy.
 */
export type AiFailureClass = "retryable" | "broken" | "rejected";

/** Longest `detail` printed in a log line or an error message. */
const MAX_DETAIL_LENGTH = 500;

/**
 * Network-level error codes that say "the request never reached a working
 * provider" — the class of failure another attempt can actually fix.
 */
const TRANSIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
]);

/**
 * True for the abort a request timeout raises, whichever layer raised it — the
 * OpenAI SDK's `APIConnectionTimeoutError`, undici's `TimeoutError`/
 * `AbortError` DOMException, or a LangChain wrapper around either. Matched on
 * name and message because the concrete class differs per transport.
 */
export function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    name === "APIConnectionTimeoutError" ||
    /aborted due to timeout|timed? ?out|Request was aborted/i.test(message)
  );
}

/**
 * True for a failure that means the request never reached a working provider,
 * and is therefore worth another attempt: a DNS/socket-level error code, an
 * HTTP 429 or 5xx, or the message text either of those arrives as.
 *
 * All three are checked because the same failure wears different clothes per
 * transport: undici puts the code on `error.cause.code` behind a bare
 * `TypeError: fetch failed`, the OpenAI SDK puts the status on the error and
 * the code in the message, and LangChain re-wraps both in a plain `Error`.
 *
 * Deliberately NOT transient: a stall that burned its whole deadline
 * ({@link LLMTimeoutError}), a refusal (402/403), a malformed request (400) or
 * a parse failure. Those either already had their retry (`call()` re-issues a
 * timed-out attempt once, escalating the OpenRouter pin) or will fail
 * identically forever. {@link classifyError} builds on this rule, so the chain
 * runner and LLMService agree on what a transient failure looks like.
 *
 * Exported as a standalone function (with {@link LLMService} keeping a private
 * method that delegates to it) so the other modality services — which have no
 * `LLMService` dependency and must not grow one — classify a failure by exactly
 * the same rule before failing a connection over to the next candidate.
 */
export function isTransientNetworkError(err: unknown): boolean {
  if (err === undefined || err === null) return false;
  const candidate = err as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  const cause = candidate.cause as { code?: unknown; status?: unknown } | undefined;

  const codes = [candidate.code, cause?.code];
  if (codes.some((code) => typeof code === "string" && TRANSIENT_ERROR_CODES.has(code))) return true;

  const statuses = [candidate.status, candidate.statusCode, candidate.response?.status, cause?.status];
  if (statuses.some((status) => typeof status === "number" && (status === 429 || (status >= 500 && status <= 599))))
    return true;

  const own = err instanceof Error ? err.message : String(err);
  const causeMessage = cause instanceof Error ? cause.message : "";
  const haystack = `${own} ${causeMessage}`.toLowerCase();

  for (const code of TRANSIENT_ERROR_CODES) if (haystack.includes(code.toLowerCase())) return true;

  return (
    haystack.includes("socket hang up") ||
    haystack.includes("fetch failed") ||
    haystack.includes("network error") ||
    haystack.includes("econnaborted") ||
    // 429 / rate limiting — matched as a whole word so a token count never
    // reads as a status code.
    /\b429\b/.test(haystack) ||
    haystack.includes("rate limit") ||
    haystack.includes("resource exhausted") ||
    haystack.includes("too many requests") ||
    // 5xx. Only the codes providers actually emit, again whole-word: a blanket
    // /5\d\d/ would retry "context length 512 exceeded" forever.
    /\b(500|502|503|504|529)\b/.test(haystack) ||
    haystack.includes("internal server error") ||
    haystack.includes("bad gateway") ||
    haystack.includes("service unavailable") ||
    haystack.includes("gateway timeout") ||
    haystack.includes("overloaded")
  );
}

/** 408, 429 and 5xx are retryable; 401-404 mean the connection is broken; every other status is a rejection. */
export function classifyStatus(status: number): AiFailureClass {
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return "retryable";
  if (status === 401 || status === 402 || status === 403 || status === 404) return "broken";
  return "rejected";
}

/** The first numeric HTTP status on the error or its `cause` (`status`, `statusCode`, `response.status`). */
export function statusOf(error: unknown): number | undefined {
  const read = (value: unknown): number | undefined => {
    if (value === null || typeof value !== "object") return undefined;
    const candidate = value as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
    for (const status of [candidate.status, candidate.statusCode, candidate.response?.status]) {
      if (typeof status === "number" && Number.isFinite(status)) return status;
    }
    return undefined;
  };
  return read(error) ?? read((error as { cause?: unknown } | null | undefined)?.cause);
}

/**
 * Classifies an error thrown inside an attempt: a numeric status on the error or
 * its cause wins (`classifyStatus`); then a transient network error is
 * retryable; anything else is rejected. Timeouts are not decided here: the
 * runner knows when its own timer fired.
 */
export function classifyError(error: unknown): AiFailureClass {
  const status = statusOf(error);
  if (status !== undefined) return classifyStatus(status);
  if (isTransientNetworkError(error)) return "retryable";
  return "rejected";
}

/**
 * The form of a failure detail fit for a log line or an error message: every
 * URL loses its query string (signed URLs carry credentials), then the text is
 * capped at 500 characters.
 */
export function capDetail(detail: string): string {
  const stripped = String(detail ?? "").replace(/(https?:\/\/[^\s?#"'<>]*)\?[^\s#"'<>]*/gi, "$1");
  return stripped.length > MAX_DETAIL_LENGTH ? stripped.slice(0, MAX_DETAIL_LENGTH) : stripped;
}

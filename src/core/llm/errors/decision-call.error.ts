import { capDetail } from "../services/ai-failure";

/**
 * Thrown by `DecisionLLMService.decide` when the call ends without an answer. Carries the
 * last attempt's provider, model, connection, HTTP status (undefined for a timeout or a
 * network error) and detail (response body or error message), plus the attempt count.
 * `details.detail` keeps the full text; the message carries it capped (URL query strings
 * removed, at most 500 characters).
 */
export class DecisionCallError extends Error {
  constructor(
    readonly details: {
      provider: string;
      model: string;
      connectionId: string;
      status?: number;
      detail: string;
      attempts: number;
    },
  ) {
    super(
      `Decision call failed after ${details.attempts} attempt(s): ${details.provider}/${details.model} ${details.status === undefined ? "" : `${details.status} `}${capDetail(details.detail)}`,
    );
    this.name = "DecisionCallError";
  }
}

/**
 * Thrown by `DecisionLLMService.decide` when no usable decision connection exists (no admin
 * link and no complete AI_DECISION_* configuration). No network call is made.
 */
export class DecisionConfigurationError extends Error {
  constructor() {
    super("No usable decision AI connection configured");
    this.name = "DecisionConfigurationError";
  }
}

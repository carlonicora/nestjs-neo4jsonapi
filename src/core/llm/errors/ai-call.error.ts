import { AiConnectionType } from "../interfaces/ai-candidate.interface";
import { capDetail } from "../services/ai-failure";

/**
 * Thrown by `runAiChain` when no usable link of the type exists (after the
 * `usable` filter). No network call is made.
 */
export class AiConfigurationError extends Error {
  constructor(readonly type: AiConnectionType) {
    super(`No usable ${type} AI connection configured`);
    this.name = "AiConfigurationError";
  }
}

/**
 * Thrown by `runAiChain` when every attempt failed. Carries the last attempt's
 * link, HTTP status (undefined for a timeout or a network error), the FULL
 * detail text and the attempt count. The message carries the capped detail
 * (URL query strings removed, at most 500 characters).
 */
export class AiCallError extends Error {
  constructor(
    readonly details: {
      type: AiConnectionType;
      provider: string;
      model: string;
      connectionId: string;
      status?: number;
      detail: string;
      attempts: number;
    },
  ) {
    super(
      `${details.type} AI call failed after ${details.attempts} attempt(s): ${details.provider}/${details.model} ` +
        `${details.status !== undefined ? `${details.status} ` : ""}${capDetail(details.detail)}`,
    );
    this.name = "AiCallError";
  }
}

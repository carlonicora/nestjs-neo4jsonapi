/**
 * Decision model call: one input, several named questions, one typed answer per question.
 * Provider wire shapes never leave the translators in services/decision.
 */

export type DecisionQuestion =
  | { type: "yesNo"; instructions: string; trueMeans?: string; falseMeans?: string }
  | { type: "pickOne"; instructions: string; options: Record<string, string> } // key -> description, >= 2
  | { type: "score"; instructions: string; levels: string[] }; // ordered low -> high, 2..10

export interface DecisionRequest {
  input: string; // text; JSON is passed as text by the caller
  image?: string; // inline data URL only (data:image/...;base64,...)
  questions: Record<string, DecisionQuestion>; // key: 1-64 chars [A-Za-z0-9_-]
  // usage attribution, same opt-in rule as LLMService.call: no relationship -> nothing recorded
  relationshipId?: string;
  relationshipType?: string;
  tokenUsageType?: string; // defaults to TokenUsageType.Decision
  metadata?: { agentName?: string; nodeName?: string }; // caller label, printed in every decision log line
}

export type DecisionAnswer =
  | { type: "yesNo"; probability: number } // P(true), 0..1
  | { type: "pickOne"; choice: string; probabilities: Record<string, number> }
  | { type: "score"; score: number; level: number; probabilities: number[] }
  | { type: "notAnswered"; reason: "refused" | "missing" | "unexpected" };

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>; // one entry for EVERY requested key
  usage: { input: number; cached: number; cost?: number };
  provider: string;
  model: string;
  connectionId: string;
}

export type DecisionProvider = "openai" | "openrouter";
export const DECISION_PROVIDERS: readonly DecisionProvider[] = ["openai", "openrouter"];

/** True when `provider` is one the decision service speaks. */
export function isDecisionProvider(provider: string | undefined): provider is DecisionProvider {
  return (DECISION_PROVIDERS as readonly (string | undefined)[]).includes(provider);
}

/**
 * Exhaustiveness check for a switch over a question type: a new
 * DecisionQuestion type that a switch does not handle fails to compile.
 */
export function unhandledQuestionType(question: never): never {
  throw new Error(`Decision question: unhandled type "${String((question as { type?: unknown })?.type)}"`);
}
export const DECISION_DEFAULT_URLS: Record<DecisionProvider, string> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/alpha",
};

/** Raw usage read from a provider body. `input`/`cached`: missing or non-finite → 0. `cost` only when the provider reported a finite number >= 0. */
export interface DecisionWireUsage {
  input: number;
  cached: number;
  cost?: number;
}

/** What a translator's parser returns for one 2xx body. `ignoredKeys`: answer keys that were not requested (the service logs them at debug). */
export type DecisionParseOutcome =
  | { kind: "answers"; answers: Record<string, DecisionAnswer>; ignoredKeys: string[]; usage: DecisionWireUsage }
  | { kind: "refusedWhole"; usage: DecisionWireUsage }
  | { kind: "unreadable"; detail: string };

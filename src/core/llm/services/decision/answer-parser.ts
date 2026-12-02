import type { DecisionAnswer, DecisionRequest, DecisionWireUsage } from "../../interfaces/decision.interface";

/**
 * One provider answer after the translator removed the wire shape. `probabilities` keys:
 * pickOne → option key; score → level index as a decimal string ("0", "1", ...). A translator
 * sets type "other" for anything it cannot map, so the parser yields "unexpected".
 */
export interface NormalisedAnswer {
  key: string;
  type: "yesNo" | "pickOne" | "score" | "refusal" | "other";
  probability?: unknown;
  choice?: unknown;
  probabilities?: Record<string, unknown>;
}

const SUM_MIN = 0.99;
const SUM_MAX = 1.01;

const UNEXPECTED: DecisionAnswer = { type: "notAnswered", reason: "unexpected" };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isProbability = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/** Reads the provider's usage block. Missing or non-finite counts become 0; cost only when finite and >= 0. */
export function readDecisionUsage(usage: unknown): DecisionWireUsage {
  const block = isRecord(usage) ? usage : {};
  const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const details = isRecord(block.input_tokens_details) ? block.input_tokens_details : {};
  const result: DecisionWireUsage = { input: count(block.input_tokens), cached: count(details.cached_tokens) };
  if (typeof block.cost === "number" && Number.isFinite(block.cost) && block.cost >= 0) result.cost = block.cost;
  return result;
}

/** Validates a probability record against exactly the expected keys; returns null when it does not fit. */
function readProbabilities(
  probabilities: Record<string, unknown> | undefined,
  expectedKeys: string[],
): Record<string, number> | null {
  if (!isRecord(probabilities)) return null;
  const keys = Object.keys(probabilities);
  if (keys.length !== expectedKeys.length) return null;
  const result: Record<string, number> = {};
  let sum = 0;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(probabilities, key)) return null;
    const value = probabilities[key];
    if (!isProbability(value)) return null;
    result[key] = value;
    sum += value;
  }
  if (sum < SUM_MIN || sum > SUM_MAX) return null;
  return result;
}

function toAnswer(question: DecisionRequest["questions"][string], answer: NormalisedAnswer): DecisionAnswer {
  if (answer.type === "refusal") return { type: "notAnswered", reason: "refused" };
  if (answer.type !== question.type) return UNEXPECTED;

  switch (question.type) {
    case "yesNo":
      return isProbability(answer.probability) ? { type: "yesNo", probability: answer.probability } : UNEXPECTED;
    case "pickOne": {
      const optionKeys = Object.keys(question.options);
      if (typeof answer.choice !== "string" || !optionKeys.includes(answer.choice)) return UNEXPECTED;
      const probabilities = readProbabilities(answer.probabilities, optionKeys);
      if (!probabilities) return UNEXPECTED;
      return { type: "pickOne", choice: answer.choice, probabilities };
    }
    case "score": {
      const indexes = question.levels.map((_, index) => String(index));
      const record = readProbabilities(answer.probabilities, indexes);
      if (!record) return UNEXPECTED;
      const probabilities = indexes.map((index) => record[index]);
      const score = probabilities.reduce((total, probability, index) => total + index * probability, 0);
      return { type: "score", score, level: Math.round(score), probabilities };
    }
    default:
      return UNEXPECTED;
  }
}

/**
 * Turns normalised provider answers into one DecisionAnswer for every requested key.
 * No answer → missing; refusal → refused; anything that does not fit its question, or a key
 * answered more than once → unexpected (never clamped). Unrequested keys are returned in
 * ignoredKeys and left out of answers.
 */
export function toDecisionAnswers(
  normalised: NormalisedAnswer[],
  questions: DecisionRequest["questions"],
): { answers: Record<string, DecisionAnswer>; ignoredKeys: string[] } {
  const byKey = new Map<string, NormalisedAnswer[]>();
  const ignoredKeys: string[] = [];

  for (const answer of normalised) {
    if (!Object.prototype.hasOwnProperty.call(questions, answer.key)) {
      if (!ignoredKeys.includes(answer.key)) ignoredKeys.push(answer.key);
      continue;
    }
    byKey.set(answer.key, [...(byKey.get(answer.key) ?? []), answer]);
  }

  const answers: Record<string, DecisionAnswer> = {};
  for (const [key, question] of Object.entries(questions)) {
    const found = byKey.get(key);
    if (!found) answers[key] = { type: "notAnswered", reason: "missing" };
    else if (found.length > 1) answers[key] = UNEXPECTED;
    else answers[key] = toAnswer(question, found[0]);
  }

  return { answers, ignoredKeys };
}

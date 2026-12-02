import {
  type DecisionParseOutcome,
  type DecisionRequest,
  unhandledQuestionType,
} from "../../interfaces/decision.interface";
import { NormalisedAnswer, isRecord, readDecisionUsage, toDecisionAnswers } from "./answer-parser";
import { foldYesNoMeanings } from "./openai.translator";

/** Request body for OpenRouter POST {url}/decisions. `routing` (from decisionRoutingBlock) becomes the top-level provider. */
export function buildOpenRouterDecisionBody(
  request: DecisionRequest,
  model: string,
  routing?: { provider: { order: string[]; allow_fallbacks: boolean } },
): Record<string, unknown> {
  const state = request.image
    ? [request.input, { type: "image_url", image_url: { url: request.image } }]
    : request.input;

  const questions: Record<string, Record<string, unknown>> = {};
  for (const [name, question] of Object.entries(request.questions)) {
    switch (question.type) {
      case "yesNo": {
        const both = question.trueMeans !== undefined && question.falseMeans !== undefined;
        questions[name] = both
          ? {
              type: "noul",
              instructions: question.instructions,
              criteria: { true: question.trueMeans, false: question.falseMeans },
            }
          : {
              type: "noul",
              instructions: foldYesNoMeanings(question.instructions, question.trueMeans, question.falseMeans),
            };
        break;
      }
      case "pickOne":
        questions[name] = { type: "choice", instructions: question.instructions, criteria: { ...question.options } };
        break;
      case "score":
        questions[name] = { type: "score", instructions: question.instructions, criteria: [...question.levels] };
        break;
      default:
        unhandledQuestionType(question);
    }
  }

  return { model, state, questions, ...(routing ?? {}) };
}

const REFUSAL_MARKERS = ["content_filter", "moderation"];

const isRefusalError = (error: unknown): boolean =>
  isRecord(error) &&
  [error.code, error.type].some(
    (value) =>
      (typeof value === "string" || typeof value === "number") &&
      REFUSAL_MARKERS.some((marker) => String(value).includes(marker)),
  );

const QUESTION_REFUSAL_PATTERN = /refused to answer question/i;

/**
 * OpenRouter reports a model's refusal of one question as an HTTP 502 for the whole request,
 * with an error message like: OpenAI refused to answer question "colour" (seen live, 2026-12-02).
 * Such a body is a refusal of the input, not an outage: true when the 502 body carries that message.
 */
export function isOpenRouterQuestionRefusal(status: number, bodyText: string): boolean {
  if (status !== 502) return false;
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return false;
  }
  if (!isRecord(body) || !isRecord(body.error)) return false;
  return typeof body.error.message === "string" && QUESTION_REFUSAL_PATTERN.test(body.error.message);
}

function normalise(key: string, answer: unknown): NormalisedAnswer {
  if (!isRecord(answer)) return { key, type: "other" };
  const probabilities = isRecord(answer.probabilities) ? answer.probabilities : undefined;
  switch (answer.type) {
    case "noul":
      return { key, type: "yesNo", probability: answer.noul };
    case "choice":
      return { key, type: "pickOne", choice: answer.choice, probabilities };
    case "score":
      return { key, type: "score", probabilities };
    case "refusal":
      return { key, type: "refusal" };
    default:
      return { key, type: "other" };
  }
}

/**
 * Reads a 2xx OpenRouter decisions body. A top-level error whose code or type contains
 * content_filter or moderation is a whole-request refusal; any other error, a non-object body
 * or a missing answers object is unreadable.
 */
export function parseOpenRouterDecisionResponse(
  body: unknown,
  questions: DecisionRequest["questions"],
): DecisionParseOutcome {
  if (!isRecord(body)) return { kind: "unreadable", detail: "response body is not a JSON object" };

  const usage = readDecisionUsage(body.usage);
  if (body.error !== undefined && body.error !== null) {
    if (isRefusalError(body.error)) return { kind: "refusedWhole", usage };
    return { kind: "unreadable", detail: `response carries an error: ${JSON.stringify(body.error)}` };
  }
  if (!isRecord(body.answers)) return { kind: "unreadable", detail: "response has no answers object" };

  const normalised = Object.entries(body.answers).map(([key, answer]) => normalise(key, answer));
  return { kind: "answers", ...toDecisionAnswers(normalised, questions), usage };
}

import {
  type DecisionParseOutcome,
  type DecisionRequest,
  unhandledQuestionType,
} from "../../interfaces/decision.interface";
import { NormalisedAnswer, isRecord, readDecisionUsage, toDecisionAnswers } from "./answer-parser";

/** Appends the given yes/no meanings to the instructions, one line each, only the ones given. */
export function foldYesNoMeanings(instructions: string, trueMeans?: string, falseMeans?: string): string {
  const lines: string[] = [];
  if (trueMeans !== undefined) lines.push(`True means: ${trueMeans}`);
  if (falseMeans !== undefined) lines.push(`False means: ${falseMeans}`);
  return lines.length ? `${instructions}\n\n${lines.join("\n")}` : instructions;
}

/** Request body for OpenAI POST {url}/decisions. */
export function buildOpenAiDecisionBody(request: DecisionRequest, model: string): Record<string, unknown> {
  const input = request.image
    ? [
        {
          role: "user",
          content: [
            { type: "input_text", text: request.input },
            { type: "input_image", image_url: request.image },
          ],
        },
      ]
    : request.input;

  const questions = Object.entries(request.questions).map(([name, question]) => {
    switch (question.type) {
      case "yesNo":
        return {
          name,
          type: "predicate",
          instructions: foldYesNoMeanings(question.instructions, question.trueMeans, question.falseMeans),
        };
      case "pickOne":
        return {
          name,
          type: "choice",
          instructions: question.instructions,
          choices: Object.entries(question.options).map(([value, description]) => ({ value, description })),
        };
      case "score":
        return {
          name,
          type: "score",
          instructions: question.instructions,
          levels: question.levels.map((label) => ({ label })),
        };
      default:
        return unhandledQuestionType(question);
    }
  });

  return { model, input, questions };
}

/** Turns an OpenAI probabilities array into a record, or "other" when a value repeats or does not fit. */
function probabilityRecord(
  probabilities: unknown,
  valueFits: (value: unknown) => boolean,
): Record<string, unknown> | "other" | undefined {
  if (!Array.isArray(probabilities)) return undefined;
  const record: Record<string, unknown> = {};
  for (const entry of probabilities) {
    if (!isRecord(entry) || !valueFits(entry.value)) return "other";
    const key = String(entry.value);
    if (Object.prototype.hasOwnProperty.call(record, key)) return "other";
    record[key] = entry.probability;
  }
  return record;
}

function normalise(answer: Record<string, unknown>, name: string): NormalisedAnswer {
  switch (answer.type) {
    case "predicate":
      return { key: name, type: "yesNo", probability: answer.probability };
    case "choice": {
      const probabilities = probabilityRecord(answer.probabilities, (value) => typeof value === "string");
      if (probabilities === "other") return { key: name, type: "other" };
      return { key: name, type: "pickOne", choice: answer.choice, probabilities };
    }
    case "score": {
      const probabilities = probabilityRecord(answer.probabilities, (value) => Number.isInteger(value));
      if (probabilities === "other") return { key: name, type: "other" };
      return { key: name, type: "score", probabilities };
    }
    case "refusal":
      return { key: name, type: "refusal" };
    default:
      return { key: name, type: "other" };
  }
}

/**
 * Reads a 2xx OpenAI decisions body. A top-level refusal is a whole-request refusal; any
 * other error, a non-object body or a missing answers array is unreadable. Answers are keyed
 * by name; a name answered twice becomes "other" (unexpected).
 */
export function parseOpenAiDecisionResponse(
  body: unknown,
  questions: DecisionRequest["questions"],
): DecisionParseOutcome {
  if (!isRecord(body)) return { kind: "unreadable", detail: "response body is not a JSON object" };

  const usage = readDecisionUsage(body.usage);
  if (body.refusal !== undefined && body.refusal !== null) return { kind: "refusedWhole", usage };
  if (body.error !== undefined && body.error !== null)
    return { kind: "unreadable", detail: `response carries an error: ${JSON.stringify(body.error)}` };
  if (!Array.isArray(body.answers)) return { kind: "unreadable", detail: "response has no answers array" };

  const named = body.answers.filter(
    (answer): answer is Record<string, unknown> & { name: string } =>
      isRecord(answer) && typeof answer.name === "string",
  );
  const counts = new Map<string, number>();
  for (const answer of named) counts.set(answer.name, (counts.get(answer.name) ?? 0) + 1);

  const normalised: NormalisedAnswer[] = [];
  const seen = new Set<string>();
  for (const answer of named) {
    if ((counts.get(answer.name) ?? 0) > 1) {
      if (!seen.has(answer.name)) normalised.push({ key: answer.name, type: "other" });
      seen.add(answer.name);
      continue;
    }
    normalised.push(normalise(answer, answer.name));
  }

  return { kind: "answers", ...toDecisionAnswers(normalised, questions), usage };
}

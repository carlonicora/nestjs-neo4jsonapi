import { describe, expect, it } from "vitest";
import type { DecisionRequest } from "../../../interfaces/decision.interface";
import {
  buildOpenRouterDecisionBody,
  isOpenRouterQuestionRefusal,
  parseOpenRouterDecisionResponse,
} from "../openrouter.translator";

describe("isOpenRouterQuestionRefusal", () => {
  const refusal = JSON.stringify({ error: { message: 'OpenAI refused to answer question "colour"', code: 502 } });

  it("is true for a 502 whose error message says a question was refused", () => {
    expect(isOpenRouterQuestionRefusal(502, refusal)).toBe(true);
  });

  it("is false for any other status with the same body", () => {
    expect(isOpenRouterQuestionRefusal(500, refusal)).toBe(false);
    expect(isOpenRouterQuestionRefusal(400, refusal)).toBe(false);
  });

  it("is false for a 502 with another error message", () => {
    expect(isOpenRouterQuestionRefusal(502, JSON.stringify({ error: { message: "upstream", code: 502 } }))).toBe(false);
  });

  it("is false for a 502 whose body is not JSON or has no error object", () => {
    expect(isOpenRouterQuestionRefusal(502, "Bad Gateway")).toBe(false);
    expect(isOpenRouterQuestionRefusal(502, JSON.stringify({ message: "refused to answer question" }))).toBe(false);
  });
});

const IMAGE = "data:image/png;base64,iVBORw0KGgo=";

const questions: DecisionRequest["questions"] = {
  yes: { type: "yesNo", instructions: "Is it raining?" },
  pick: { type: "pickOne", instructions: "Which colour?", options: { red: "Warm", blue: "Cold" } },
  rate: { type: "score", instructions: "How loud?", levels: ["quiet", "normal", "loud"] },
};

const request = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => ({
  input: "The sky is grey.",
  questions,
  ...overrides,
});

const wireQuestions = (body: Record<string, unknown>) => body.questions as Record<string, Record<string, unknown>>;

describe("buildOpenRouterDecisionBody", () => {
  it("sets the model", () => {
    expect(buildOpenRouterDecisionBody(request(), "typesafe/jev-1.14").model).toBe("typesafe/jev-1.14");
  });

  it("sends text-only input as a plain state string", () => {
    expect(buildOpenRouterDecisionBody(request(), "m").state).toBe("The sky is grey.");
  });

  it("sends text and image as a state array with an image_url part", () => {
    expect(buildOpenRouterDecisionBody(request({ image: IMAGE }), "m").state).toEqual([
      "The sky is grey.",
      { type: "image_url", image_url: { url: IMAGE } },
    ]);
  });

  it("sends questions as an object keyed by name", () => {
    const body = buildOpenRouterDecisionBody(request(), "m");
    expect(Array.isArray(body.questions)).toBe(false);
    expect(Object.keys(wireQuestions(body))).toEqual(["yes", "pick", "rate"]);
  });

  it("maps yesNo to noul with no criteria when no meanings are given", () => {
    expect(wireQuestions(buildOpenRouterDecisionBody(request(), "m")).yes).toEqual({
      type: "noul",
      instructions: "Is it raining?",
    });
  });

  it("maps yesNo with both meanings to noul criteria true and false", () => {
    const body = buildOpenRouterDecisionBody(
      request({ questions: { yes: { type: "yesNo", instructions: "Is it?", trueMeans: "X", falseMeans: "Y" } } }),
      "m",
    );
    expect(wireQuestions(body).yes).toEqual({
      type: "noul",
      instructions: "Is it?",
      criteria: { true: "X", false: "Y" },
    });
  });

  it("folds a single true meaning into the instructions, with no criteria", () => {
    const body = buildOpenRouterDecisionBody(
      request({ questions: { yes: { type: "yesNo", instructions: "Is it?", trueMeans: "X" } } }),
      "m",
    );
    expect(wireQuestions(body).yes).toEqual({ type: "noul", instructions: "Is it?\n\nTrue means: X" });
  });

  it("folds a single false meaning into the instructions, with no criteria", () => {
    const body = buildOpenRouterDecisionBody(
      request({ questions: { yes: { type: "yesNo", instructions: "Is it?", falseMeans: "Y" } } }),
      "m",
    );
    expect(wireQuestions(body).yes).toEqual({ type: "noul", instructions: "Is it?\n\nFalse means: Y" });
  });

  it("maps pickOne to choice with criteria keyed by option", () => {
    expect(wireQuestions(buildOpenRouterDecisionBody(request(), "m")).pick).toEqual({
      type: "choice",
      instructions: "Which colour?",
      criteria: { red: "Warm", blue: "Cold" },
    });
  });

  it("maps score to score with criteria as the ordered levels", () => {
    expect(wireQuestions(buildOpenRouterDecisionBody(request(), "m")).rate).toEqual({
      type: "score",
      instructions: "How loud?",
      criteria: ["quiet", "normal", "loud"],
    });
  });

  it("has no provider block without routing", () => {
    expect(buildOpenRouterDecisionBody(request(), "m")).not.toHaveProperty("provider");
  });

  it("merges the routing argument as the top-level provider", () => {
    const body = buildOpenRouterDecisionBody(request(), "m", { provider: { order: ["eu"], allow_fallbacks: false } });
    expect(body.provider).toEqual({ order: ["eu"], allow_fallbacks: false });
  });
});

const goodAnswers = {
  yes: { type: "noul", noul: 0.8, confidence: 0.6 },
  pick: { type: "choice", choice: "red", probabilities: { red: 0.6, blue: 0.4 } },
  rate: { type: "score", score: 42, probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 }, legend: { "0": "quiet" } },
};

const usage = { input_tokens: 120, output_tokens: 3, cost: 0.0004, input_tokens_details: { cached_tokens: 20 } };

describe("parseOpenRouterDecisionResponse", () => {
  it("reads noul, choice and score answers", () => {
    const outcome = parseOpenRouterDecisionResponse({ id: "x", answers: goodAnswers, usage }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.yes).toEqual({ type: "yesNo", probability: 0.8 });
    expect(outcome.answers.pick).toEqual({ type: "pickOne", choice: "red", probabilities: { red: 0.6, blue: 0.4 } });
    const rate = outcome.answers.rate;
    if (rate.type !== "score") throw new Error("expected score");
    expect(rate.probabilities).toEqual([0.1, 0.2, 0.7]);
    expect(rate.score).toBeCloseTo(1.6, 10);
    expect(rate.level).toBe(2);
  });

  it("turns a per-question refusal into notAnswered refused", () => {
    const outcome = parseOpenRouterDecisionResponse(
      { answers: { ...goodAnswers, yes: { type: "refusal" } }, usage },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.yes).toEqual({ type: "notAnswered", reason: "refused" });
    expect(outcome.answers.pick.type).toBe("pickOne");
  });

  it("lists unrequested answer keys in ignoredKeys", () => {
    const outcome = parseOpenRouterDecisionResponse(
      { answers: { ...goodAnswers, other: { type: "noul", noul: 0.1 } } },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.ignoredKeys).toEqual(["other"]);
  });

  it("reads usage with the reported cost", () => {
    const outcome = parseOpenRouterDecisionResponse({ answers: goodAnswers, usage }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.usage).toEqual({ input: 120, cached: 20, cost: 0.0004 });
  });

  it("keeps a reported cost of 0 as cost 0", () => {
    const outcome = parseOpenRouterDecisionResponse({ answers: goodAnswers, usage: { ...usage, cost: 0 } }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.usage).toEqual({ input: 120, cached: 20, cost: 0 });
  });

  it("leaves cost out when the provider reports none", () => {
    const { cost: _cost, ...withoutCost } = usage;
    const outcome = parseOpenRouterDecisionResponse({ answers: goodAnswers, usage: withoutCost }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.usage).toEqual({ input: 120, cached: 20 });
    expect(outcome.usage).not.toHaveProperty("cost");
  });

  it("reads a missing usage block as zeros", () => {
    const outcome = parseOpenRouterDecisionResponse({ answers: goodAnswers }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.usage).toEqual({ input: 0, cached: 0 });
  });

  it("reads a content_filter error as a whole-request refusal", () => {
    expect(parseOpenRouterDecisionResponse({ error: { code: "content_filter" } }, questions)).toEqual({
      kind: "refusedWhole",
      usage: { input: 0, cached: 0 },
    });
  });

  it("reads a moderation error type as a whole-request refusal, keeping usage", () => {
    expect(
      parseOpenRouterDecisionResponse({ error: { type: "moderation_flagged", message: "flagged" }, usage }, questions),
    ).toEqual({ kind: "refusedWhole", usage: { input: 120, cached: 20, cost: 0.0004 } });
  });

  it("reads any other error as unreadable", () => {
    expect(parseOpenRouterDecisionResponse({ error: { code: 502, message: "upstream" } }, questions).kind).toBe(
      "unreadable",
    );
  });

  it.each([null, "text", 42, [goodAnswers]])("reads a non-object body %j as unreadable", (body) => {
    expect(parseOpenRouterDecisionResponse(body, questions).kind).toBe("unreadable");
  });

  it("reads a body with no answers object as unreadable", () => {
    expect(parseOpenRouterDecisionResponse({ usage }, questions).kind).toBe("unreadable");
    expect(parseOpenRouterDecisionResponse({ answers: [goodAnswers.yes] }, questions).kind).toBe("unreadable");
  });
});

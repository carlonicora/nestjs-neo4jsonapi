import { describe, expect, it } from "vitest";
import type { DecisionRequest } from "../../../interfaces/decision.interface";
import { buildOpenAiDecisionBody, parseOpenAiDecisionResponse } from "../openai.translator";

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

type WireQuestion = Record<string, unknown>;
const wireQuestions = (body: Record<string, unknown>) => body.questions as WireQuestion[];
const wireQuestion = (body: Record<string, unknown>, name: string) =>
  wireQuestions(body).find((question) => question.name === name);

describe("buildOpenAiDecisionBody", () => {
  it("sets the model", () => {
    expect(buildOpenAiDecisionBody(request(), "gpt-6-luna").model).toBe("gpt-6-luna");
  });

  it("sends text-only input as a plain string", () => {
    expect(buildOpenAiDecisionBody(request(), "m").input).toBe("The sky is grey.");
  });

  it("sends text and image as one user message with input_text and input_image parts", () => {
    const body = buildOpenAiDecisionBody(request({ image: IMAGE }), "m");
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(1);
    expect(input[0].role).toBe("user");
    expect(input[0].content).toEqual([
      { type: "input_text", text: "The sky is grey." },
      { type: "input_image", image_url: IMAGE },
    ]);
  });

  it("turns questions into an array carrying each key as name", () => {
    const body = buildOpenAiDecisionBody(request(), "m");
    expect(Array.isArray(body.questions)).toBe(true);
    expect(wireQuestions(body).map((question) => question.name)).toEqual(["yes", "pick", "rate"]);
  });

  it("maps yesNo to predicate with the instructions unchanged when no meanings are given", () => {
    expect(wireQuestion(buildOpenAiDecisionBody(request(), "m"), "yes")).toEqual({
      name: "yes",
      type: "predicate",
      instructions: "Is it raining?",
    });
  });

  it("appends both meanings to the predicate instructions", () => {
    const body = buildOpenAiDecisionBody(
      request({ questions: { yes: { type: "yesNo", instructions: "Is it?", trueMeans: "X", falseMeans: "Y" } } }),
      "m",
    );
    expect(wireQuestion(body, "yes")?.instructions).toBe("Is it?\n\nTrue means: X\nFalse means: Y");
  });

  it("appends only the true meaning when only it is given", () => {
    const body = buildOpenAiDecisionBody(
      request({ questions: { yes: { type: "yesNo", instructions: "Is it?", trueMeans: "X" } } }),
      "m",
    );
    expect(wireQuestion(body, "yes")?.instructions).toBe("Is it?\n\nTrue means: X");
  });

  it("appends only the false meaning when only it is given", () => {
    const body = buildOpenAiDecisionBody(
      request({ questions: { yes: { type: "yesNo", instructions: "Is it?", falseMeans: "Y" } } }),
      "m",
    );
    expect(wireQuestion(body, "yes")?.instructions).toBe("Is it?\n\nFalse means: Y");
  });

  it("maps pickOne to choice with choices value and description", () => {
    expect(wireQuestion(buildOpenAiDecisionBody(request(), "m"), "pick")).toEqual({
      name: "pick",
      type: "choice",
      instructions: "Which colour?",
      choices: [
        { value: "red", description: "Warm" },
        { value: "blue", description: "Cold" },
      ],
    });
  });

  it("maps score to score with levels as labels", () => {
    expect(wireQuestion(buildOpenAiDecisionBody(request(), "m"), "rate")).toEqual({
      name: "rate",
      type: "score",
      instructions: "How loud?",
      levels: [{ label: "quiet" }, { label: "normal" }, { label: "loud" }],
    });
  });
});

const goodAnswers = [
  { type: "predicate", name: "yes", probability: 0.8 },
  {
    type: "choice",
    name: "pick",
    choice: "red",
    probabilities: [
      { value: "red", probability: 0.6 },
      { value: "blue", probability: 0.4 },
    ],
    confidence: 0.6,
  },
  {
    type: "score",
    name: "rate",
    score: 99,
    probabilities: [
      { value: 2, label: "loud", probability: 0.7 },
      { value: 0, label: "quiet", probability: 0.1 },
      { value: 1, label: "normal", probability: 0.2 },
    ],
  },
];

const usage = { input_tokens: 120, input_tokens_details: { cached_tokens: 20 }, output_tokens: 3 };

describe("parseOpenAiDecisionResponse", () => {
  it("reads predicate, choice and score answers", () => {
    const outcome = parseOpenAiDecisionResponse({ model: "m", answers: goodAnswers, usage }, questions);
    expect(outcome.kind).toBe("answers");
    if (outcome.kind !== "answers") return;
    expect(outcome.answers.yes).toEqual({ type: "yesNo", probability: 0.8 });
    expect(outcome.answers.pick).toEqual({ type: "pickOne", choice: "red", probabilities: { red: 0.6, blue: 0.4 } });
    const rate = outcome.answers.rate;
    expect(rate.type).toBe("score");
    if (rate.type !== "score") return;
    expect(rate.probabilities).toEqual([0.1, 0.2, 0.7]);
    expect(rate.score).toBeCloseTo(1.6, 10);
    expect(rate.level).toBe(2);
    expect(outcome.ignoredKeys).toEqual([]);
  });

  it("reads usage input and cached tokens with no cost", () => {
    const outcome = parseOpenAiDecisionResponse({ answers: goodAnswers, usage }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.usage).toEqual({ input: 120, cached: 20 });
    expect(outcome.usage).not.toHaveProperty("cost");
  });

  it("reads a missing usage block as zeros", () => {
    const outcome = parseOpenAiDecisionResponse({ answers: goodAnswers }, questions);
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.usage).toEqual({ input: 0, cached: 0 });
  });

  it("turns a per-question refusal into notAnswered refused", () => {
    const outcome = parseOpenAiDecisionResponse(
      { answers: [{ type: "refusal", name: "yes" }, goodAnswers[1], goodAnswers[2]], usage },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.yes).toEqual({ type: "notAnswered", reason: "refused" });
    expect(outcome.answers.pick.type).toBe("pickOne");
  });

  it("makes a key answered twice under the same name unexpected", () => {
    const outcome = parseOpenAiDecisionResponse(
      { answers: [...goodAnswers, { type: "predicate", name: "yes", probability: 0.1 }], usage },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.yes).toEqual({ type: "notAnswered", reason: "unexpected" });
    expect(outcome.answers.pick.type).toBe("pickOne");
  });

  it("makes a choice whose probabilities repeat a value unexpected", () => {
    const outcome = parseOpenAiDecisionResponse(
      {
        answers: [
          {
            type: "choice",
            name: "pick",
            choice: "red",
            probabilities: [
              { value: "red", probability: 0.5 },
              { value: "red", probability: 0.5 },
            ],
          },
        ],
      },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.pick).toEqual({ type: "notAnswered", reason: "unexpected" });
  });

  it("makes a score whose probabilities repeat a value unexpected", () => {
    const outcome = parseOpenAiDecisionResponse(
      {
        answers: [
          {
            type: "score",
            name: "rate",
            probabilities: [
              { value: 0, probability: 0.5 },
              { value: 0, probability: 0.2 },
              { value: 2, probability: 0.3 },
            ],
          },
        ],
      },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.rate).toEqual({ type: "notAnswered", reason: "unexpected" });
  });

  it.each([1.5, "1"])("makes a score level value of %j unexpected", (value) => {
    const outcome = parseOpenAiDecisionResponse(
      {
        answers: [
          {
            type: "score",
            name: "rate",
            probabilities: [
              { value: 0, probability: 0.1 },
              { value, probability: 0.2 },
              { value: 2, probability: 0.7 },
            ],
          },
        ],
      },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers.rate).toEqual({ type: "notAnswered", reason: "unexpected" });
  });

  it("lists answers for unrequested names in ignoredKeys", () => {
    const outcome = parseOpenAiDecisionResponse(
      { answers: [...goodAnswers, { type: "predicate", name: "other", probability: 0.2 }] },
      questions,
    );
    if (outcome.kind !== "answers") throw new Error("expected answers");
    expect(outcome.answers).not.toHaveProperty("other");
    expect(outcome.ignoredKeys).toEqual(["other"]);
  });

  it.each([null, "text", 42, [goodAnswers]])("reads a non-object body %j as unreadable", (body) => {
    expect(parseOpenAiDecisionResponse(body, questions).kind).toBe("unreadable");
  });

  it("reads a body with no answers block as unreadable", () => {
    expect(parseOpenAiDecisionResponse({ model: "m", usage }, questions).kind).toBe("unreadable");
  });

  it("reads a top-level refusal as a whole-request refusal, keeping usage", () => {
    expect(parseOpenAiDecisionResponse({ refusal: "I cannot help with that.", usage }, questions)).toEqual({
      kind: "refusedWhole",
      usage: { input: 120, cached: 20 },
    });
  });

  it("reads a 200 with a generic error object as unreadable", () => {
    expect(parseOpenAiDecisionResponse({ error: { message: "upstream" } }, questions).kind).toBe("unreadable");
  });
});

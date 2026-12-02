import { describe, expect, it } from "vitest";
import type { DecisionRequest } from "../../../interfaces/decision.interface";
import { NormalisedAnswer, toDecisionAnswers } from "../answer-parser";

const questions: DecisionRequest["questions"] = {
  yes: { type: "yesNo", instructions: "Is it?" },
  pick: { type: "pickOne", instructions: "Which?", options: { a: "Option A", b: "Option B" } },
  rate: { type: "score", instructions: "How much?", levels: ["low", "mid", "high"] },
};

const validPick: NormalisedAnswer = { key: "pick", type: "pickOne", choice: "a", probabilities: { a: 0.7, b: 0.3 } };
const validScore: NormalisedAnswer = {
  key: "rate",
  type: "score",
  probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 },
};

const answerOf = (normalised: NormalisedAnswer[], key: string) => toDecisionAnswers(normalised, questions).answers[key];
const unexpected = { type: "notAnswered", reason: "unexpected" };

describe("toDecisionAnswers", () => {
  it("returns an entry for every requested key", () => {
    const { answers } = toDecisionAnswers([], questions);
    expect(Object.keys(answers).sort()).toEqual(["pick", "rate", "yes"]);
  });

  it("a requested key with no answer is missing", () => {
    expect(answerOf([], "yes")).toEqual({ type: "notAnswered", reason: "missing" });
  });

  it("a per-question refusal is refused, the other answers still resolve", () => {
    const { answers } = toDecisionAnswers([{ key: "yes", type: "refusal" }, validPick], questions);
    expect(answers.yes).toEqual({ type: "notAnswered", reason: "refused" });
    expect(answers.pick).toEqual({ type: "pickOne", choice: "a", probabilities: { a: 0.7, b: 0.3 } });
  });

  it("an answer of the wrong type is unexpected", () => {
    expect(answerOf([{ key: "yes", type: "pickOne", choice: "a", probabilities: { a: 1 } }], "yes")).toEqual(
      unexpected,
    );
  });

  it("an answer of type other is unexpected", () => {
    expect(answerOf([{ key: "yes", type: "other" }], "yes")).toEqual(unexpected);
  });

  it("a valid yesNo answer keeps its probability", () => {
    expect(answerOf([{ key: "yes", type: "yesNo", probability: 0.83 }], "yes")).toEqual({
      type: "yesNo",
      probability: 0.83,
    });
  });

  it("yesNo with no probability is unexpected", () => {
    expect(answerOf([{ key: "yes", type: "yesNo" }], "yes")).toEqual(unexpected);
  });

  it("yesNo with a NaN probability is unexpected", () => {
    expect(answerOf([{ key: "yes", type: "yesNo", probability: NaN }], "yes")).toEqual(unexpected);
  });

  it("yesNo with a probability of 1.2 is unexpected", () => {
    expect(answerOf([{ key: "yes", type: "yesNo", probability: 1.2 }], "yes")).toEqual(unexpected);
  });

  it("yesNo with a string probability is unexpected", () => {
    expect(answerOf([{ key: "yes", type: "yesNo", probability: "0.5" }], "yes")).toEqual(unexpected);
  });

  it("pickOne with no choice is unexpected", () => {
    expect(answerOf([{ ...validPick, choice: undefined }], "pick")).toEqual(unexpected);
  });

  it("pickOne with a NaN probability is unexpected", () => {
    expect(answerOf([{ ...validPick, probabilities: { a: NaN, b: 0.3 } }], "pick")).toEqual(unexpected);
  });

  it("pickOne with a negative probability is unexpected", () => {
    expect(answerOf([{ ...validPick, probabilities: { a: 1.1, b: -0.1 } }], "pick")).toEqual(unexpected);
  });

  it("pickOne whose choice was not requested is unexpected", () => {
    expect(answerOf([{ ...validPick, choice: "c" }], "pick")).toEqual(unexpected);
  });

  it("pickOne whose probabilities miss a requested key is unexpected", () => {
    expect(answerOf([{ ...validPick, probabilities: { a: 1 } }], "pick")).toEqual(unexpected);
  });

  it("pickOne whose probabilities carry an unrequested key is unexpected", () => {
    expect(answerOf([{ ...validPick, probabilities: { a: 0.7, b: 0.3, c: 0 } }], "pick")).toEqual(unexpected);
  });

  it("pickOne with no probabilities is unexpected", () => {
    expect(answerOf([{ ...validPick, probabilities: undefined }], "pick")).toEqual(unexpected);
  });

  it("pickOne whose probabilities sum to 0.9 is unexpected", () => {
    expect(answerOf([{ ...validPick, probabilities: { a: 0.6, b: 0.3 } }], "pick")).toEqual(unexpected);
  });

  it("pickOne whose probabilities sum inside the 0.99..1.01 tolerance resolves", () => {
    expect(answerOf([{ ...validPick, probabilities: { a: 0.7, b: 0.305 } }], "pick")).toEqual({
      type: "pickOne",
      choice: "a",
      probabilities: { a: 0.7, b: 0.305 },
    });
  });

  it("score with an Infinity probability is unexpected", () => {
    expect(answerOf([{ ...validScore, probabilities: { "0": Infinity, "1": 0, "2": 0 } }], "rate")).toEqual(unexpected);
  });

  it("score with a probability of 1.5 is unexpected", () => {
    expect(answerOf([{ ...validScore, probabilities: { "0": 1.5, "1": -0.5, "2": 0 } }], "rate")).toEqual(unexpected);
  });

  it("score keys 0, 5, 7 for three levels are unexpected", () => {
    expect(answerOf([{ ...validScore, probabilities: { "0": 0.1, "5": 0.2, "7": 0.7 } }], "rate")).toEqual(unexpected);
  });

  it("score missing a level index is unexpected", () => {
    expect(answerOf([{ ...validScore, probabilities: { "0": 0.3, "1": 0.7 } }], "rate")).toEqual(unexpected);
  });

  it("score whose probabilities sum to 3 is unexpected", () => {
    expect(answerOf([{ ...validScore, probabilities: { "0": 1, "1": 1, "2": 1 } }], "rate")).toEqual(unexpected);
  });

  it("a valid score is computed from the probabilities, indexed by level, ignoring any provider score", () => {
    const answer = answerOf([{ ...validScore, probabilities: { "2": 0.7, "0": 0.1, "1": 0.2 } }], "rate");
    expect(answer.type).toBe("score");
    if (answer.type !== "score") return;
    expect(answer.probabilities).toEqual([0.1, 0.2, 0.7]);
    expect(answer.score).toBeCloseTo(1.6, 10);
    expect(answer.level).toBe(2);
  });

  it("an unrequested key is absent from answers and listed in ignoredKeys", () => {
    const result = toDecisionAnswers([{ key: "extra", type: "yesNo", probability: 0.4 }], questions);
    expect(result.answers).not.toHaveProperty("extra");
    expect(result.ignoredKeys).toEqual(["extra"]);
  });

  it("two answers for the same key make that key unexpected", () => {
    expect(
      answerOf(
        [
          { key: "yes", type: "yesNo", probability: 0.4 },
          { key: "yes", type: "yesNo", probability: 0.6 },
        ],
        "yes",
      ),
    ).toEqual(unexpected);
  });
});

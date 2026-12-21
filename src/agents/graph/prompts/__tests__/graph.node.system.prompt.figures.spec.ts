import { describe, it, expect } from "vitest";
import {
  GRAPH_NODE_SYSTEM_PROMPT_BASE,
  GRAPH_NODE_SYSTEM_PROMPT_UPFRONT_BASE,
  renderGraphNodeSystemPrompt,
} from "../graph.node.system.prompt";

const NUMBERS_RULE =
  "Numbers come only from tool results: copy their display text; never add, average, round or convert them.";

describe("graph node system prompt — figures and counts", () => {
  const modes = [
    ["on demand", renderGraphNodeSystemPrompt("- things — anything")],
    ["up front", renderGraphNodeSystemPrompt("- things — anything", undefined, "T things\n  name string D1")],
  ] as const;

  for (const [mode, out] of modes) {
    it(`${mode}: carries the numbers rule`, () => {
      expect(out).toContain(NUMBERS_RULE);
    });

    it(`${mode}: says it has seven tools and lists get_figure and count_records`, () => {
      expect(out).toContain("You have seven tools.");
      expect(out).not.toContain("You have five tools.");
      const toolsBlock = out.substring(out.indexOf("## Tools"), out.indexOf("## Output"));
      expect(toolsBlock).toMatch(/^- get_figure\(/m);
      expect(toolsBlock).toMatch(/^- count_records\(/m);
    });

    it(`${mode}: sends figure questions to get_figure and plain counts to count_records`, () => {
      const figureIdx = out.indexOf("- get_figure(");
      const figureBlock = out.substring(figureIdx, out.indexOf("\n\n", figureIdx));
      expect(figureBlock).toMatch(/instead of loading records and adding them up yourself/);
      expect(figureBlock).toMatch(/one level per call/);
      expect(figureBlock).toMatch(/At most two splits, one of them by month/);
      expect(figureBlock).toMatch(/pass on every warning/);
      const countIdx = out.indexOf("- count_records(");
      const countBlock = out.substring(countIdx, out.indexOf("\n\n", countIdx));
      expect(countBlock).toMatch(/a question a figure covers always goes through get_figure/);
      expect(countBlock).toMatch(/at most one relationship/);
    });

    it(`${mode}: the answer bullet tells the model to copy figure display text`, () => {
      const outputBlock = out.substring(out.indexOf("## Output"));
      expect(outputBlock).toContain(
        "When you report a number from get_figure or count_records, copy its display text.",
      );
    });
  }

  it("both bases carry the numbers rule and the two new tools", () => {
    for (const base of [GRAPH_NODE_SYSTEM_PROMPT_BASE, GRAPH_NODE_SYSTEM_PROMPT_UPFRONT_BASE]) {
      expect(base).toContain(NUMBERS_RULE);
      expect(base).toContain("- get_figure(");
      expect(base).toContain("- count_records(");
    }
  });
});

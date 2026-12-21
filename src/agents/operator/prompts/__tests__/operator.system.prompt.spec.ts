import { describe, it, expect } from "vitest";
import { defaultOperatorSystemPrompt } from "../operator.system.prompt";

describe("defaultOperatorSystemPrompt", () => {
  it("tells the model to copy numbers from tool results in its reply", () => {
    const output = defaultOperatorSystemPrompt.substring(defaultOperatorSystemPrompt.indexOf("## Output"));
    expect(output).toContain(
      "Numbers come only from tool results: copy their display text; never add, average, round or convert them.",
    );
  });

  it("sends figure and counting questions to get_figure and count_records", () => {
    expect(defaultOperatorSystemPrompt).toMatch(/call get_figure or count_records/);
  });

  it("contains no backticks (template-literal safety)", () => {
    expect(defaultOperatorSystemPrompt.includes("`")).toBe(false);
  });

  it("contains no dynamic placeholders (data travels via inputParams)", () => {
    expect(defaultOperatorSystemPrompt).not.toMatch(/\$\{/);
  });
});

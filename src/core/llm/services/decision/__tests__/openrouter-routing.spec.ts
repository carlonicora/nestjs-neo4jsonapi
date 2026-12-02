import { describe, expect, it } from "vitest";
import { decisionRoutingBlock } from "../openrouter-routing";

describe("decisionRoutingBlock", () => {
  it("returns undefined without a region", () => {
    expect(decisionRoutingBlock({}, false)).toBeUndefined();
    expect(decisionRoutingBlock({ allowFallbacks: false }, true)).toBeUndefined();
  });

  it("returns undefined with an empty or blank region", () => {
    expect(decisionRoutingBlock({ region: "" }, false)).toBeUndefined();
    expect(decisionRoutingBlock({ region: "   " }, false)).toBeUndefined();
  });

  it("uses the link's own allowFallbacks false on the first attempt", () => {
    expect(decisionRoutingBlock({ region: "eu", allowFallbacks: false }, false)).toEqual({
      provider: { order: ["eu"], allow_fallbacks: false },
    });
  });

  it("escalates allow_fallbacks to true on a retry of the same link", () => {
    expect(decisionRoutingBlock({ region: "eu", allowFallbacks: false }, true)).toEqual({
      provider: { order: ["eu"], allow_fallbacks: true },
    });
  });

  it("defaults allow_fallbacks to true when the link leaves it undefined", () => {
    expect(decisionRoutingBlock({ region: "eu" }, false)).toEqual({
      provider: { order: ["eu"], allow_fallbacks: true },
    });
  });

  it("a different link starts from its own setting, whatever the previous link did", () => {
    expect(decisionRoutingBlock({ region: "eu", allowFallbacks: true }, true)?.provider.allow_fallbacks).toBe(true);
    expect(decisionRoutingBlock({ region: "us", allowFallbacks: false }, false)?.provider).toEqual({
      order: ["us"],
      allow_fallbacks: false,
    });
  });
});

import { describe, expect, it } from "vitest";
import { ModelRegistry } from "../registry";

/**
 * A projection model (another view of a label owned by a different descriptor) is found by its
 * own type and nodeName, but never answers for the label: a node carrying the label is the
 * owner's, whatever order the two models were registered in.
 */
const model = (meta: { type: string; nodeName: string; labelName: string }, isProjection = false): any => ({
  ...meta,
  endpoint: meta.type,
  mapper: () => ({}),
  ...(isProjection ? { isProjection: true } : {}),
});

const owner = model({ type: "accounts", nodeName: "account", labelName: "Account" });
const projection = model({ type: "account-reports", nodeName: "accountReport", labelName: "Account" }, true);

describe("ModelRegistry — projection models", () => {
  it("keeps the owner as the label's model when a projection registers after it", () => {
    const registry = new ModelRegistry();
    registry.register(owner);
    registry.register(projection);
    expect(registry.getByLabelName("Account")).toBe(owner);
    expect(registry.resolveModel("Account")).toBe(owner);
  });

  it("gives the label to the owner when the projection registers first", () => {
    const registry = new ModelRegistry();
    registry.register(projection);
    expect(registry.getByLabelName("Account")).toBeUndefined();
    registry.register(owner);
    expect(registry.getByLabelName("Account")).toBe(owner);
  });

  it("still finds the projection by its type and nodeName", () => {
    const registry = new ModelRegistry();
    registry.register(owner);
    registry.register(projection);
    expect(registry.getByType("account-reports")).toBe(projection);
    expect(registry.get("accountReport")).toBe(projection);
  });
});

import { vi } from "vitest";
import { ToolFactory, UserContext } from "../tool.factory";

describe("ToolFactory.resolveEntity", () => {
  const quotesDetail: any = {
    type: "quotes",
    moduleId: "11111111-1111-1111-1111-111111111111",
    description: "A quote",
    fields: [],
    relationships: [],
    nodeName: "quote",
    labelName: "Quote",
  };
  const ctx: UserContext = {
    companyId: "c",
    userId: "u",
    userModuleIds: ["11111111-1111-1111-1111-111111111111"],
  };

  function makeFactory(accessible: string[] = ["quotes", "work-orders"]) {
    const catalog: any = {
      getEntityDetail: vi.fn((t: string) => (t === "quotes" ? quotesDetail : null)),
      getAccessibleTypes: vi.fn(() => accessible),
    };
    return { factory: new ToolFactory(catalog, {} as any), catalog };
  }

  it('auto-corrects "Quote" to the quotes detail with no error', () => {
    const { factory } = makeFactory();
    const out = factory.resolveEntity("Quote", ctx);
    expect(out).toBe(quotesDetail);
    expect("error" in out).toBe(false);
  });

  it('auto-corrects "quote" to the quotes detail with no error', () => {
    const { factory } = makeFactory();
    const out = factory.resolveEntity("quote", ctx);
    expect(out).toBe(quotesDetail);
    expect("error" in out).toBe(false);
  });

  it("returns the imperative error + suggestion for a distance-2 input", () => {
    const { factory } = makeFactory();
    const out: any = factory.resolveEntity("quoste", ctx);
    expect(out.error).toBe('Entity type "quoste" is not available. Retry this call now with type "quotes".');
    expect(out.suggestion).toBe("quotes");
  });

  it("returns the plain unavailable error listing all types when nothing is close", () => {
    const { factory } = makeFactory();
    const out: any = factory.resolveEntity("zzzzzz", ctx);
    expect(out.error).toBe('Entity type "zzzzzz" is not available. The available types are: quotes, work-orders.');
    expect(out.suggestion).toBeUndefined();
  });
});

describe("ToolFactory.capture written", () => {
  const factory = new ToolFactory({} as any, {} as any);

  it("records what a successful create wrote, with the call's ref", async () => {
    const recorder: import("../tool.factory").ToolCallRecord[] = [];
    await factory.capture(
      { tool: "create_entity", input: { type: "items", ref: "lantern" } },
      async () => ({ id: "x", type: "items", created: true }),
      recorder,
    );
    expect(recorder[0].written).toEqual({ type: "items", id: "x", ref: "lantern" });
  });

  it("records no written for an error result", async () => {
    const recorder: import("../tool.factory").ToolCallRecord[] = [];
    await factory.capture(
      { tool: "create_entity", input: { type: "items", ref: "lantern" } },
      async () => ({ error: "denied" }),
      recorder,
    );
    expect(recorder[0].error).toBe("denied");
    expect(recorder[0].written).toBeUndefined();
  });
});

describe("ToolFactory.capture attach", () => {
  const factory = new ToolFactory({} as any, {} as any);

  it("capture merges attach(value) into the pushed record", async () => {
    const recorder: import("../tool.factory").ToolCallRecord[] = [];
    const figure = { resultId: "r1" } as any;
    const attach = vi.fn(() => ({ figure }));
    const value = await factory.capture(
      { tool: "get_figure", input: { figure: "x" } },
      async () => ({ ok: 1 }),
      recorder,
      attach,
    );
    expect(value).toEqual({ ok: 1 });
    expect(attach).toHaveBeenCalledWith({ ok: 1 });
    expect(recorder[0]).toMatchObject({ tool: "get_figure", input: { figure: "x" }, figure });
  });

  it("does not call attach for an error result", async () => {
    const recorder: import("../tool.factory").ToolCallRecord[] = [];
    const attach = vi.fn(() => ({ figure: { resultId: "r1" } as any }));
    await factory.capture(
      { tool: "get_figure", input: {} },
      async () => ({ error: "not available" }),
      recorder,
      attach,
    );
    expect(attach).not.toHaveBeenCalled();
    expect(recorder[0].figure).toBeUndefined();
    expect(recorder[0].error).toBe("not available");
  });
});

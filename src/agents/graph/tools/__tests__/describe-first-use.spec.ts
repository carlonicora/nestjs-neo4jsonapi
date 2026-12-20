import { describe, expect, it, vi } from "vitest";
import { DescribeEntityTool } from "../describe-entity.tool";
import { SearchEntitiesTool } from "../search-entities.tool";
import { describeGate, isTypeDescribed, withFirstUseSchema } from "../tool.factory";
import type { ToolCallRecord, UserContext } from "../tool.factory";
import { ToolFieldFormatterService } from "../../services/field-formatting";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";

const base: UserContext = { companyId: "c", userId: "u", userModuleIds: ["m"] };
const call = (input: Record<string, unknown>): ToolCallRecord => ({ tool: "describe_entity", input, durationMs: 0 });

describe("isTypeDescribed", () => {
  it("counts a type given up front, a single describe and a describe of several types", () => {
    expect(isTypeDescribed({ ...base, preDescribedTypes: new Set(["articles"]) }, [], "articles")).toBe(true);
    expect(isTypeDescribed(base, [call({ type: "articles" })], "articles")).toBe(true);
    expect(isTypeDescribed(base, [call({ types: ["items", "articles"] })], "articles")).toBe(true);
  });

  it("does not count another type or another tool", () => {
    expect(isTypeDescribed(base, [call({ type: "items" }), call({ types: ["items"] })], "articles")).toBe(false);
    expect(
      isTypeDescribed(base, [{ tool: "read_entity", input: { type: "articles" }, durationMs: 0 }], "articles"),
    ).toBe(false);
  });
});

describe("describeGate", () => {
  it("refuses an undescribed type when the caller did not opt in", () => {
    expect(describeGate(base, [], "articles")).toBe("refuse");
  });

  it("lets a described type through", () => {
    expect(describeGate(base, [call({ type: "articles" })], "articles")).toBe("described");
  });

  it("hands the description out once per type when the caller opted in", () => {
    const ctx: UserContext = { ...base, describeOnFirstUse: { seen: new Set<string>() } };
    expect(describeGate(ctx, [], "articles")).toBe("first-use");
    expect(describeGate(ctx, [], "articles")).toBe("described");
    expect(describeGate(ctx, [], "items")).toBe("first-use");
  });
});

describe("withFirstUseSchema", () => {
  it("adds the description to a result object and leaves everything else alone", () => {
    expect(withFirstUseSchema({ items: [] }, "S")).toEqual({ items: [], schema: "S" });
    expect(withFirstUseSchema({ items: [] }, undefined)).toEqual({ items: [] });
    expect(withFirstUseSchema({ error: "x", schema: "own" }, "S")).toEqual({ error: "x", schema: "own" });
    expect(withFirstUseSchema("text", "S")).toBe("text");
  });
});

describe("search_entities on an undescribed type", () => {
  const article = {
    type: "articles",
    labelName: "Article",
    nodeName: "article",
    moduleId: "m",
    description: "An article.",
    fields: [{ name: "name", type: "string", description: "Name.", filterable: true, sortable: true }],
    relationships: [],
  } as any;
  const buildTool = () => {
    const findRecords = vi.fn().mockResolvedValue([{ id: "n1", name: "A" }]);
    const factory = {
      resolveEntity: () => article,
      resolveService: () => ({ findRecords }),
      capture: (_r: any, fn: any) => fn(),
    };
    const tool = new SearchEntitiesTool(
      factory as any,
      {} as any,
      {} as any,
      {} as any,
      { filter: async (p: any) => p.records } as any,
      new ToolFieldFormatterService(new BlockNoteService()),
    );
    return { tool, findRecords };
  };

  it("is refused with the description when the caller keeps the gate", async () => {
    const { tool, findRecords } = buildTool();
    const out: any = await tool.invoke({ type: "articles" } as any, base, []);
    expect(out.error).toContain("describe_entity");
    expect(out.schema).toContain("articles");
    expect(findRecords).not.toHaveBeenCalled();
  });

  it("runs and carries the description once when the caller opted in", async () => {
    const { tool, findRecords } = buildTool();
    const ctx: UserContext = { ...base, describeOnFirstUse: { seen: new Set<string>() } };

    const first: any = await tool.invoke({ type: "articles" } as any, ctx, []);
    expect(first.error).toBeUndefined();
    expect(first.items).toHaveLength(1);
    expect(first.schema).toContain("articles");
    expect(first.schema).toContain("name");

    const second: any = await tool.invoke({ type: "articles" } as any, ctx, []);
    expect(second.items).toHaveLength(1);
    expect(second.schema).toBeUndefined();
    expect(findRecords).toHaveBeenCalledTimes(2);
  });
});

describe("describe_entity for several types", () => {
  const entities: Record<string, any> = {
    articles: { type: "articles", description: "An article.", fields: [], relationships: [] },
    items: { type: "items", description: "An item.", fields: [], relationships: [] },
  };
  const factory: any = {
    resolveEntity: (t: string) => entities[t] ?? { error: `Entity type "${t}" is not available.` },
    resolveService: () => undefined,
    capture: async (record: any, fn: any, recorder: any[]) => {
      const value = await fn();
      recorder.push({ ...record, durationMs: 0 });
      return value;
    },
  };

  it("describes every readable type in one recorded call and reports the others", async () => {
    const recorder: ToolCallRecord[] = [];
    const out: any = await new DescribeEntityTool(factory).invokeMany(["articles", "ghosts", "items"], base, recorder);

    expect(out.types).toEqual(["articles", "items"]);
    expect(out.schema).toContain("## articles");
    expect(out.schema).toContain("## items");
    expect(out.errors).toEqual({ ghosts: 'Entity type "ghosts" is not available.' });
    expect(recorder).toHaveLength(1);
    expect(isTypeDescribed(base, recorder, "articles")).toBe(true);
    expect(isTypeDescribed(base, recorder, "items")).toBe(true);
    expect(isTypeDescribed(base, recorder, "ghosts")).toBe(false);
  });

  it("the tool takes one type or several", async () => {
    const recorder: ToolCallRecord[] = [];
    const tool = new DescribeEntityTool(factory).build(base, recorder);
    const one = JSON.parse(await tool.invoke({ type: "articles" }));
    expect(one.type).toBe("articles");
    const many = JSON.parse(await tool.invoke({ types: ["articles", "items"] }));
    expect(many.types).toEqual(["articles", "items"]);
    const none = JSON.parse(await tool.invoke({}));
    expect(none.error).toContain("type");
  });
});

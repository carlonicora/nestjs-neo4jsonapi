import { describe, expect, it, vi } from "vitest";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import type { ToolCallRecord } from "../../../graph/tools/tool.factory";
import type { CountRecordsTool } from "../../../graph/tools/count-records.tool";
import type { FigureBinding } from "../../../figures/interfaces/figure.interface";
import type { FigureToolContext, GetFigureTool } from "../../../figures/tools/get-figure.tool";
import type { OperatorRetrievalContext } from "../../interfaces/operator.tool.interface";
import { OperatorToolRegistry } from "../operator.tool.registry";

/**
 * The operator offers get_figure and count_records as read-only built-ins,
 * built with the binding and locale the operator resolved for the turn.
 */

const stub = (name: string) => ({
  build: vi.fn(
    (_ctx: unknown, _recorder: ToolCallRecord[]) =>
      new DynamicStructuredTool({ name, description: name, schema: z.object({}), func: async () => "{}" }),
  ),
});

const ctx: OperatorRetrievalContext = {
  companyId: "company-1",
  userId: "user-1",
  userModuleIds: ["module-1"],
  contentId: "p1",
  contentType: "projects",
  dataLimits: {} as any,
  messages: [],
};

const buildRegistry = (options: { figureBuilds?: boolean } = {}) => {
  const figure = stub("get_figure");
  const getFigureTool = {
    build: vi.fn((c: FigureToolContext, r: ToolCallRecord[]) =>
      options.figureBuilds === false ? null : figure.build(c, r),
    ),
  };
  const countRecordsTool = stub("count_records");
  const registry = new OperatorToolRegistry(
    stub("resolve_entity") as any,
    stub("describe_entity") as any,
    stub("search_entities") as any,
    stub("read_entity") as any,
    stub("traverse") as any,
    stub("search_documents") as any,
    { build: () => stub("search_communities").build({}, []) } as any,
    { buildDefinition: () => ({ tool: stub("operator_test_action").build({}, []), destructive: true }) } as any,
    undefined,
    undefined,
    undefined,
    getFigureTool as unknown as GetFigureTool,
    countRecordsTool as unknown as CountRecordsTool,
  );
  return { registry, getFigureTool, countRecordsTool };
};

describe("OperatorToolRegistry — get_figure and count_records", () => {
  it("built-ins include get_figure and count_records, both destructive: false, after the graph tools", () => {
    const { registry } = buildRegistry();
    const definitions = registry.build(ctx, []);
    const names = definitions.map((d) => d.tool.name);
    expect(names.slice(0, 7)).toEqual([
      "resolve_entity",
      "describe_entity",
      "search_entities",
      "read_entity",
      "traverse",
      "get_figure",
      "count_records",
    ]);
    for (const name of ["get_figure", "count_records"]) {
      expect(definitions.find((d) => d.tool.name === name)?.destructive).toBe(false);
    }
  });

  it("leaves get_figure out when GetFigureTool.build returns null", () => {
    const { registry } = buildRegistry({ figureBuilds: false });
    const names = registry.build(ctx, []).map((d) => d.tool.name);
    expect(names).not.toContain("get_figure");
    expect(names).toContain("count_records");
  });

  it("figure ctx takes figureBound and locale from OperatorRetrievalContext", () => {
    const { registry, getFigureTool, countRecordsTool } = buildRegistry();
    const bound: FigureBinding = { type: "projects", id: "p1", name: "Project one" };
    const recorder: ToolCallRecord[] = [];
    registry.build({ ...ctx, scopeId: "s1", scopeType: "projects", figureBound: bound, locale: "it" }, recorder);
    const figureCtx = getFigureTool.build.mock.calls[0][0];
    expect(figureCtx).toMatchObject({
      companyId: "company-1",
      userId: "user-1",
      userModuleIds: ["module-1"],
      scopeId: "s1",
      scopeType: "projects",
      bound,
      locale: "it",
    });
    expect(getFigureTool.build.mock.calls[0][1]).toBe(recorder);
    expect(countRecordsTool.build.mock.calls[0][0]).toBe(figureCtx);
  });

  it("figure ctx carries figureModuleIds to get_figure and count_records only (C10)", () => {
    const { registry, getFigureTool, countRecordsTool } = buildRegistry();
    registry.build({ ...ctx, userModuleIds: ["module-1", "profit"], figureModuleIds: ["module-1"] }, []);
    const figureCtx = getFigureTool.build.mock.calls[0][0];
    expect(figureCtx).toMatchObject({ userModuleIds: ["module-1", "profit"], figureModuleIds: ["module-1"] });
    expect(countRecordsTool.build.mock.calls[0][0]).toBe(figureCtx);
  });

  it("figure ctx takes null and 'en' when OperatorRetrievalContext has neither", () => {
    const { registry, getFigureTool } = buildRegistry();
    registry.build(ctx, []);
    expect(getFigureTool.build.mock.calls[0][0]).toMatchObject({ bound: null, locale: "en" });
  });
});

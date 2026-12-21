import { describe, expect, it, vi } from "vitest";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import type { ToolCallRecord } from "../../../agents/graph/tools/tool.factory";
import type { CountRecordsTool } from "../../../agents/graph/tools/count-records.tool";
import type { FigureToolOutput } from "../../../agents/figures/interfaces/figure.interface";
import type { FigureToolContext, GetFigureTool } from "../../../agents/figures/tools/get-figure.tool";
import type { ResponseLanguageService } from "../../../foundations/user/services/response-language.service";
import { McpGenericToolsService } from "../mcp.generic.tools.service";

/**
 * Over MCP, get_figure and count_records are read tools like search_entities:
 * no binding, the reader's locale, the tool output as text (spec C26).
 */

const output: FigureToolOutput = {
  resultId: "r1",
  reading: "Figure · measure · 2026-01-01 – 2026-12-21",
  totals: { amount: { value: 1200, display: "€12.00" } },
  figureValues: {},
  groups: Array.from({ length: 50 }, (_, i) => ({
    label: `group ${i}`,
    values: { amount: { value: i, display: `€0.${i}` } },
  })),
  other: { values: { amount: { value: 5, display: "€0.05" } } },
  warnings: ["2 records have costs not recorded yet"],
  notes: [],
};

const figureSchema = z.object({ figure: z.enum(["one"]), from: z.string().optional() }).strict();
const countSchema = z.object({ type: z.string(), operation: z.enum(["count", "sum"]) }).strict();

const buildService = (options: { figureBuilds?: boolean; locale?: string } = {}) => {
  const idle = { invoke: vi.fn(), invokeForMcp: vi.fn() };
  const getFigureTool = {
    build: vi.fn((_ctx: FigureToolContext, _recorder: ToolCallRecord[]) =>
      options.figureBuilds === false
        ? null
        : new DynamicStructuredTool({
            name: "get_figure",
            description: "Figure catalogue description.",
            schema: figureSchema,
            func: async () => "{}",
          }),
    ),
    invoke: vi.fn(async (_input: unknown, _ctx: unknown, _recorder: unknown): Promise<unknown> => output),
  };
  const countRecordsTool = {
    build: vi.fn(
      (_ctx: unknown, _recorder: ToolCallRecord[]) =>
        new DynamicStructuredTool({
          name: "count_records",
          description: "Count description.",
          schema: countSchema,
          func: async () => "{}",
        }),
    ),
    invoke: vi.fn(async (_input: unknown, _ctx: unknown, _recorder: unknown): Promise<unknown> => output),
  };
  const responseLanguage = { resolve: vi.fn(async () => options.locale) } as unknown as ResponseLanguageService;
  const service = new McpGenericToolsService(
    idle as any,
    idle as any,
    idle as any,
    idle as any,
    idle as any,
    idle as any,
    { hasWritableTypes: () => false, buildTools: () => [] } as any,
    {} as any,
    {} as any,
    [],
    getFigureTool as unknown as GetFigureTool,
    countRecordsTool as unknown as CountRecordsTool,
    responseLanguage,
  );
  return { service, getFigureTool, countRecordsTool };
};

const userCtx = { companyId: "c", userId: "u", userModuleIds: ["m"] };

describe("McpGenericToolsService — get_figure and count_records", () => {
  it("generic tools include get_figure and count_records, readOnly, not gateFree, with no binding", () => {
    const { service, getFigureTool, countRecordsTool } = buildService();
    const tools = service.build(userCtx);
    for (const name of ["get_figure", "count_records"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool!.readOnly).toBe(true);
      expect(tool!.gateFree).toBeUndefined();
    }
    expect(tools.find((t) => t.name === "get_figure")!.description).toBe("Figure catalogue description.");
    expect(tools.find((t) => t.name === "get_figure")!.inputSchema).toEqual(z.toJSONSchema(figureSchema));
    expect(tools.find((t) => t.name === "count_records")!.description).toBe("Count description.");
    expect(getFigureTool.build.mock.calls[0][0]).toEqual({ ...userCtx, bound: null, locale: "en" });
    expect(countRecordsTool.build.mock.calls[0][0]).toEqual({ ...userCtx, bound: null, locale: "en" });
  });

  it("builds and runs get_figure and count_records with the controller's figureModuleIds (C10)", async () => {
    const { service, getFigureTool, countRecordsTool } = buildService();
    const withFigures = { ...userCtx, userModuleIds: ["m", "profit"], figureModuleIds: ["m"] };
    const tools = service.build(withFigures);
    expect(getFigureTool.build.mock.calls[0][0]).toMatchObject({ figureModuleIds: ["m"] });
    expect(countRecordsTool.build.mock.calls[0][0]).toMatchObject({ figureModuleIds: ["m"] });
    await tools.find((t) => t.name === "get_figure")!.execute({ figure: "one" }, withFigures);
    expect(getFigureTool.invoke.mock.calls[0][1]).toMatchObject({ figureModuleIds: ["m"] });
  });

  it("leaves get_figure out when GetFigureTool.build returns null", () => {
    const { service } = buildService({ figureBuilds: false });
    const names = service.build(userCtx).map((t) => t.name);
    expect(names).not.toContain("get_figure");
    expect(names).toContain("count_records");
  });

  it("result text is the FigureToolOutput JSON (reading, warnings, totals, ≤ 50 groups, no rows)", async () => {
    const { service, getFigureTool } = buildService({ locale: "it" });
    const tool = service.build(userCtx).find((t) => t.name === "get_figure")!;
    const result = await tool.execute({ figure: "one" }, userCtx);

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toEqual(output);
    expect(parsed.groups.length).toBeLessThanOrEqual(50);
    expect(parsed).not.toHaveProperty("rows");
    expect(getFigureTool.invoke.mock.calls[0][0]).toEqual({ figure: "one" });
    expect(getFigureTool.invoke.mock.calls[0][1]).toEqual({ ...userCtx, bound: null, locale: "it" });
  });

  it("count_records runs with the reader's locale, en when none", async () => {
    const { service, countRecordsTool } = buildService({ locale: undefined });
    const tool = service.build(userCtx).find((t) => t.name === "count_records")!;
    const result = await tool.execute({ type: "things", operation: "count" }, userCtx);
    expect(JSON.parse(result.content[0].text)).toEqual(output);
    expect(countRecordsTool.invoke.mock.calls[0][1]).toEqual({ ...userCtx, bound: null, locale: "en" });
  });

  it("a tool-level error is an MCP error, and invalid input fails validation", async () => {
    const { service, getFigureTool } = buildService();
    getFigureTool.invoke.mockResolvedValueOnce({ error: "not available" } as any);
    const tool = service.build(userCtx).find((t) => t.name === "get_figure")!;
    const failed = await tool.execute({ figure: "one" }, userCtx);
    expect(failed.isError).toBe(true);
    expect(JSON.parse(failed.content[0].text)).toMatchObject({ code: "validation_failed", message: "not available" });

    const invalid = await tool.execute({ figure: "two" }, userCtx);
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(invalid.content[0].text).code).toBe("validation_failed");
  });
});

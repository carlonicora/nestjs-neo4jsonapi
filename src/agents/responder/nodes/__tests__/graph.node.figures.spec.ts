import { describe, expect, it, vi } from "vitest";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { GraphNodeService } from "../graph.node.service";
import type { ToolCallRecord } from "../../../graph/tools/tool.factory";
import type { FigureBinding } from "../../../figures/interfaces/figure.interface";
import type { FigureToolContext, GetFigureTool } from "../../../figures/tools/get-figure.tool";
import type { CountRecordsTool } from "../../../graph/tools/count-records.tool";
import type { FigureBindingService } from "../../../figures/services/figure.binding.service";
import type { ResponseLanguageService } from "../../../../foundations/user/services/response-language.service";

/**
 * The graph branch offers get_figure and count_records next to the five graph
 * tools, built with the thread's binding and the reader's locale, and counts
 * both as data loading for its retry rule (spec C24).
 */

const recordingTool = (name: string) => ({
  seen: [] as unknown[],
  build(ctx: unknown, recorder: ToolCallRecord[]) {
    this.seen.push(ctx);
    return new DynamicStructuredTool({
      name,
      description: name,
      schema: z.object({}).passthrough(),
      func: async (input: Record<string, unknown>) => {
        recorder.push({ tool: name, input, durationMs: 1 } as ToolCallRecord);
        return JSON.stringify({ ok: true });
      },
    });
  },
});

type Options = {
  figureBuilds?: boolean;
  binding?: FigureBinding;
  locale?: string | undefined;
  withLanguage?: boolean;
  ws?: { sendMessageToUser: ReturnType<typeof vi.fn> };
  call?: (args: any) => Promise<any>;
};

const buildGraph = (options: Options = {}) => {
  const figureTool = recordingTool("get_figure");
  const figureBuild = vi.fn((ctx: FigureToolContext, recorder: ToolCallRecord[]) =>
    options.figureBuilds === false ? null : figureTool.build(ctx, recorder),
  );
  // The field-access resolver's answer: it refuses "profit" whatever userModuleIds holds (C10).
  const resolveModuleIds = vi.fn(async (ids: string[]) => ids.filter((id) => id !== "profit"));
  const getFigureTool = { build: figureBuild, resolveModuleIds } as unknown as GetFigureTool;
  const countTool = recordingTool("count_records");
  const countBuild = vi.fn((ctx: unknown, recorder: ToolCallRecord[]) => countTool.build(ctx, recorder));
  const countRecordsTool = { build: countBuild } as unknown as CountRecordsTool;
  const resolve = vi.fn(async () => (options.binding === undefined ? null : options.binding));
  const figureBinding = { resolve } as unknown as FigureBindingService;
  const languageResolve = vi.fn(async () => options.locale);
  const responseLanguage =
    options.withLanguage === false ? undefined : ({ resolve: languageResolve } as unknown as ResponseLanguageService);
  const call = vi.fn(
    options.call ?? (async () => ({ answer: "ok", entities: [], tokenUsage: { input: 1, output: 1 } })),
  );
  const service = new GraphNodeService(
    { call } as any,
    { getTypeIndexFor: vi.fn(() => "- demo — anything") } as any,
    {} as any,
    recordingTool("resolve_entity") as any,
    { ...recordingTool("describe_entity"), renderCatalog: () => ({ text: "", types: [], approxTokens: 0 }) } as any,
    recordingTool("search_entities") as any,
    recordingTool("read_entity") as any,
    recordingTool("traverse") as any,
    { get: vi.fn(() => undefined) } as any,
    options.ws as any,
    getFigureTool,
    countRecordsTool,
    figureBinding,
    responseLanguage,
  );
  return { service, call, figureBuild, countBuild, resolve, resolveModuleIds };
};

const state = (extra: Record<string, unknown> = {}) =>
  ({
    companyId: "c",
    userId: "u",
    userModuleIds: ["m"],
    question: "q",
    chatHistory: [],
    ...extra,
  }) as any;

const toolNames = (call: ReturnType<typeof vi.fn>) =>
  (call.mock.calls[0][0].tools as DynamicStructuredTool[]).map((t) => t.name);

describe("GraphNodeService — get_figure and count_records", () => {
  it("adds get_figure and count_records to the tools", async () => {
    const { service, call } = buildGraph();
    await service.execute({ state: state() });
    expect(toolNames(call)).toEqual([
      "resolve_entity",
      "describe_entity",
      "search_entities",
      "read_entity",
      "traverse",
      "get_figure",
      "count_records",
    ]);
  });

  it("leaves get_figure out when GetFigureTool.build returns null", async () => {
    const { service, call } = buildGraph({ figureBuilds: false });
    await service.execute({ state: state() });
    expect(toolNames(call)).not.toContain("get_figure");
    expect(toolNames(call)).toContain("count_records");
  });

  it("resolves the binding once from state.contentType/contentId and passes it in the figure ctx", async () => {
    const binding: FigureBinding = { type: "projects", id: "p1", name: "Project one" };
    // Every pass calls no tool, so the zero-tool retry runs a second pass.
    const { service, call, figureBuild, countBuild, resolve } = buildGraph({ binding, locale: "it" });
    await service.execute({ state: state({ contentType: "projects", contentId: "p1" }) });

    expect(call.mock.calls.length).toBeGreaterThan(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ contentType: "projects", contentId: "p1" });
    const figureCtx = figureBuild.mock.calls[0][0];
    expect(figureCtx).toMatchObject({
      companyId: "c",
      userId: "u",
      userModuleIds: ["m"],
      bound: binding,
      locale: "it",
    });
    expect(countBuild.mock.calls[0][0]).toBe(figureCtx);
  });

  it("builds get_figure and count_records with the resolver's module ids; the other graph tools keep userModuleIds (C10)", async () => {
    const { service, call, figureBuild, countBuild, resolveModuleIds } = buildGraph();
    await service.execute({ state: state({ userModuleIds: ["m", "profit"] }) });
    expect(resolveModuleIds).toHaveBeenCalledTimes(1);
    expect(resolveModuleIds).toHaveBeenCalledWith(["m", "profit"]);
    expect(figureBuild.mock.calls[0][0]).toMatchObject({ userModuleIds: ["m", "profit"], figureModuleIds: ["m"] });
    expect(countBuild.mock.calls[0][0]).toBe(figureBuild.mock.calls[0][0]);
    expect(call).toHaveBeenCalled();
    const resolveTool = (service as any).resolveTool;
    expect(resolveTool.seen[0]).not.toHaveProperty("figureModuleIds");
  });

  it("passes an unreadable binding as it is and falls back to the en locale", async () => {
    const { service, figureBuild } = buildGraph({ binding: "unreadable", locale: undefined });
    await service.execute({ state: state({ contentType: "projects", contentId: "p1" }) });
    expect(figureBuild.mock.calls[0][0]).toMatchObject({ bound: "unreadable", locale: "en" });
  });

  it("uses the en locale when no ResponseLanguageService is provided", async () => {
    const { service, figureBuild } = buildGraph({ withLanguage: false });
    await service.execute({ state: state() });
    expect(figureBuild.mock.calls[0][0]).toMatchObject({ bound: null, locale: "en" });
  });

  for (const name of ["get_figure", "count_records"]) {
    it(`get_figure and count_records count as data loading: a run whose only call is ${name} is not retried`, async () => {
      const { service, call } = buildGraph({
        call: async (args: any) => {
          await args.tools.find((t: DynamicStructuredTool) => t.name === name).func({});
          return { answer: "The figure.", entities: [], tokenUsage: { input: 1, output: 1 } };
        },
      });
      const out = await service.execute({ state: state() });
      expect(call).toHaveBeenCalledTimes(1);
      expect(out.graphContext?.toolCalls.map((c) => c.tool)).toEqual([name]);
    });
  }

  it("humanizeTool status wrapper also wraps the new tools", async () => {
    const ws = { sendMessageToUser: vi.fn(async () => undefined) };
    const { service } = buildGraph({
      ws,
      call: async (args: any) => {
        for (const name of ["get_figure", "count_records"]) {
          await args.tools.find((t: DynamicStructuredTool) => t.name === name).func({});
        }
        return { answer: "ok", entities: [], tokenUsage: { input: 1, output: 1 } };
      },
    });
    await service.execute({ state: state() });
    const statuses = ws.sendMessageToUser.mock.calls.map((c: any[]) => c[2].status);
    expect(statuses).toEqual(["Running get_figure", "Running count_records"]);
  });
});

import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { describe, expect, it, vi } from "vitest";
import { AgentMessageType } from "../../../../common/enums/agentmessage.type";
import type { LLMService } from "../../../../core/llm/services/llm.service";
import type { ResponseLanguageService } from "../../../../foundations/user/services/response-language.service";
import type { FigureBinding } from "../../../figures/interfaces/figure.interface";
import type { FigureBindingService } from "../../../figures/services/figure.binding.service";
import type { GetFigureTool } from "../../../figures/tools/get-figure.tool";
import { MentionLinkResolver } from "../mention-link.resolver";
import { OperatorService } from "../operator.service";

/**
 * The operator resolves the thread's bound record and the reader's locale once
 * per compile, before it builds the tools, so get_figure and count_records see
 * them through OperatorRetrievalContext (spec C19, P6).
 */
describe("OperatorService — figure binding and locale", () => {
  const buildService = (options: { binding?: FigureBinding; locale?: string; withServices?: boolean } = {}) => {
    const order: string[] = [];
    const callStep = vi.fn<LLMService["callStep"]>(async () => ({
      message: new AIMessage({ content: "done" }),
      tokenUsage: { input: 1, output: 1 },
    }));
    const llm = {
      callStep,
      call: vi.fn(async () => ({ answer: "ok", questions: [], tokenUsage: { input: 1, output: 1 } })),
    } as any;
    const toolRegistry = {
      build: vi.fn((_ctx: unknown, _recorder: unknown) => {
        order.push("build");
        return [];
      }),
    } as any;
    const resolve = vi.fn(async () => {
      order.push("resolve");
      return options.binding ?? null;
    });
    const languageResolve = vi.fn(async () => options.locale);
    // The field-access resolver's answer: it refuses "profit" whatever userModuleIds holds (C10).
    const resolveModuleIds = vi.fn(async (ids: string[]) => {
      order.push("resolveModuleIds");
      return ids.filter((id) => id !== "profit");
    });
    const service = new OperatorService(
      llm,
      toolRegistry,
      { getSaver: vi.fn(async () => new MemorySaver()) } as any,
      { get: vi.fn(() => undefined) } as any,
      undefined,
      undefined,
      undefined,
      undefined,
      { settleRun: vi.fn(async () => undefined) } as unknown as MentionLinkResolver,
      options.withServices === false ? undefined : ({ resolve } as unknown as FigureBindingService),
      options.withServices === false ? undefined : ({ resolve: languageResolve } as unknown as ResponseLanguageService),
      options.withServices === false ? undefined : ({ resolveModuleIds } as unknown as GetFigureTool),
    );
    return { service, toolRegistry, resolve, order, resolveModuleIds };
  };

  const run = (service: OperatorService) =>
    service.run({
      companyId: "c",
      userId: "u",
      userModuleIds: ["m1"],
      contentType: "projects",
      contentId: "p1",
      messages: [{ type: AgentMessageType.User, content: "hi" }],
      question: "hi",
      threadId: "a:1",
    });

  it("compileGraph resolves the binding from ctx.contentType/contentId and the locale before toolRegistry.build", async () => {
    const binding: FigureBinding = { type: "projects", id: "p1", name: "Project one" };
    const { service, toolRegistry, resolve, order } = buildService({ binding, locale: "it" });
    await run(service);

    expect(resolve).toHaveBeenCalledWith({ contentType: "projects", contentId: "p1" });
    expect(order.indexOf("resolve")).toBeLessThan(order.indexOf("build"));
    expect(toolRegistry.build.mock.calls[0][0]).toMatchObject({ figureBound: binding, locale: "it" });
  });

  it("compileGraph resolves figureModuleIds through GetFigureTool before toolRegistry.build (C10)", async () => {
    const { service, toolRegistry, resolveModuleIds, order } = buildService({});
    await run(service);
    expect(resolveModuleIds).toHaveBeenCalledWith(["m1"]);
    expect(order.indexOf("resolveModuleIds")).toBeLessThan(order.indexOf("build"));
    expect(toolRegistry.build.mock.calls[0][0]).toMatchObject({ userModuleIds: ["m1"], figureModuleIds: ["m1"] });
  });

  it("falls back to no binding and the en locale without the services", async () => {
    const { service, toolRegistry } = buildService({ withServices: false });
    await run(service);
    expect(toolRegistry.build.mock.calls[0][0]).toMatchObject({ figureBound: null, locale: "en" });
    expect(toolRegistry.build.mock.calls[0][0]).not.toHaveProperty("figureModuleIds");
  });

  it("uses en when the language service resolves nothing", async () => {
    const { service, toolRegistry } = buildService({ locale: undefined });
    await run(service);
    expect(toolRegistry.build.mock.calls[0][0]).toMatchObject({ figureBound: null, locale: "en" });
  });
});

import { AIMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { describe, expect, it, vi } from "vitest";
import { AgentMessageType } from "../../../../common/enums/agentmessage.type";
import type { LLMService } from "../../../../core/llm/services/llm.service";
import { UPFRONT_CATALOG_MAX_TOKENS } from "../../../graph/tools/describe-entity.tool";
import { OPERATOR_CATALOG_FRAMING, OPERATOR_MAP_FRAMING } from "../../prompts/operator.catalog.prompt";
import { MentionLinkResolver } from "../mention-link.resolver";
import { OperatorService } from "../operator.service";

describe("OperatorService up-front type catalog", () => {
  type Rendered = { text: string; types: string[]; approxTokens: number };
  const buildService = (catalog?: Rendered, map?: Rendered) => {
    const callStep = vi.fn<LLMService["callStep"]>(async () => ({
      message: new AIMessage({ content: "done" }),
      tokenUsage: { input: 1, output: 1 },
    }));
    const llm = {
      callStep,
      call: vi.fn(async () => ({ answer: "ok", questions: [], tokenUsage: { input: 1, output: 1 } })),
    } as any;
    const toolRegistry = { build: vi.fn((_ctx: unknown, _recorder: unknown) => []) } as any;
    const checkpointer = { getSaver: vi.fn(async () => new MemorySaver()) } as any;
    const configService = { get: vi.fn(() => undefined) } as any;
    const describeEntityTool = catalog
      ? ({
          renderCatalog: vi.fn(() => catalog),
          renderMap: vi.fn(() => map ?? { text: "", types: [], approxTokens: 0 }),
        } as any)
      : undefined;
    const service = new OperatorService(
      llm,
      toolRegistry,
      checkpointer,
      configService,
      undefined,
      undefined,
      undefined,
      describeEntityTool,
      { settleRun: vi.fn(async () => undefined) } as unknown as MentionLinkResolver,
    );
    return { service, callStep, toolRegistry, describeEntityTool };
  };

  const run = (service: OperatorService, seed = false) =>
    service.run({
      companyId: "c",
      userId: "u",
      userModuleIds: ["m1"],
      messages: [{ type: AgentMessageType.User, content: "hi" }],
      question: "hi",
      threadId: "a:1",
      ...(seed ? { seedContexts: [{ title: "T", content: "C" }] } : {}),
    });

  it("puts the catalog right after the main prompt and marks its types as described", async () => {
    const { service, callStep, toolRegistry, describeEntityTool } = buildService({
      text: "## things\nfields: name",
      types: ["things", "places"],
      approxTokens: 10,
    });
    await run(service, true);

    expect(describeEntityTool.renderCatalog).toHaveBeenCalledWith(expect.objectContaining({ userModuleIds: ["m1"] }));
    const systemPrompts = (callStep.mock.calls[0][0] as any).systemPrompts as string[];
    expect(systemPrompts).toHaveLength(3);
    expect(systemPrompts[1]).toBe(OPERATOR_CATALOG_FRAMING + "\n\n## things\nfields: name");
    expect(systemPrompts[2]).toContain("--- T ---");
    const toolCtx = toolRegistry.build.mock.calls[0][0] as { preDescribedTypes?: ReadonlySet<string> };
    expect([...(toolCtx.preDescribedTypes ?? [])]).toEqual(["things", "places"]);
  });

  it("gives the map and keeps describe-on-demand when the catalog is over the size limit", async () => {
    const { service, callStep, toolRegistry } = buildService(
      { text: "big", types: ["things"], approxTokens: UPFRONT_CATALOG_MAX_TOKENS + 1 },
      { text: "Types:\n- things: a thing", types: ["things"], approxTokens: 8 },
    );
    await run(service);

    const systemPrompts = (callStep.mock.calls[0][0] as any).systemPrompts as string[];
    expect(systemPrompts).toHaveLength(2);
    expect(systemPrompts[1]).toBe(OPERATOR_MAP_FRAMING + "\n\nTypes:\n- things: a thing");
    const toolCtx = toolRegistry.build.mock.calls[0][0] as any;
    expect(toolCtx.preDescribedTypes).toBeUndefined();
    expect(toolCtx.describeOnFirstUse.seen).toBeInstanceOf(Set);
  });

  it("gives neither when the map itself is over the size limit", async () => {
    const { service, callStep, toolRegistry } = buildService(
      { text: "big", types: ["things"], approxTokens: UPFRONT_CATALOG_MAX_TOKENS + 1 },
      { text: "big map", types: ["things"], approxTokens: UPFRONT_CATALOG_MAX_TOKENS + 1 },
    );
    await run(service);

    expect((callStep.mock.calls[0][0] as any).systemPrompts).toHaveLength(1);
    expect((toolRegistry.build.mock.calls[0][0] as any).describeOnFirstUse).toBeUndefined();
  });

  it("keeps describe-on-demand when the user can read no type", async () => {
    const { service, callStep, toolRegistry } = buildService({ text: "", types: [], approxTokens: 0 });
    await run(service);

    expect((callStep.mock.calls[0][0] as any).systemPrompts).toHaveLength(1);
    expect((toolRegistry.build.mock.calls[0][0] as any).preDescribedTypes).toBeUndefined();
  });

  it("runs as before without the describe tool", async () => {
    const { service, callStep, toolRegistry } = buildService();
    await run(service);

    expect((callStep.mock.calls[0][0] as any).systemPrompts).toHaveLength(1);
    expect((toolRegistry.build.mock.calls[0][0] as any).preDescribedTypes).toBeUndefined();
  });
});

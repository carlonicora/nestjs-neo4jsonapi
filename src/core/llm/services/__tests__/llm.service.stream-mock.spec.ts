import { describe, expect, it, type Mocked, vi } from "vitest";
import type { ConfigService } from "@nestjs/config";
import type { BaseConfigInterface } from "../../../../config/interfaces";
import type { LLMCallDumper } from "../llm-call-dumper.service";
import type { ModelService } from "../model.service";
import { HumanMessage } from "@langchain/core/messages";
import { z } from "zod";
import { LLMService } from "../llm.service";
import { ModelWeight } from "../../enums/model.weight";
import { mockFromZodSchema } from "../../utils/mock-from-zod";
import { TokenUsageService } from "../../../../foundations/tokenusage/services/tokenusage.service";

/**
 * MOCK_AI on with an empty chain: no connection resolves, so any attempt to read
 * the resolved config or build a model throws. The streaming entry points must
 * answer with their mock shapes before touching the model service, and the
 * tool-calling entry points (which do reach the mock model) must not write usage.
 */
function makeService(model?: unknown) {
  const modelService: Mocked<Pick<ModelService, "getResolvedConfig" | "getLLM">> = {
    getResolvedConfig: vi.fn((weight?: ModelWeight) => {
      if (model) return { model: "mock", provider: "openrouter" };
      throw new Error(`no ${String(weight)} AI connection configured`);
    }),
    getLLM: vi.fn(() => {
      if (model) return model;
      throw new Error("no AI connection configured");
    }) as unknown as Mocked<ModelService>["getLLM"],
  } as unknown as Mocked<Pick<ModelService, "getResolvedConfig" | "getLLM">>;
  const session = {
    recordInputs: vi.fn(),
    startIteration: vi.fn(),
    recordResponse: vi.fn(),
    recordToolResult: vi.fn(),
    close: vi.fn(),
  };
  const dumper = { startSession: vi.fn().mockReturnValue(session) } as unknown as Mocked<LLMCallDumper>;
  const config = { get: vi.fn().mockReturnValue({ mock: true }) } as unknown as Mocked<
    ConfigService<BaseConfigInterface>
  >;
  const tokenUsageService = {
    computeCost: vi.fn(),
    recordTokenUsage: vi.fn(),
  } as unknown as TokenUsageService;
  const svc = new LLMService(modelService as unknown as ModelService, config, dumper, tokenUsageService);
  return { svc, modelService, dumper, tokenUsageService };
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}

const outputSchema = z.object({ paragraph: z.string(), count: z.number() });

describe("LLMService streaming under MOCK_AI", () => {
  it("streamCall yields the schema mock once and resolves it with zero usage, building no model", async () => {
    const { svc, modelService, dumper } = makeService();

    const { partialObjectStream, result } = await svc.streamCall({
      systemPrompts: ["system"],
      instructions: "write",
      inputParams: {},
      outputSchema,
      modelWeight: ModelWeight.Large,
    } as Parameters<LLMService["streamCall"]>[0]);

    const expected = mockFromZodSchema(outputSchema);
    const parts = await collect(partialObjectStream);
    expect(parts).toEqual([expected]);
    await expect(result).resolves.toEqual({
      ...expected,
      tokenUsage: { input: 0, output: 0 },
      modelWeight: ModelWeight.Large,
    });
    expect(modelService.getResolvedConfig).not.toHaveBeenCalled();
    expect(modelService.getLLM).not.toHaveBeenCalled();
    expect(dumper.startSession).not.toHaveBeenCalled();
  });

  it("streamText yields one mock text part and resolves the mock result, building no model", async () => {
    const { svc, modelService, dumper } = makeService();

    const { fullStream, result } = await svc.streamText({
      systemPrompts: ["system"],
      prompt: "narrate",
      modelWeight: ModelWeight.Lite,
    });

    const parts = await collect(fullStream);
    expect(parts).toEqual([{ type: "text", delta: "mock" }]);
    await expect(result).resolves.toEqual({
      text: "mock",
      reasoning: "",
      tokenUsage: { input: 0, output: 0 },
      modelWeight: ModelWeight.Lite,
    });
    expect(modelService.getResolvedConfig).not.toHaveBeenCalled();
    expect(dumper.startSession).not.toHaveBeenCalled();
  });
});

describe("LLMService usage under MOCK_AI", () => {
  const relationship = { relationshipId: "rel-1", relationshipType: "Campaign", tokenUsageType: "text" };

  it("extractViaTool records no token usage", async () => {
    const response = { content: "", tool_calls: [{ id: "c1", name: "extract", args: { name: "mock" } }] };
    const model = { bindTools: vi.fn().mockReturnValue({ invoke: vi.fn().mockResolvedValue(response) }) };
    const { svc, tokenUsageService } = makeService(model);

    const out = await svc.extractViaTool({
      systemPrompts: ["system"],
      prompt: "extract",
      tool: { name: "extract", description: "extract", schema: z.object({ name: z.string() }) },
      ...relationship,
    });

    expect(out).toEqual({ name: "mock" });
    expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
  });

  it("callStep records no token usage", async () => {
    const response = { content: "mock", tool_calls: [] };
    const model = { invoke: vi.fn().mockResolvedValue(response), bindTools: vi.fn() };
    const { svc, tokenUsageService } = makeService(model);

    const out = await svc.callStep({
      systemPrompts: ["system"],
      messages: [new HumanMessage("go")],
      tools: [],
      ...relationship,
    });

    expect(out.message).toBe(response);
    expect(tokenUsageService.recordTokenUsage).not.toHaveBeenCalled();
  });
});

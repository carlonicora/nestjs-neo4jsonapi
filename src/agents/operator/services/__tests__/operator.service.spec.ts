import { describe, it, expect, beforeEach, vi, type Mock } from "vitest";
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { MemorySaver } from "@langchain/langgraph";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { OPERATOR_INLINE_LINKS_INSTRUCTION, OperatorService, renderApprovalEditsNote } from "../operator.service";
import { OperatorTurnAbort } from "../../errors/operator-turn-abort.error";
import { OperatorToolRegistry } from "../../tools/operator.tool.registry";
import { OperatorCheckpointerService } from "../operator.checkpointer.service";
import { LLMService } from "../../../../core/llm/services/llm.service";
import { ModelWeight } from "../../../../core/llm/enums/model.weight";
import { AgentMessageType } from "../../../../common/enums/agentmessage.type";
import type { OperatorContextState } from "../../contexts/operator.context";
import type { OperatorToolCallRecord, OperatorToolDefinition } from "../../interfaces/operator.tool.interface";
import type { ToolCallRecord } from "../../../graph/tools/tool.factory";
import { modelRegistry } from "../../../../common/registries/registry";
import { MentionLinkResolver } from "../mention-link.resolver";
import { runHashOf } from "../../../graph/services/mention-links";

function aiMessageWithToolCall(name: string, args: Record<string, unknown>, id = "call_1"): AIMessage {
  return new AIMessage({
    content: "",
    tool_calls: [{ id, name, args, type: "tool_call" }],
  });
}

describe("OperatorService", () => {
  let service: OperatorService;
  let callStep: Mock;
  let llmCall: Mock;
  let registryBuild: Mock;
  let testToolExecutions: Array<Record<string, unknown>>;
  let readToolExecutions: number;
  let abortCause: unknown;
  let guardObservations: Array<"satisfied" | "blocked">;
  let settleRun: Mock;
  let readToolCalls: Mock;

  const baseParams = {
    companyId: "550e8400-e29b-41d4-a716-446655440000",
    userId: "660e8400-e29b-41d4-a716-446655440001",
    userModuleIds: ["mod-1"],
    messages: [{ type: AgentMessageType.User, content: "do the thing" }],
    question: "do the thing",
    threadId: "assistant-1:msg-1",
  };

  beforeEach(async () => {
    callStep = vi.fn();
    llmCall = vi.fn();
    testToolExecutions = [];
    readToolExecutions = 0;
    guardObservations = [];

    const destructiveTool = new DynamicStructuredTool({
      name: "operator_test_action",
      description: "Test-only destructive action.",
      schema: z.object({ note: z.string() }),
      func: async (input: { note: string }) => {
        testToolExecutions.push(input);
        return JSON.stringify({ executed: true, note: input.note });
      },
    });

    const throwingReadTool = new DynamicStructuredTool({
      name: "operator_failing_read",
      description: "Read-only tool that always throws.",
      schema: z.object({ query: z.string().optional() }),
      func: async () => {
        readToolExecutions += 1;
        throw new Error("boom");
      },
    });

    const abortingReadTool = new DynamicStructuredTool({
      name: "operator_aborting_read",
      description: "Read-only tool that ends the turn.",
      schema: z.object({ query: z.string().optional() }),
      func: async () => {
        throw new OperatorTurnAbort(abortCause);
      },
    });

    const definitions: OperatorToolDefinition[] = [
      {
        tool: destructiveTool,
        destructive: true,
        summarise: (args: Record<string, unknown>) => `Test action: ${String(args.note)}`,
        present: async (args: Record<string, unknown>) => ({
          type: "notes",
          target: { id: "note-1", type: "notes", label: String(args.note) },
        }),
      },
      { tool: throwingReadTool, destructive: false },
      { tool: abortingReadTool, destructive: false },
    ];

    // Like the real registry: tools are closures over the per-compile recorder.
    registryBuild = vi.fn((_ctx: unknown, recorder: ToolCallRecord[]) => {
      const recordingTool = new DynamicStructuredTool({
        name: "recorder_dependency",
        description: "Read-only tool that records its call into the recorder.",
        schema: z.object({ note: z.string().optional() }),
        func: async (input: { note?: string }) => {
          const record: OperatorToolCallRecord = {
            tool: "recorder_dependency",
            input: input as Record<string, unknown>,
            durationMs: 1,
            citations: [{ chunkId: "chunk-1", relevance: 90 }],
          };
          recorder.push(record);
          recorder.push({ tool: "read_entity", input: { type: "documents", id: "doc-1" }, durationMs: 1 });
          return JSON.stringify({ recorded: true });
        },
      });

      // Mirrors the describe-before-read guard in read-entity.tool.ts: succeeds
      // only if the recorder still contains the recorder_dependency record.
      const guardedReadTool = new DynamicStructuredTool({
        name: "guarded_read",
        description: "Read-only tool gated on a prior recorder_dependency record.",
        schema: z.object({}),
        func: async () => {
          const satisfied = recorder.some((c) => c.tool === "recorder_dependency");
          guardObservations.push(satisfied ? "satisfied" : "blocked");
          if (!satisfied) return "You must call recorder_dependency first.";
          recorder.push({ tool: "guarded_read", input: {}, durationMs: 1 });
          return JSON.stringify({ ok: true });
        },
      });

      return [
        ...definitions,
        { tool: recordingTool, destructive: false },
        { tool: guardedReadTool, destructive: false },
      ];
    });
    const registry = { build: registryBuild };
    const saver = new MemorySaver();
    readToolCalls = vi.fn(async () => []);
    const checkpointer = { getSaver: vi.fn(async () => saver), readToolCalls };
    settleRun = vi.fn(async () => undefined);
    const resolver = { settleRun };
    const llm = { callStep, call: llmCall };
    const configService = { get: vi.fn(() => ({})) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        OperatorService,
        { provide: LLMService, useValue: llm },
        { provide: OperatorToolRegistry, useValue: registry },
        { provide: OperatorCheckpointerService, useValue: checkpointer },
        { provide: ConfigService, useValue: configService },
        { provide: MentionLinkResolver, useValue: resolver },
      ],
    }).compile();

    service = moduleRef.get(OperatorService);
  });

  it("completes with the agent's own last message as the answer; finalise only writes the questions", async () => {
    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 10, output: 5 } });
    llmCall.mockResolvedValueOnce({
      questions: ["one?", "two?", "three?", "four?"],
      tokenUsage: { input: 5, output: 5 },
      modelWeight: ModelWeight.Normal,
    });

    const result = await service.run(baseParams);

    expect(result.kind).toBe("completed");
    if (result.kind === "completed") {
      expect(result.answer).toBe("done");
      expect(result.questions).toEqual(["one?", "two?", "three?"]);
      expect(result.tokens).toEqual({ input: 15, output: 10 });
    }
    expect(callStep).toHaveBeenCalledTimes(1);
    expect(llmCall).toHaveBeenCalledTimes(1);

    // LLMService.call() renders inputParams ONLY via {placeholder} substitution
    // in the instructions template. The questions call sees the question and the
    // answer, never the transcript.
    const questionsArgs = llmCall.mock.calls[0][0];
    expect(questionsArgs.instructions).toContain("{question}");
    expect(questionsArgs.instructions).toContain("{answer}");
    expect(questionsArgs.instructions).not.toContain("{conversation}");
    expect(questionsArgs.inputParams).toEqual({ question: "do the thing", answer: "done" });
    expect(Object.keys(questionsArgs.outputSchema.shape)).toEqual(["questions"]);
  });

  it("reads the answer from the text parts of an array content", async () => {
    callStep.mockResolvedValueOnce({
      message: new AIMessage({
        content: [
          { type: "text", text: "Hello " },
          { type: "text", text: "there." },
        ],
      }),
      tokenUsage: { input: 1, output: 1 },
    });
    llmCall.mockResolvedValueOnce({ questions: [], tokenUsage: { input: 1, output: 1 } });

    const result = await service.run(baseParams);

    if (result.kind !== "completed") throw new Error("expected completed");
    expect(result.answer).toBe("Hello there.");
  });

  it("keeps the answer when the questions call fails", async () => {
    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockRejectedValueOnce(new Error("llm down"));

    const result = await service.run(baseParams);

    if (result.kind !== "completed") throw new Error("expected completed");
    expect(result.answer).toBe("done");
    expect(result.questions).toEqual([]);
  });

  it("falls back to writing the answer from the transcript when the agent's text is empty", async () => {
    callStep.mockResolvedValueOnce({ message: new AIMessage("   "), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "fallback answer",
      questions: ["next?"],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const result = await service.run(baseParams);

    if (result.kind !== "completed") throw new Error("expected completed");
    expect(result.answer).toBe("fallback answer");
    expect(result.questions).toEqual(["next?"]);
    expect(llmCall).toHaveBeenCalledTimes(1);
    const args = llmCall.mock.calls[0][0];
    expect(args.instructions).toContain("{question}");
    expect(args.instructions).toContain("{conversation}");
    expect(args.inputParams).toHaveProperty("conversation");
  });

  it("falls back to writing the answer from the transcript when the iteration cap is reached", async () => {
    callStep.mockImplementation(async () => ({
      message: aiMessageWithToolCall("recorder_dependency", { note: "again" }),
      tokenUsage: { input: 1, output: 1 },
    }));
    llmCall.mockResolvedValueOnce({
      answer: "capped answer",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const result = await service.run(baseParams);

    if (result.kind !== "completed") throw new Error("expected completed");
    expect(callStep).toHaveBeenCalledTimes(15);
    expect(result.answer).toBe("capped answer");
    expect(llmCall).toHaveBeenCalledTimes(1);
    // The fallback transcript surfaces tool_calls carried by AIMessages.
    const conversation = llmCall.mock.calls[0][0].inputParams.conversation;
    expect(conversation).toContain('[requested tools: recorder_dependency({"note":"again"})');
  });

  describe("usage attribution", () => {
    beforeEach(() => {
      modelRegistry.register({ nodeName: "project", labelName: "Project", type: "projects" } as any);
    });

    const completeOneTurn = async (scope: { scopeId?: string; scopeType?: string; assistantId?: string }) => {
      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 10, output: 5 } });
      llmCall.mockResolvedValueOnce({
        answer: "done",
        questions: [],
        tokenUsage: { input: 5, output: 5 },
        modelWeight: ModelWeight.Normal,
      });
      await service.run({ ...baseParams, ...scope });
    };

    it("bills both the agent step and the finalise call to the run's scope root", async () => {
      await completeOneTurn({ scopeId: "project-1", scopeType: "projects" });

      const expected = {
        tokenUsageType: "operator",
        relationshipId: "project-1",
        relationshipType: "Project",
      };
      expect(callStep).toHaveBeenCalledWith(expect.objectContaining(expected));
      expect(llmCall).toHaveBeenCalledWith(expect.objectContaining(expected));
    });

    it("falls back to the assistant thread when the turn has no scope root", async () => {
      await completeOneTurn({ assistantId: "assistant-1" });

      const expected = {
        tokenUsageType: "operator",
        relationshipId: "assistant-1",
        relationshipType: "Assistant",
      };
      expect(callStep).toHaveBeenCalledWith(expect.objectContaining(expected));
      expect(llmCall).toHaveBeenCalledWith(expect.objectContaining(expected));
    });

    it("leaves the relationship unset when there is neither a scope nor a thread", async () => {
      await completeOneTurn({});

      for (const mock of [callStep, llmCall]) {
        const args = mock.mock.calls[0][0];
        expect(args.tokenUsageType).toBe("operator");
        expect(args.relationshipId).toBeUndefined();
        expect(args.relationshipType).toBeUndefined();
      }
    });
  });

  it("freezes on a destructive tool and resumes approved, executing it exactly once", async () => {
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "x" }),
      tokenUsage: { input: 1, output: 1 },
    });

    const first = await service.run(baseParams);

    expect(first).toMatchObject({ kind: "pending_approval", toolName: "operator_test_action" });
    if (first.kind === "pending_approval") {
      expect(first.toolArgs).toEqual({ note: "x" });
      expect(first.summary).toBe("Test action: x");
      // the name-resolved proposal the approval card renders instead of toolArgs
      expect(first.proposal).toEqual({ type: "notes", target: { id: "note-1", type: "notes", label: "x" } });
    }
    expect(testToolExecutions).toHaveLength(0);

    callStep.mockResolvedValueOnce({ message: new AIMessage("finished"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "finished",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const second = await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
    });

    expect(second.kind).toBe("completed");
    expect(testToolExecutions).toHaveLength(1);
    expect(testToolExecutions[0]).toEqual({ note: "x" });
  });

  it("awaits an async summarise, and a failing present leaves the approval intact without a proposal", async () => {
    const asyncTool = new DynamicStructuredTool({
      name: "operator_async_action",
      description: "Test-only destructive action whose hooks are async.",
      schema: z.object({ note: z.string() }),
      func: async () => JSON.stringify({ executed: true }),
    });
    registryBuild.mockImplementationOnce(() => [
      {
        tool: asyncTool,
        destructive: true,
        summarise: async (args: Record<string, unknown>) => `Async action: ${String(args.note)}`,
        present: async () => {
          throw new Error("name resolution exploded");
        },
      } satisfies OperatorToolDefinition,
    ]);
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_async_action", { note: "y" }),
      tokenUsage: { input: 1, output: 1 },
    });

    const first = await service.run({ ...baseParams, threadId: "assistant-1:msg-async" });

    expect(first).toMatchObject({ kind: "pending_approval", toolName: "operator_async_action" });
    if (first.kind === "pending_approval") {
      expect(first.summary).toBe("Async action: y");
      expect(first.proposal).toBeUndefined();
    }
  });

  describe("pre-flight validation of destructive calls", () => {
    /** A destructive tool whose `validate` verdict the test controls. */
    const buildValidatedTool = (verdict: string | null) => {
      const executions: Array<Record<string, unknown>> = [];
      const present = vi.fn(async () => ({ type: "notes" }));
      const tool = new DynamicStructuredTool({
        name: "operator_validated_action",
        description: "Test-only destructive action with a validate hook.",
        schema: z.object({ note: z.string() }),
        func: async (input: { note: string }) => {
          executions.push(input);
          return JSON.stringify({ executed: true });
        },
      });
      const validate = vi.fn(async () => verdict);
      registryBuild.mockImplementation(() => [
        {
          tool,
          destructive: true,
          summarise: () => "Validated action",
          present,
          validate,
        } satisfies OperatorToolDefinition,
      ]);
      return { executions, present, validate };
    };

    it("turns a rejected call into a tool error instead of asking the user to approve it", async () => {
      const { executions, present, validate } = buildValidatedTool(
        'Field "tldr" on articles is not writable. Writable fields: [name, description].',
      );
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall("operator_validated_action", { note: "x" }),
        tokenUsage: { input: 1, output: 1 },
      });
      callStep.mockResolvedValueOnce({ message: new AIMessage("understood"), tokenUsage: { input: 1, output: 1 } });
      llmCall.mockResolvedValueOnce({
        answer: "That field cannot be set.",
        questions: [],
        tokenUsage: { input: 1, output: 1 },
        modelWeight: ModelWeight.Normal,
      });

      const result = await service.run({ ...baseParams, threadId: "assistant-1:msg-validate" });

      // No interrupt, no approval card built, no execution.
      expect(result.kind).toBe("completed");
      expect(validate).toHaveBeenCalledWith({ note: "x" });
      expect(present).not.toHaveBeenCalled();
      expect(executions).toEqual([]);

      const secondStepMessages = callStep.mock.calls[1][0].messages;
      const errorMessage = secondStepMessages.find(
        (m: unknown) => m instanceof ToolMessage && String(m.content).includes("Tool error:"),
      ) as ToolMessage;
      expect(String(errorMessage.content)).toContain("is not writable");
    });

    it("freezes the run as usual when validate passes", async () => {
      const { validate } = buildValidatedTool(null);
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall("operator_validated_action", { note: "x" }),
        tokenUsage: { input: 1, output: 1 },
      });

      const result = await service.run({ ...baseParams, threadId: "assistant-1:msg-validate-ok" });

      expect(result).toMatchObject({ kind: "pending_approval", toolName: "operator_validated_action" });
      expect(validate).toHaveBeenCalledTimes(1);
    });
  });

  describe("approval edits", () => {
    const DOC = JSON.stringify([{ id: "b1", type: "paragraph", props: {}, content: [], children: [] }]);

    /** A create-like destructive tool: edits merge into `fields`; "bad" names are refused. */
    const buildEditableTool = () => {
      const executions: Array<Record<string, unknown>> = [];
      const tool = new DynamicStructuredTool({
        name: "operator_editable_action",
        description: "Test-only editable destructive action.",
        schema: z.object({ fields: z.record(z.string(), z.unknown()) }),
        func: async (input: { fields: Record<string, unknown> }) => {
          executions.push(input);
          return JSON.stringify({ created: true });
        },
      });
      const validate = vi.fn(async (args: Record<string, unknown>) =>
        (args.fields as Record<string, unknown>)?.name === "bad" ? 'Field "name" is not acceptable.' : null,
      );
      registryBuild.mockImplementation(() => [
        {
          tool,
          destructive: true,
          summarise: () => "Create a record",
          present: async (args: Record<string, unknown>) => ({
            type: "articles",
            attributes: { ...(args.fields as Record<string, unknown>) },
            editable: { name: "text", description: "richtext" },
          }),
          validate,
          applyEdits: (args: Record<string, unknown>, edits: Record<string, string>) => ({
            ...args,
            fields: { ...(args.fields as Record<string, unknown>), ...edits },
          }),
        } satisfies OperatorToolDefinition,
      ]);
      return { executions, validate };
    };

    const approveWithEdits = async (
      threadId: string,
      toolName: string,
      args: Record<string, unknown>,
      edits: Record<string, string>,
    ) => {
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall(toolName, args),
        tokenUsage: { input: 1, output: 1 },
      });
      const first = await service.run({ ...baseParams, threadId });
      expect(first.kind).toBe("pending_approval");

      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
      llmCall.mockResolvedValueOnce({
        answer: "done",
        questions: [],
        tokenUsage: { input: 1, output: 1 },
        modelWeight: ModelWeight.Normal,
      });
      const result = await service.resume({
        threadId,
        approved: true,
        edits,
        companyId: baseParams.companyId,
        userId: baseParams.userId,
        userModuleIds: baseParams.userModuleIds,
      });
      const toolMessage = callStep.mock.calls[callStep.mock.calls.length - 1][0].messages.find(
        (m: unknown) => m instanceof ToolMessage,
      ) as ToolMessage;
      return { result, toolMessage };
    };

    it("runs the tool with the edited fields and tells the model which fields the user changed", async () => {
      const { executions, validate } = buildEditableTool();

      const { result, toolMessage } = await approveWithEdits(
        "assistant-1:msg-edit",
        "operator_editable_action",
        { fields: { name: "Marcus", description: "# Old" } },
        { name: "Zed", description: DOC },
      );

      expect(result.kind).toBe("completed");
      if (result.kind === "completed") expect(result.actionError).toBeUndefined();
      expect(executions).toEqual([{ fields: { name: "Zed", description: DOC } }]);
      expect(validate).toHaveBeenLastCalledWith({ fields: { name: "Zed", description: DOC } });

      const content = String(toolMessage.content);
      expect(content.startsWith("The user edited these fields before approving")).toBe(true);
      expect(content).toContain('name = "Zed"');
      expect(content).toContain("description");
      // A rich-text value is named, never dumped.
      expect(content).not.toContain('"paragraph"');
      expect(content).toContain(JSON.stringify({ created: true }));
    });

    it("refuses edited args that fail validation: nothing runs and the error is the action's", async () => {
      const { executions } = buildEditableTool();

      const { result, toolMessage } = await approveWithEdits(
        "assistant-1:msg-edit-bad",
        "operator_editable_action",
        { fields: { name: "Marcus" } },
        { name: "bad" },
      );

      expect(executions).toEqual([]);
      expect(result.kind).toBe("completed");
      if (result.kind === "completed") expect(result.actionError).toBe('Field "name" is not acceptable.');
      expect(String(toolMessage.content)).toBe('Tool error: Field "name" is not acceptable.');
    });

    it("a destructive tool without applyEdits ignores edits and runs the model's args", async () => {
      const { toolMessage } = await approveWithEdits(
        "assistant-1:msg-edit-ignored",
        "operator_test_action",
        { note: "x" },
        { note: "changed" },
      );

      expect(testToolExecutions).toEqual([{ note: "x" }]);
      expect(String(toolMessage.content)).not.toContain("The user edited");
    });

    it("renderApprovalEditsNote lists text values and names rich-text fields only", () => {
      expect(
        renderApprovalEditsNote({ name: "Zed", description: "plain" }, { name: "text", description: "richtext" }),
      ).toBe(
        'The user edited these fields before approving, and the record was saved with the edited values: name = "Zed", description.',
      );
      // A BlockNote document is never dumped, even without the editable map.
      expect(renderApprovalEditsNote({ notes: DOC })).toBe(
        "The user edited these fields before approving, and the record was saved with the edited values: notes.",
      );
    });
  });

  describe("actionError", () => {
    /** A destructive tool that REPORTS a refusal instead of throwing, like the write tools. */
    const buildRefusingTool = (result: string) => {
      const tool = new DynamicStructuredTool({
        name: "operator_refusing_action",
        description: "Test-only destructive action that refuses.",
        schema: z.object({ note: z.string() }),
        func: async () => result,
      });
      registryBuild.mockImplementation(() => [
        { tool, destructive: true, summarise: () => "Refusing action" } satisfies OperatorToolDefinition,
      ]);
    };

    const approveOne = async (threadId: string) => {
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall("operator_refusing_action", { note: "x" }),
        tokenUsage: { input: 1, output: 1 },
      });
      const first = await service.run({ ...baseParams, threadId });
      expect(first.kind).toBe("pending_approval");

      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
      llmCall.mockResolvedValueOnce({
        answer: "done",
        questions: [],
        tokenUsage: { input: 1, output: 1 },
        modelWeight: ModelWeight.Normal,
      });
      return service.resume({
        threadId,
        approved: true,
        companyId: baseParams.companyId,
        userId: baseParams.userId,
        userModuleIds: baseParams.userModuleIds,
      });
    };

    it("carries the error an approved tool returned instead of writing", async () => {
      buildRefusingTool(JSON.stringify({ error: 'A articles record with id "ghost" was not found.' }));

      const result = await approveOne("assistant-1:msg-refused");

      expect(result.kind).toBe("completed");
      if (result.kind === "completed") {
        expect(result.actionError).toBe('A articles record with id "ghost" was not found.');
      }
    });

    it("carries the error onto a resume that pauses again on another approval", async () => {
      // The approved write refuses, the model reacts by proposing ANOTHER
      // destructive call, so the resume comes back pending instead of completed.
      // Reading the error only off `completed` marked the refused action executed.
      const refused = 'A articles record with id "ghost" was not found.';
      const secondTool = new DynamicStructuredTool({
        name: "operator_second_action",
        description: "Test-only second destructive action.",
        schema: z.object({ note: z.string() }),
        func: async () => JSON.stringify({ created: true }),
      });
      const refusingTool = new DynamicStructuredTool({
        name: "operator_refusing_action",
        description: "Test-only destructive action that refuses.",
        schema: z.object({ note: z.string() }),
        func: async () => JSON.stringify({ error: refused }),
      });
      registryBuild.mockImplementation(() => [
        { tool: refusingTool, destructive: true, summarise: () => "Refusing action" },
        { tool: secondTool, destructive: true, summarise: () => "Second action" },
      ]);

      const threadId = "assistant-1:msg-refused-then-pending";
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall("operator_refusing_action", { note: "x" }),
        tokenUsage: { input: 1, output: 1 },
      });
      const first = await service.run({ ...baseParams, threadId });
      expect(first.kind).toBe("pending_approval");

      // After the refusal the model proposes a second destructive call.
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall("operator_second_action", { note: "y" }, "call_2"),
        tokenUsage: { input: 1, output: 1 },
      });

      const result = await service.resume({
        threadId,
        approved: true,
        companyId: baseParams.companyId,
        userId: baseParams.userId,
        userModuleIds: baseParams.userModuleIds,
      });

      expect(result.kind).toBe("pending_approval");
      if (result.kind === "pending_approval") {
        expect(result.toolName).toBe("operator_second_action");
        expect(result.actionError).toBe(refused);
      }
    });

    it("leaves actionError unset when the approved tool succeeded", async () => {
      buildRefusingTool(JSON.stringify({ id: "article-1", created: true }));

      const result = await approveOne("assistant-1:msg-written");

      expect(result.kind).toBe("completed");
      if (result.kind === "completed") expect(result.actionError).toBeUndefined();
    });
  });

  it("resume denied: tool not executed, model wraps up", async () => {
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "x" }),
      tokenUsage: { input: 1, output: 1 },
    });

    const first = await service.run(baseParams);
    expect(first).toMatchObject({ kind: "pending_approval", toolName: "operator_test_action" });

    callStep.mockResolvedValueOnce({ message: new AIMessage("understood"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "The action was not performed.",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const second = await service.resume({
      threadId: baseParams.threadId,
      approved: false,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
    });

    expect(second.kind).toBe("completed");
    expect(testToolExecutions).toHaveLength(0);

    // The denial is surfaced to the model as a ToolMessage.
    const secondStepMessages = callStep.mock.calls[1][0].messages;
    const denialMessage = secondStepMessages.find(
      (m: unknown) => m instanceof ToolMessage && String(m.content).includes("Action denied by the user."),
    );
    expect(denialMessage).toBeDefined();
  });

  it("executes each destructive call exactly once when one AIMessage requests two", async () => {
    // Step 1: the model issues TWO destructive calls in a single message.
    callStep.mockResolvedValueOnce({
      message: new AIMessage({
        content: "",
        tool_calls: [
          { id: "call_a", name: "operator_test_action", args: { note: "first" }, type: "tool_call" },
          { id: "call_b", name: "operator_test_action", args: { note: "second" }, type: "tool_call" },
        ],
      }),
      tokenUsage: { input: 1, output: 1 },
    });

    const first = await service.run(baseParams);

    expect(first).toMatchObject({ kind: "pending_approval", summary: "Test action: first" });
    expect(testToolExecutions).toHaveLength(0);

    // Step 2: approve the first action. On replay the first call executes
    // exactly once; the second is deferred (NOT executed, NOT interrupted)
    // and the model re-issues it on the next agent iteration.
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "second" }, "call_c"),
      tokenUsage: { input: 1, output: 1 },
    });

    const second = await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
      contentId: "content-1",
      contentType: "documents",
      messages: baseParams.messages,
    });

    expect(second).toMatchObject({ kind: "pending_approval", summary: "Test action: second" });
    expect(testToolExecutions).toEqual([{ note: "first" }]);

    // The deferred call got the "not executed" ToolMessage with its own id,
    // and the model received it on the next callStep.
    const secondStepMessages = callStep.mock.calls[1][0].messages;
    const deferred = secondStepMessages.find(
      (m: unknown) => m instanceof ToolMessage && String(m.content).includes("Not executed"),
    ) as ToolMessage | undefined;
    expect(deferred).toBeDefined();
    expect(deferred?.tool_call_id).toBe("call_b");
    expect(String(deferred?.content)).toContain("Re-issue this action");

    // resume() rebuilt the tools with full context (content scope + history).
    const resumeCtx = registryBuild.mock.calls[1][0];
    expect(resumeCtx).toMatchObject({ contentId: "content-1", contentType: "documents" });
    expect(resumeCtx.messages).toEqual(baseParams.messages);

    // Step 3: approve the re-issued second action; the run completes.
    callStep.mockResolvedValueOnce({ message: new AIMessage("all done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const third = await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
    });

    expect(third.kind).toBe("completed");
    if (third.kind === "completed") expect(third.answer).toBe("all done");
    // Across the full run/resume sequence: each destructive call ran exactly once.
    expect(testToolExecutions).toEqual([{ note: "first" }, { note: "second" }]);
  });

  it("tool errors become ToolMessages, not thrown", async () => {
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_failing_read", { query: "q" }),
      tokenUsage: { input: 1, output: 1 },
    });
    callStep.mockResolvedValueOnce({ message: new AIMessage("recovered"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "recovered",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const result = await service.run(baseParams);

    expect(result.kind).toBe("completed");
    expect(readToolExecutions).toBe(1);
    expect(callStep).toHaveBeenCalledTimes(2);

    const secondStepMessages = callStep.mock.calls[1][0].messages;
    const errorMessage = secondStepMessages.find(
      (m: unknown) => m instanceof ToolMessage && String(m.content).includes("Tool error:"),
    );
    expect(errorMessage).toBeDefined();
    expect(String(errorMessage.content)).toContain("boom");
  });

  it("a tool that throws OperatorTurnAbort ends the turn with its cause", async () => {
    const cause = new Error("NO_CREDITS");
    abortCause = cause;
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_aborting_read", { query: "q" }),
      tokenUsage: { input: 1, output: 1 },
    });

    await expect(service.run(baseParams)).rejects.toBe(cause);
    expect(callStep).toHaveBeenCalledTimes(1);
  });

  it("recorder persists across tool passes within one run (describe-before-read contract)", async () => {
    // Pass 1: the recording tool pushes its record into the recorder.
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("recorder_dependency", { note: "first" }, "call_1"),
      tokenUsage: { input: 1, output: 1 },
    });
    // Pass 2 (NEXT iteration): the guard tool must still see that record.
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("guarded_read", {}, "call_2"),
      tokenUsage: { input: 1, output: 1 },
    });
    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "done",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const result = await service.run(baseParams);

    expect(result.kind).toBe("completed");
    // The guard's own observation: the pass-1 record was still in the recorder
    // at pass-2 time. Under drain semantics this would have been ["blocked"].
    expect(guardObservations).toEqual(["satisfied"]);

    const thirdStepMessages = callStep.mock.calls[2][0].messages;
    const guardResult = thirdStepMessages.find(
      (m: unknown) => m instanceof ToolMessage && m.tool_call_id === "call_2",
    ) as ToolMessage;
    expect(String(guardResult.content)).not.toContain("You must call recorder_dependency first.");
    expect(String(guardResult.content)).toContain('"ok":true');
  });

  it("resume primes the recorder from checkpointed toolCalls", async () => {
    // Pass 1: recorded read-only call.
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("recorder_dependency", { note: "first" }, "call_1"),
      tokenUsage: { input: 1, output: 1 },
    });
    // Pass 2: destructive call freezes the run.
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "x" }, "call_2"),
      tokenUsage: { input: 1, output: 1 },
    });

    const first = await service.run(baseParams);
    expect(first).toMatchObject({ kind: "pending_approval", toolName: "operator_test_action" });
    expect(guardObservations).toEqual([]);

    // Post-resume pass: resume() recompiles with a FRESH (empty) recorder; the
    // guard succeeds only if the node primed it from checkpointed state.toolCalls.
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("guarded_read", {}, "call_3"),
      tokenUsage: { input: 1, output: 1 },
    });
    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "done",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const second = await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
    });

    expect(second.kind).toBe("completed");
    expect(testToolExecutions).toEqual([{ note: "x" }]);
    expect(guardObservations).toEqual(["satisfied"]);
  });

  it("priming does not duplicate toolCalls, references or citations across run/resume", async () => {
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("recorder_dependency", { note: "first" }, "call_1"),
      tokenUsage: { input: 1, output: 1 },
    });
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "x" }, "call_2"),
      tokenUsage: { input: 1, output: 1 },
    });

    const first = await service.run(baseParams);
    expect(first).toMatchObject({ kind: "pending_approval" });

    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("guarded_read", {}, "call_3"),
      tokenUsage: { input: 1, output: 1 },
    });
    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "done",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    const second = await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
    });

    expect(second.kind).toBe("completed");
    if (second.kind !== "completed") return;

    // Each record emitted into checkpointed state exactly once, even though the
    // post-resume pass primed the recorder with the pre-interrupt records.
    expect(second.toolCalls.filter((c) => c.tool === "recorder_dependency")).toHaveLength(1);
    expect(second.toolCalls.filter((c) => c.tool === "read_entity")).toHaveLength(1);
    expect(second.toolCalls.filter((c) => c.tool === "guarded_read")).toHaveLength(1);
    expect(second.toolCalls).toHaveLength(3);

    // References/citations derived from new records only — no re-derivation
    // over primed records (state reducers concat, so duplicates would stick).
    expect(second.references).toHaveLength(1);
    expect(second.references[0]).toMatchObject({ type: "documents", id: "doc-1" });
    expect(second.citations).toHaveLength(1);
    expect(second.citations[0]).toMatchObject({ chunkId: "chunk-1", relevance: 90 });
  });

  /**
   * Task 10, fix round 1. `resume()` rebuilds its retrieval tools from the
   * context it is GIVEN — the checkpoint does not carry the tool closures — so
   * the cost attribution has to be supplied again. Without scopeLabel and
   * assistantId a resumed unscoped turn loses the thread fallback for its
   * SUB-AGENT spend (contextualiser / DRIFT) while its own spend bills fine.
   */
  it("resume rebuilds the tool context with the cost attribution, not just the scope ids", async () => {
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "first" }, "call_a"),
      tokenUsage: { input: 1, output: 1 },
    });

    await service.run(baseParams);

    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "done",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
      scopeId: "project-1",
      scopeType: "projects",
      scopeLabel: "Project",
      assistantId: "assistant-1",
    });

    const resumeCtx = registryBuild.mock.calls[1][0];
    expect(resumeCtx).toMatchObject({
      scopeId: "project-1",
      scopeType: "projects",
      scopeLabel: "Project",
      assistantId: "assistant-1",
    });
  });

  it("resume without a scope root still carries the thread, so sub-agent spend bills", async () => {
    callStep.mockResolvedValueOnce({
      message: aiMessageWithToolCall("operator_test_action", { note: "first" }, "call_a"),
      tokenUsage: { input: 1, output: 1 },
    });

    await service.run(baseParams);

    callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
    llmCall.mockResolvedValueOnce({
      answer: "done",
      questions: [],
      tokenUsage: { input: 1, output: 1 },
      modelWeight: ModelWeight.Normal,
    });

    await service.resume({
      threadId: baseParams.threadId,
      approved: true,
      companyId: baseParams.companyId,
      userId: baseParams.userId,
      userModuleIds: baseParams.userModuleIds,
      assistantId: "assistant-1",
    });

    expect(registryBuild.mock.calls[1][0]).toMatchObject({ assistantId: "assistant-1" });
  });

  it("keeps OperatorContextState constructible without the attribution keys", () => {
    // `OperatorContextState` is re-exported from `agents/index.ts`, so a consumer
    // can build one. LangGraph's `StateType` makes EVERY channel required, so this
    // only COMPILES while `scopeLabel` / `assistantId` are re-declared optional —
    // the regression adding them as plain annotations would have caused.
    const preTask: OperatorContextState = {
      messages: [],
      companyId: "company-1",
      userId: "user-1",
      userModuleIds: [],
      contentId: null,
      contentType: null,
      scopeId: undefined,
      scopeType: undefined,
      question: "q",
      toolCalls: [],
      references: [],
      citations: [],
      iterations: 0,
      tokens: { input: 0, output: 0 },
      finalAnswer: null,
    };

    expect(preTask.scopeLabel).toBeUndefined();
    expect(preTask.assistantId).toBeUndefined();
  });

  describe("bound-content data limits and inline entity links", () => {
    const finalise = (answer: string) =>
      llmCall.mockResolvedValueOnce({
        answer,
        questions: [],
        tokenUsage: { input: 5, output: 5 },
        modelWeight: ModelWeight.Normal,
      });

    it("uses params.dataLimits in the tool retrieval context", async () => {
      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 10, output: 5 } });
      finalise("done");

      await service.run({ ...baseParams, dataLimits: { proceedingId: "p1", judgementIds: ["j1"] } as any });

      expect(registryBuild).toHaveBeenCalledWith(
        expect.objectContaining({ dataLimits: { proceedingId: "p1", judgementIds: ["j1"] } }),
        expect.any(Array),
      );
    });

    it("finalise strips a mention link whose id is not in any tool result", async () => {
      modelRegistry.register({ nodeName: "article", labelName: "Article", type: "articles" } as any);
      const readArticle = new DynamicStructuredTool({
        name: "read_article",
        description: "Read-only tool returning one article record.",
        schema: z.object({}),
        func: async () => JSON.stringify({ type: "articles", id: "article-1", name: "Aldo" }),
      });
      registryBuild.mockImplementationOnce(() => [{ tool: readArticle, destructive: false }]);

      callStep
        .mockResolvedValueOnce({
          message: aiMessageWithToolCall("read_article", {}),
          tokenUsage: { input: 1, output: 1 },
        })
        .mockResolvedValueOnce({
          message: new AIMessage(
            "Ask [Aldo](mention://articles/article-1) or [Ghost](mention://articles/article-999).",
          ),
          tokenUsage: { input: 1, output: 1 },
        });
      llmCall.mockResolvedValueOnce({ questions: [], tokenUsage: { input: 1, output: 1 } });

      const result = await service.run({ ...baseParams, inlineEntityLinks: true });

      expect(result.kind).toBe("completed");
      if (result.kind === "completed") {
        expect(result.answer).toBe("Ask [Aldo](mention://articles/article-1) or Ghost.");
      }
      // The questions call gets the sanitised answer.
      expect(llmCall.mock.calls[0][0].inputParams.answer).toBe("Ask [Aldo](mention://articles/article-1) or Ghost.");
    });

    it("the fallback answer is sanitised too", async () => {
      callStep.mockResolvedValueOnce({ message: new AIMessage(""), tokenUsage: { input: 1, output: 1 } });
      finalise("Ask [Ghost](mention://articles/article-999).");

      const result = await service.run({ ...baseParams, inlineEntityLinks: true });

      if (result.kind !== "completed") throw new Error("expected completed");
      expect(result.answer).toBe("Ask Ghost.");
      expect(llmCall.mock.calls[0][0].instructions).toContain("[Name](mention://<type>/<id>)");
    });

    it("gives the agent step the inline-link instruction only when inlineEntityLinks is true", async () => {
      const questions = () => llmCall.mockResolvedValueOnce({ questions: [], tokenUsage: { input: 1, output: 1 } });
      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 10, output: 5 } });
      questions();
      await service.run({ ...baseParams, threadId: "assistant-1:msg-off" });

      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 10, output: 5 } });
      questions();
      await service.run({ ...baseParams, threadId: "assistant-1:msg-on", inlineEntityLinks: true });

      const offPrompts = callStep.mock.calls[0][0].systemPrompts as string[];
      const onPrompts = callStep.mock.calls[1][0].systemPrompts as string[];
      expect(offPrompts).not.toContain(OPERATOR_INLINE_LINKS_INSTRUCTION);
      expect(offPrompts.join("\n")).not.toContain("mention://");
      expect(onPrompts[onPrompts.length - 1]).toBe(OPERATOR_INLINE_LINKS_INSTRUCTION);
      expect(OPERATOR_INLINE_LINKS_INSTRUCTION).toContain("[Name](mention://<type>/<id>)");
      expect(OPERATOR_INLINE_LINKS_INSTRUCTION).toContain("Link only records from tool results.");
      // The questions call never carries it.
      expect(llmCall.mock.calls[1][0].instructions).not.toContain("mention://");
    });
  });
  describe("run lifecycle: thread id, settling pending links", () => {
    const questions = () => llmCall.mockResolvedValueOnce({ questions: [], tokenUsage: { input: 1, output: 1 } });

    it("builds the tool context with the run's thread id", async () => {
      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
      questions();

      await service.run({ ...baseParams, threadId: "a:m" });

      expect(registryBuild).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a:m" }), expect.any(Array));
    });

    it("finalise settles the run's pending links with the run's tool calls and its run hash", async () => {
      callStep
        .mockResolvedValueOnce({
          message: aiMessageWithToolCall("recorder_dependency", { note: "x" }),
          tokenUsage: { input: 1, output: 1 },
        })
        .mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
      questions();

      const result = await service.run({ ...baseParams, threadId: "a:m" });

      expect(result.kind).toBe("completed");
      expect(settleRun).toHaveBeenCalledTimes(1);
      const args = settleRun.mock.calls[0][0];
      expect(args.runHash).toBe(runHashOf("a:m"));
      expect(args.records.map((r: ToolCallRecord) => r.tool)).toEqual(["recorder_dependency", "read_entity"]);
      expect(args.ctx).toMatchObject({ threadId: "a:m", companyId: baseParams.companyId, userId: baseParams.userId });
    });

    it("still returns the answer when settling fails", async () => {
      settleRun.mockRejectedValueOnce(new Error("settle down"));
      callStep.mockResolvedValueOnce({ message: new AIMessage("done"), tokenUsage: { input: 1, output: 1 } });
      questions();

      const result = await service.run({ ...baseParams, threadId: "a:m" });

      if (result.kind !== "completed") throw new Error("expected completed");
      expect(result.answer).toBe("done");
    });

    it("settles pending links once and rethrows when the run fails", async () => {
      const settle = vi.spyOn(service, "settlePendingLinks");
      const failure = new Error("llm down");
      callStep.mockRejectedValueOnce(failure);

      await expect(service.run({ ...baseParams, threadId: "a:fail" })).rejects.toBe(failure);

      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "a:fail",
          companyId: baseParams.companyId,
          userId: baseParams.userId,
          userModuleIds: baseParams.userModuleIds,
        }),
      );
    });

    it("settles pending links once and rethrows when a resume fails", async () => {
      callStep.mockResolvedValueOnce({
        message: aiMessageWithToolCall("operator_test_action", { note: "n" }),
        tokenUsage: { input: 1, output: 1 },
      });
      const paused = await service.run({ ...baseParams, threadId: "a:resume" });
      expect(paused.kind).toBe("pending_approval");

      const settle = vi.spyOn(service, "settlePendingLinks");
      const failure = new Error("llm down on resume");
      callStep.mockRejectedValueOnce(failure);

      await expect(
        service.resume({
          threadId: "a:resume",
          approved: true,
          companyId: baseParams.companyId,
          userId: baseParams.userId,
          userModuleIds: baseParams.userModuleIds,
        }),
      ).rejects.toBe(failure);

      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a:resume" }));
    });

    it("settlePendingLinks reads the thread's checkpointed tool calls and settles them", async () => {
      const records = [{ tool: "create_entity", input: { ref: "k" }, durationMs: 1 }];
      readToolCalls.mockResolvedValueOnce(records);

      await service.settlePendingLinks({
        threadId: "a:m",
        companyId: "c",
        userId: "u",
        userModuleIds: ["mod-1"],
        scopeId: "proj-1",
        scopeType: "projects",
      });

      expect(readToolCalls).toHaveBeenCalledWith("a:m");
      expect(settleRun).toHaveBeenCalledWith({
        records,
        runHash: runHashOf("a:m"),
        ctx: expect.objectContaining({
          companyId: "c",
          userId: "u",
          userModuleIds: ["mod-1"],
          scopeId: "proj-1",
          scopeType: "projects",
        }),
      });
    });

    it("with inline links on, a link to a record not created yet becomes plain text", async () => {
      modelRegistry.register({ nodeName: "item", labelName: "Item", type: "items" } as any);
      const readItem = new DynamicStructuredTool({
        name: "read_item",
        description: "Read-only tool whose result mentions a pending id.",
        schema: z.object({}),
        func: async () => JSON.stringify({ type: "items", id: "new:k", note: "new:k" }),
      });
      registryBuild.mockImplementationOnce(() => [{ tool: readItem, destructive: false }]);
      callStep
        .mockResolvedValueOnce({ message: aiMessageWithToolCall("read_item", {}), tokenUsage: { input: 1, output: 1 } })
        .mockResolvedValueOnce({
          message: new AIMessage("Made [X](mention://items/new:k)."),
          tokenUsage: { input: 1, output: 1 },
        });
      questions();

      const result = await service.run({ ...baseParams, threadId: "a:on", inlineEntityLinks: true });

      if (result.kind !== "completed") throw new Error("expected completed");
      expect(result.answer).toBe("Made X.");
    });

    it("with inline links off, every mention link becomes plain text", async () => {
      modelRegistry.register({ nodeName: "item", labelName: "Item", type: "items" } as any);
      callStep.mockResolvedValueOnce({
        message: new AIMessage("See [X](mention://items/i1)."),
        tokenUsage: { input: 1, output: 1 },
      });
      questions();

      const result = await service.run({ ...baseParams, threadId: "a:off" });

      if (result.kind !== "completed") throw new Error("expected completed");
      expect(result.answer).toBe("See X.");
    });
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantActionController } from "../controllers/assistant-action.controller";
import { assistantActionMeta } from "../entities/assistant-action.meta";
import { AssistantMessageDescriptor } from "../../assistant-message/entities/assistant-message";

describe("AssistantActionController", () => {
  const makeAction = (overrides: Partial<any> = {}) => ({
    id: "act-1",
    type: assistantActionMeta.type,
    status: "approved",
    toolName: "operator_test_action",
    toolArgs: "{}",
    summary: "Do the thing",
    threadId: "asst-1:msg-1",
    userModuleIds: "[]",
    expiresAt: new Date().toISOString(),
    company: { id: "c-1" },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });

  const makeMessage = (overrides: Partial<any> = {}) => ({
    id: "m-9",
    type: "assistant-messages",
    role: "assistant",
    content: "done",
    position: 4,
    company: { id: "c-1" },
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });

  // AssistantService is mocked: resolveAction is contract C9 (implemented by Task 6).
  const assistants: any = {
    resolveAction: vi.fn(async () => ({
      assistantMessage: makeMessage(),
      action: makeAction(),
    })),
    filterForReader: vi.fn(async () => undefined),
  };
  const assistantActions: any = {};
  const jsonApi: any = {
    buildSingle: vi.fn(async (model: any, data: any) => ({
      data: { type: model.type, id: data.id, attributes: { ...data } },
    })),
  };
  // Injected so the @Audit / @CacheInvalidate decorators (which read
  // this.auditService / this.cacheService) are active at runtime.
  const auditService: any = { logRead: vi.fn() };
  const cacheService: any = {
    invalidateByElement: vi.fn(async () => undefined),
    invalidateByType: vi.fn(async () => undefined),
  };

  const ctl = new AssistantActionController(assistantActions, assistants, jsonApi, auditService, cacheService);

  // The decorators locate the entity id via the request's route params.
  const makeRequest = (actionId = "act-1") => ({ params: { actionId } }) as any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /assistant-actions/:actionId", () => {
    it("delegates to crud.findById which calls AssistantActionService.findById", async () => {
      const send = vi.fn();
      const reply = { send } as any;
      assistantActions.findById = vi.fn(async () => ({ data: {} }));

      await ctl.findById(makeRequest(), reply, "act-1");

      expect(assistantActions.findById).toHaveBeenCalledWith({ id: "act-1" });
      expect(send).toHaveBeenCalled();
    });

    it("audits the read via @Audit with the entity label and the actionId route param", async () => {
      const reply = { send: vi.fn() } as any;
      assistantActions.findById = vi.fn(async () => ({ data: {} }));

      await ctl.findById(makeRequest("act-1"), reply, "act-1");

      expect(auditService.logRead).toHaveBeenCalledWith({
        entityType: assistantActionMeta.labelName,
        entityId: "act-1",
      });
    });
  });

  describe("POST /assistant-actions/:actionId/approve", () => {
    it("calls AssistantService.resolveAction with approved: true", async () => {
      const send = vi.fn();
      await ctl.approve(makeRequest(), { send } as any, "act-1");
      expect(assistants.resolveAction).toHaveBeenCalledWith({ actionId: "act-1", approved: true });
    });

    it("invalidates the cached assistant-action via @CacheInvalidate after approving", async () => {
      const send = vi.fn();
      await ctl.approve(makeRequest("act-1"), { send } as any, "act-1");
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(assistantActionMeta.endpoint, "act-1");
    });

    it("returns the final assistant message as the primary resource with the action included", async () => {
      const send = vi.fn();
      await ctl.approve(makeRequest(), { send } as any, "act-1");

      expect(jsonApi.buildSingle).toHaveBeenCalledWith(
        AssistantMessageDescriptor.model,
        expect.objectContaining({ id: "m-9" }),
      );

      const document = send.mock.calls[0][0];
      expect(document.data).toMatchObject({ type: "assistant-messages", id: "m-9" });
      expect(document.included).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: assistantActionMeta.type, id: "act-1" })]),
      );
    });

    it("filters the answer and the action for the reader before sending them", async () => {
      jsonApi.buildSingle.mockImplementationOnce(async (model: any, data: any) => ({
        data: { type: model.type, id: data.id, attributes: {} },
        included: [{ type: "tasks", id: "lost", attributes: { name: "Secret" } }],
      }));
      assistants.filterForReader.mockImplementationOnce(async (document: any) => {
        document.included = [];
      });

      const send = vi.fn();
      await ctl.approve(makeRequest(), { send } as any, "act-1");

      expect(assistants.filterForReader).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(send.mock.calls[0][0])).not.toContain("Secret");
    });

    it("dedupes included by (type,id) and never echoes the primary message into included", async () => {
      jsonApi.buildSingle.mockImplementationOnce(async (model: any, data: any) => ({
        data: { type: model.type, id: data.id, attributes: { ...data } },
        included: [
          { type: assistantActionMeta.type, id: "act-1", attributes: { status: "approved" } },
          { type: "assistant-messages", id: "m-9", attributes: { content: "echoed primary" } },
        ],
      }));

      const send = vi.fn();
      await ctl.approve(makeRequest(), { send } as any, "act-1");

      const document = send.mock.calls[0][0];
      const keys = (document.included as any[]).map((r) => `${r.type}-${r.id}`);
      expect(keys).toHaveLength(new Set(keys).size);
      expect(keys).toContain(`${assistantActionMeta.type}-act-1`);
      expect(keys).not.toContain("assistant-messages-m-9");
    });

    it("no body approves exactly as today (no edits handed to the service)", async () => {
      const send = vi.fn();
      await ctl.approve(makeRequest(), { send } as any, "act-1", undefined);
      expect(assistants.resolveAction.mock.calls[0][0]).toEqual({ actionId: "act-1", approved: true });
    });

    it("a body without edits, or with {} edits, approves exactly as today", async () => {
      for (const attributes of [undefined, {}, { edits: {} }]) {
        assistants.resolveAction.mockClear();
        const send = vi.fn();
        const body: any = {
          data: { type: assistantActionMeta.endpoint, id: "act-1", ...(attributes ? { attributes } : {}) },
        };
        await ctl.approve(makeRequest(), { send } as any, "act-1", body);
        expect(assistants.resolveAction.mock.calls[0][0]).toEqual({ actionId: "act-1", approved: true });
      }
    });

    it("hands the edits of the body to the service", async () => {
      const send = vi.fn();
      const body: any = {
        data: { type: assistantActionMeta.endpoint, id: "act-1", attributes: { edits: { name: "Zed" } } },
      };
      await ctl.approve(makeRequest(), { send } as any, "act-1", body);
      expect(assistants.resolveAction).toHaveBeenCalledWith({
        actionId: "act-1",
        approved: true,
        edits: { name: "Zed" },
      });
    });

    it("refuses a body whose id does not match the route (412) and never resolves", async () => {
      const send = vi.fn();
      const body: any = {
        data: { type: assistantActionMeta.endpoint, id: "act-2", attributes: { edits: { name: "Zed" } } },
      };
      await expect(ctl.approve(makeRequest(), { send } as any, "act-1", body)).rejects.toMatchObject({ status: 412 });
      expect(assistants.resolveAction).not.toHaveBeenCalled();
    });

    it("propagates errors from resolveAction (e.g. 409 on a lost race)", async () => {
      assistants.resolveAction.mockRejectedValueOnce(new Error("Conflict"));
      const send = vi.fn();
      await expect(ctl.approve(makeRequest(), { send } as any, "act-1")).rejects.toThrow("Conflict");
      expect(send).not.toHaveBeenCalled();
      // a failed resolve must not evict the (still pending) cached action
      expect(cacheService.invalidateByElement).not.toHaveBeenCalled();
    });
  });

  describe("POST /assistant-actions/:actionId/deny", () => {
    it("calls AssistantService.resolveAction with approved: false", async () => {
      const send = vi.fn();
      await ctl.deny(makeRequest(), { send } as any, "act-1");
      expect(assistants.resolveAction).toHaveBeenCalledWith({ actionId: "act-1", approved: false });
    });

    it("invalidates the cached assistant-action via @CacheInvalidate after denying", async () => {
      const send = vi.fn();
      await ctl.deny(makeRequest("act-1"), { send } as any, "act-1");
      expect(cacheService.invalidateByElement).toHaveBeenCalledWith(assistantActionMeta.endpoint, "act-1");
    });

    it("returns the wrap-up assistant message with the denied action included", async () => {
      assistants.resolveAction.mockResolvedValueOnce({
        assistantMessage: makeMessage({ id: "m-10", content: "ok, not doing it" }),
        action: makeAction({ status: "denied" }),
      });

      const send = vi.fn();
      await ctl.deny(makeRequest(), { send } as any, "act-1");

      const document = send.mock.calls[0][0];
      expect(document.data).toMatchObject({ type: "assistant-messages", id: "m-10" });
      expect(document.included).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: assistantActionMeta.type,
            id: "act-1",
            attributes: expect.objectContaining({ status: "denied" }),
          }),
        ]),
      );
    });
  });

  describe("AI gate (CREDIT_VALIDATOR seam)", () => {
    // approve/deny RESUME a frozen operator run — i.e. they run the LLM. Same
    // seam and same 404 as AssistantController.
    const makeGatedController = (validator: any) =>
      new AssistantActionController(assistantActions, assistants, jsonApi, auditService, cacheService, validator);

    const makeAuthedRequest = (actionId = "act-1") =>
      ({ params: { actionId }, user: { userId: "u-1", companyId: "c-1" } }) as any;

    it("approve throws 404 and never resumes the run when the plan carries no AI", async () => {
      const validator = { validateCredits: vi.fn(), isAiEnabled: vi.fn(async () => false) };
      const gated = makeGatedController(validator);
      const send = vi.fn();

      await expect(gated.approve(makeAuthedRequest(), { send } as any, "act-1")).rejects.toMatchObject({
        status: 404,
      });
      expect(assistants.resolveAction).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      // 404, never 402.
      expect(validator.validateCredits).not.toHaveBeenCalled();
    });

    it("deny throws 404 and never resumes the run when the plan carries no AI", async () => {
      const validator = { validateCredits: vi.fn(), isAiEnabled: vi.fn(async () => false) };
      const gated = makeGatedController(validator);
      const send = vi.fn();

      await expect(gated.deny(makeAuthedRequest(), { send } as any, "act-1")).rejects.toMatchObject({
        status: 404,
      });
      expect(assistants.resolveAction).not.toHaveBeenCalled();
      expect(validator.validateCredits).not.toHaveBeenCalled();
    });

    it("resolves the action and validates credits when the plan has AI", async () => {
      const validator = { validateCredits: vi.fn(), isAiEnabled: vi.fn(async () => true) };
      const gated = makeGatedController(validator);
      const send = vi.fn();

      await gated.approve(makeAuthedRequest(), { send } as any, "act-1");

      expect(validator.isAiEnabled).toHaveBeenCalledWith({ companyId: "c-1" });
      expect(validator.validateCredits).toHaveBeenCalledWith({ companyId: "c-1" });
      expect(assistants.resolveAction).toHaveBeenCalledWith({ actionId: "act-1", approved: true });
    });

    it("defers when the request carries no companyId (auth problem, not a capability problem)", async () => {
      const validator = { validateCredits: vi.fn(), isAiEnabled: vi.fn(async () => false) };
      const gated = makeGatedController(validator);
      const send = vi.fn();

      await gated.approve(makeRequest(), { send } as any, "act-1");

      expect(validator.isAiEnabled).not.toHaveBeenCalled();
      expect(assistants.resolveAction).toHaveBeenCalled();
    });
  });
});

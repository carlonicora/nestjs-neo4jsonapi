import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClsService } from "nestjs-cls";
import { AssistantMessageRepository } from "../assistant-message.repository";
import { modelRegistry } from "../../../../common/registries/registry";
import type { EntityReference } from "../../../../agents/responder/interfaces/entity.reference.interface";

describe("AssistantMessageRepository.getNextPosition", () => {
  let repo: AssistantMessageRepository;
  let neo4j: any;

  beforeEach(() => {
    neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      readOne: vi.fn(),
      read: vi.fn(),
      writeOne: vi.fn(),
    };
    const cls = { get: vi.fn(() => "u-1") } as unknown as ClsService;
    const security = { userHasAccess: vi.fn(() => "WITH assistantMessage") } as any;
    repo = new AssistantMessageRepository(neo4j, security, cls);
    vi.spyOn(repo as any, "buildDefaultMatch").mockReturnValue("MATCH (assistantMessage:AssistantMessage)");
  });

  it("returns 0 for an empty thread", async () => {
    neo4j.read.mockResolvedValue({
      records: [{ get: (k: string) => (k === "next" ? 0 : undefined) }],
    });
    const next = await repo.getNextPosition({ assistantId: "a-1" });
    expect(next).toBe(0);
  });

  it("returns the value returned by the query for a populated thread", async () => {
    neo4j.read.mockResolvedValue({
      records: [{ get: (k: string) => (k === "next" ? 7 : undefined) }],
    });
    const next = await repo.getNextPosition({ assistantId: "a-1" });
    expect(next).toBe(7);
  });

  it("unwraps Neo4j Integer-like values via toNumber()", async () => {
    const int = { toNumber: () => 42 };
    neo4j.read.mockResolvedValue({
      records: [{ get: (k: string) => (k === "next" ? int : undefined) }],
    });
    const next = await repo.getNextPosition({ assistantId: "a-1" });
    expect(next).toBe(42);
  });

  it("defaults to 0 when no records are returned", async () => {
    neo4j.read.mockResolvedValue({ records: [] });
    const next = await repo.getNextPosition({ assistantId: "a-1" });
    expect(next).toBe(0);
  });
});

describe("AssistantMessageRepository.linkReferences", () => {
  let repo: AssistantMessageRepository;
  let neo4j: any;
  let writes: Array<{ query: string; queryParams: Record<string, unknown> }>;

  beforeEach(() => {
    writes = [];
    neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      readOne: vi.fn(),
      read: vi.fn(),
      writeOne: vi.fn(async (q: any) => {
        writes.push(q);
        return null;
      }),
    };
    const cls = { get: vi.fn(() => "u-1") } as unknown as ClsService;
    const security = { userHasAccess: vi.fn(() => "WITH assistantMessage") } as any;
    repo = new AssistantMessageRepository(neo4j, security, cls);
    vi.spyOn(repo as any, "buildDefaultMatch").mockReturnValue("MATCH (assistantMessage:AssistantMessage)");

    // Seed the modelRegistry with a known type so resolveLabel works.
    modelRegistry.register({
      nodeName: "account",
      labelName: "Account",
      type: "accounts",
      entity: {} as any,
      mapper: (() => ({})) as any,
    } as any);
  });

  it("issues one MERGE per known reference with reason set on the edge", async () => {
    await repo.linkReferences({
      messageId: "m-1",
      references: [{ type: "accounts", id: "acc-1", reason: "primary match", relevance: 80 }],
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].query).toContain(":Account {id: $refId}");
    expect(writes[0].query).toContain("MERGE (assistantMessage)-[r:REFERENCES]->(e)");
    expect(writes[0].query).toContain("SET r.reason = $reason");
    expect(writes[0].queryParams).toMatchObject({
      searchValue: "m-1",
      refId: "acc-1",
      reason: "primary match",
    });
  });

  it("skips references whose type is not in modelRegistry", async () => {
    await repo.linkReferences({
      messageId: "m-1",
      references: [{ type: "unknowns", id: "u-1", reason: "n/a", relevance: 50 }],
    });
    expect(writes).toHaveLength(0);
  });

  it("issues the same query shape on repeat calls (MERGE is idempotent in Neo4j)", async () => {
    const refs: EntityReference[] = [{ type: "accounts", id: "acc-1", reason: "first", relevance: 70 }];
    await repo.linkReferences({ messageId: "m-1", references: refs });
    await repo.linkReferences({ messageId: "m-1", references: refs });
    expect(writes).toHaveLength(2);
    expect(writes[0].query).toEqual(writes[1].query);
  });

  it("no-ops on an empty references array", async () => {
    await repo.linkReferences({ messageId: "m-1", references: [] });
    expect(writes).toHaveLength(0);
  });

  it("writes r.relevance on the edge alongside r.reason", async () => {
    await repo.linkReferences({
      messageId: "m-1",
      references: [{ type: "accounts", id: "acc-1", reason: "strong match", relevance: 91 }],
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].query).toContain("r.relevance = $relevance");
    expect(writes[0].query).toContain("r.reason = $reason");
    expect(writes[0].query).toContain("r.createdAt = coalesce(r.createdAt, datetime())");
    expect(writes[0].queryParams).toMatchObject({
      searchValue: "m-1",
      refId: "acc-1",
      reason: "strong match",
      relevance: 91,
    });
  });

  it("passes relevance: null when the reference has no relevance", async () => {
    await repo.linkReferences({
      messageId: "m-1",
      // `relevance` is optional on EntityReference; the repository stores it as null.
      references: [{ type: "accounts", id: "acc-1", reason: "no score" }],
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].queryParams).toMatchObject({
      searchValue: "m-1",
      refId: "acc-1",
      reason: "no score",
      relevance: null,
    });
  });
});

describe("AssistantMessageRepository.linkCitations", () => {
  let repo: AssistantMessageRepository;
  let neo4j: any;
  let writes: Array<{ query: string; queryParams: Record<string, unknown> }>;

  beforeEach(() => {
    writes = [];
    neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      readOne: vi.fn(),
      read: vi.fn(),
      writeOne: vi.fn(async (q: any) => {
        writes.push(q);
        return null;
      }),
    };
    const cls = { get: vi.fn(() => "u-1") } as unknown as ClsService;
    const security = { userHasAccess: vi.fn(() => "WITH assistantMessage") } as any;
    repo = new AssistantMessageRepository(neo4j, security, cls);
    vi.spyOn(repo as any, "buildDefaultMatch").mockReturnValue("MATCH (assistantMessage:AssistantMessage)");
  });

  it("issues one MERGE per citation with relevance and reason on the edge", async () => {
    await repo.linkCitations({
      messageId: "m-1",
      citations: [{ chunkId: "ch-1", relevance: 88, reason: "best paragraph" }],
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].query).toContain("MATCH (ch:Chunk {id: $chunkId})");
    expect(writes[0].query).toContain("MERGE (assistantMessage)-[c:CITES]->(ch)");
    expect(writes[0].query).toContain("c.relevance = $relevance");
    expect(writes[0].query).toContain("c.reason");
    expect(writes[0].query).toContain("c.createdAt = coalesce(c.createdAt, datetime())");
    expect(writes[0].queryParams).toEqual({
      searchValue: "m-1",
      chunkId: "ch-1",
      relevance: 88,
      reason: "best paragraph",
    });
  });

  it("passes reason: null when the citation has no reason", async () => {
    await repo.linkCitations({
      messageId: "m-1",
      citations: [{ chunkId: "ch-1", relevance: 70 }],
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].queryParams).toEqual({
      searchValue: "m-1",
      chunkId: "ch-1",
      relevance: 70,
      reason: null,
    });
  });

  it("no-ops on an empty citations array", async () => {
    await repo.linkCitations({ messageId: "m-1", citations: [] });
    expect(writes).toHaveLength(0);
  });

  it("issues one writeOne per citation when multiple are passed", async () => {
    await repo.linkCitations({
      messageId: "m-1",
      citations: [
        { chunkId: "ch-1", relevance: 88, reason: "first" },
        { chunkId: "ch-2", relevance: 42 },
      ],
    });
    expect(writes).toHaveLength(2);
    expect(writes[0].queryParams).toMatchObject({ chunkId: "ch-1", relevance: 88, reason: "first" });
    expect(writes[1].queryParams).toMatchObject({ chunkId: "ch-2", relevance: 42, reason: null });
  });
});

describe("AssistantMessageRepository scoped message writes", () => {
  const DEFAULT_MATCH = "MATCH (assistantMessage:AssistantMessage {id: $searchValue}) /*default*/";
  const OWNER_RULE = "WITH assistantMessage /*owner*/";
  let repo: AssistantMessageRepository;
  let neo4j: any;
  let security: any;
  let defaultMatch: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    neo4j = {
      initQuery: vi.fn(() => ({ query: "SEED", queryParams: { companyId: "c-1", currentUserId: "u-1" } })),
      read: vi.fn(),
      writeOne: vi.fn(async () => null),
      writeScalars: vi.fn(async () => ["m-1"]),
    };
    security = { userHasAccess: vi.fn(() => OWNER_RULE) };
    const cls = { get: vi.fn(() => "u-1") } as unknown as ClsService;
    repo = new AssistantMessageRepository(neo4j, security, cls);
    defaultMatch = vi.spyOn(repo as any, "buildDefaultMatch").mockReturnValue(DEFAULT_MATCH);
    modelRegistry.register({
      nodeName: "account",
      labelName: "Account",
      type: "accounts",
      entity: {} as any,
      mapper: (() => ({})) as any,
    } as any);
  });

  it("setFigureResults starts from buildDefaultMatch and writes through writeScalars", async () => {
    await repo.setFigureResults({ messageId: "m-1", figureResults: "[{}]" });

    expect(neo4j.initQuery).toHaveBeenCalledWith({
      serialiser: expect.objectContaining({ type: "assistant-messages" }),
    });
    expect(defaultMatch).toHaveBeenCalledWith({ searchField: "id" });
    expect(neo4j.writeScalars).toHaveBeenCalledTimes(1);
    const call = neo4j.writeScalars.mock.calls[0][0];
    expect(call.query.startsWith("SEED")).toBe(true);
    expect(call.query.indexOf(DEFAULT_MATCH)).toBeLessThan(
      call.query.indexOf("SET assistantMessage.figureResults = $value"),
    );
    expect(call.query).toContain(OWNER_RULE);
    expect(call.query).toContain("RETURN assistantMessage.id AS id");
    expect(call.query).not.toContain("MATCH (m:AssistantMessage");
    expect(call.queryParams).toEqual({ companyId: "c-1", currentUserId: "u-1", searchValue: "m-1", value: "[{}]" });
    expect(call.map({ id: "m-1" })).toBe("m-1");
    expect(neo4j.writeOne).not.toHaveBeenCalled();
  });

  it("setFigureResults and setTrace throw when writeScalars returns no row", async () => {
    neo4j.writeScalars.mockResolvedValue([]);
    await expect(repo.setFigureResults({ messageId: "m-9", figureResults: "[]" })).rejects.toThrow(
      "AssistantMessage m-9 was not written: not found for the current user",
    );
    await expect(repo.setTrace({ messageId: "m-9", trace: "{}" })).rejects.toThrow(
      "AssistantMessage m-9 was not written: not found for the current user",
    );
  });

  it("setTrace, linkReferences and linkCitations start from buildDefaultMatch", async () => {
    await repo.setTrace({ messageId: "m-1", trace: "step1\nstep2" });
    const traceCall = neo4j.writeScalars.mock.calls[0][0];
    expect(traceCall.query).toContain(DEFAULT_MATCH);
    expect(traceCall.query).toContain("SET assistantMessage.trace = $value");
    expect(traceCall.queryParams).toMatchObject({ searchValue: "m-1", value: "step1\nstep2" });

    await repo.linkReferences({
      messageId: "m-1",
      references: [{ type: "accounts", id: "acc-1", reason: "hit", relevance: 80 }],
    });
    await repo.linkCitations({ messageId: "m-1", citations: [{ chunkId: "ch-1", relevance: 70 }] });

    expect(neo4j.writeOne).toHaveBeenCalledTimes(2);
    for (const [{ query, queryParams }] of neo4j.writeOne.mock.calls) {
      expect(query.indexOf(DEFAULT_MATCH)).toBeGreaterThan(-1);
      expect(query).toContain(OWNER_RULE);
      expect(query).not.toContain("MATCH (m:AssistantMessage");
      expect(queryParams).toMatchObject({ companyId: "c-1", searchValue: "m-1" });
    }
    expect(neo4j.writeOne.mock.calls[0][0].query.indexOf(DEFAULT_MATCH)).toBeLessThan(
      neo4j.writeOne.mock.calls[0][0].query.indexOf("MERGE (assistantMessage)-[r:REFERENCES]->(e)"),
    );
    expect(neo4j.writeOne.mock.calls[1][0].query).toContain("MERGE (assistantMessage)-[c:CITES]->(ch)");
    expect(defaultMatch).toHaveBeenCalledTimes(3);
    for (const call of defaultMatch.mock.calls) expect(call[0]).toEqual({ searchField: "id" });
  });
});

describe("AssistantMessageRepository.findReferencedTypeIdPairs", () => {
  let repo: AssistantMessageRepository;
  let neo4j: any;

  beforeEach(() => {
    neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      readOne: vi.fn(),
      read: vi.fn(),
      writeOne: vi.fn(),
    };
    const cls = { get: vi.fn(() => "u-1") } as unknown as ClsService;
    repo = new AssistantMessageRepository(neo4j, {} as any, cls);

    // Seed modelRegistry so getByLabelName resolves. register() is idempotent by nodeName,
    // so running across tests is safe.
    modelRegistry.register({
      nodeName: "account",
      labelName: "Account",
      type: "accounts",
      entity: {} as any,
      mapper: (() => ({})) as any,
    } as any);
    modelRegistry.register({
      nodeName: "order",
      labelName: "Order",
      type: "orders",
      entity: {} as any,
      mapper: (() => ({})) as any,
    } as any);
  });

  it("returns {messageId, type, id} per REFERENCES edge (resolving label → JSON:API type)", async () => {
    neo4j.read.mockResolvedValue({
      records: [
        {
          get: (k: string) =>
            k === "messageId" ? "msg-1" : k === "label" ? "Account" : k === "id" ? "acc-1" : undefined,
        },
        {
          get: (k: string) =>
            k === "messageId" ? "msg-1" : k === "label" ? "Order" : k === "id" ? "ord-1" : undefined,
        },
      ],
    });
    const result = await repo.findReferencedTypeIdPairs({ messageIds: ["msg-1"] });
    expect(result).toEqual(
      expect.arrayContaining([
        { messageId: "msg-1", type: "accounts", id: "acc-1" },
        { messageId: "msg-1", type: "orders", id: "ord-1" },
      ]),
    );
    expect(neo4j.read).toHaveBeenCalledWith(
      expect.stringContaining("MATCH (m:AssistantMessage)-[:REFERENCES]->(e)"),
      expect.objectContaining({ messageIds: ["msg-1"] }),
    );
  });

  it("returns [] when no messageIds are given (no query issued)", async () => {
    const result = await repo.findReferencedTypeIdPairs({ messageIds: [] });
    expect(result).toEqual([]);
    expect(neo4j.read).not.toHaveBeenCalled();
  });

  it("silently skips records whose label isn't in the registry", async () => {
    neo4j.read.mockResolvedValue({
      records: [
        {
          get: (k: string) =>
            k === "messageId" ? "msg-1" : k === "label" ? "Account" : k === "id" ? "acc-1" : undefined,
        },
        {
          get: (k: string) =>
            k === "messageId" ? "msg-1" : k === "label" ? "Unknown" : k === "id" ? "u-1" : undefined,
        },
      ],
    });
    const result = await repo.findReferencedTypeIdPairs({ messageIds: ["msg-1"] });
    expect(result).toEqual([{ messageId: "msg-1", type: "accounts", id: "acc-1" }]);
  });
});

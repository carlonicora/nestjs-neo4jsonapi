import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClsService } from "nestjs-cls";
import { AssistantActionRepository } from "../repositories/assistant-action.repository";
import { AssistantActionDescriptor } from "../entities/assistant-action";
import { assistantActionMeta } from "../entities/assistant-action.meta";

describe("AssistantActionRepository.resolveStatus", () => {
  let repo: AssistantActionRepository;
  let neo4j: any;
  let securityService: any;
  let issued: Array<{ query: string; queryParams: Record<string, unknown> }>;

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

  // Simulates the prefix Neo4jService.initQuery() emits on every
  // authenticated request (CLS holds companyId/userId). resolveStatus MUST
  // append to it (`+=`), never overwrite it, or the `company`/`currentUser`
  // bindings consumed by buildDefaultMatch() are lost at runtime.
  const initQueryPrefix = "MATCH (company:Company {id: $companyId})\n";

  beforeEach(() => {
    issued = [];
    neo4j = {
      initQuery: vi.fn(() => ({ query: initQueryPrefix, queryParams: {} })),
      writeOne: vi.fn(async (q: any) => {
        issued.push({ query: q.query, queryParams: q.queryParams });
        return null;
      }),
      readOne: vi.fn(),
      read: vi.fn(),
    };
    const cls = { get: vi.fn(() => undefined) } as unknown as ClsService;
    // Mirrors SecurityService.userHasAccess(): it simply invokes the
    // repository's buildUserHasAccess() validator and returns its Cypher.
    securityService = {
      recordAccess: ({ label }: { label: string }) => `/*rbac:${label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: vi.fn((params: { validator: () => string }) => params.validator()),
    };
    repo = new AssistantActionRepository(neo4j, securityService, cls);
  });

  it("returns true when the guarded update matched and the entity is returned", async () => {
    neo4j.writeOne.mockImplementationOnce(async (q: any) => {
      issued.push({ query: q.query, queryParams: q.queryParams });
      return makeAction();
    });

    const won = await repo.resolveStatus({ id: "act-1", from: "pending", to: "approved" });

    expect(won).toBe(true);
    expect(neo4j.initQuery).toHaveBeenCalledWith(
      expect.objectContaining({ serialiser: AssistantActionDescriptor.model }),
    );
    expect(issued).toHaveLength(1);
    // The initQuery() prefix (company/currentUser MATCHes) must be preserved,
    // i.e. the custom Cypher is appended (+=), never assigned over it.
    expect(issued[0].query.startsWith(initQueryPrefix)).toBe(true);
    expect(issued[0].queryParams).toMatchObject({
      searchValue: "act-1",
      from: "pending",
      to: "approved",
    });
  });

  it("returns false when the status guard does not match (no entity returned)", async () => {
    const won = await repo.resolveStatus({ id: "act-1", from: "pending", to: "denied" });
    expect(won).toBe(false);
  });

  it("guards the transition in Cypher: status = $from AND expiresAt in the future", async () => {
    await repo.resolveStatus({ id: "act-1", from: "pending", to: "approved" });

    expect(issued).toHaveLength(1);
    const { query } = issued[0];
    const { nodeName, labelName } = assistantActionMeta;
    // initQuery() prefix preserved (query appended with +=, not overwritten)
    expect(query.startsWith(initQueryPrefix)).toBe(true);
    // company-scoped default match on id
    expect(query).toContain(`MATCH (${nodeName}:${labelName} {id: $searchValue})`);
    // owner-RBAC clause injected via securityService.userHasAccess(), exactly
    // like the framework's standard read/write paths
    expect(securityService.userHasAccess).toHaveBeenCalled();
    expect(query).toContain(
      `MATCH (${nodeName})<-[:HAS_ACTION]-(:Assistant)-[:CREATED_BY]->(:User {id: $currentUserId})`,
    );
    // CAS lock acquisition: the no-op SET (acquires the node's write lock)
    // MUST appear BEFORE the status guard, otherwise the guard is
    // check-then-set and two concurrent approves can both pass it
    const lockSet = `SET ${nodeName}.updatedAt = ${nodeName}.updatedAt`;
    const guard = `WHERE ${nodeName}.status = $from AND ${nodeName}.expiresAt > datetime()`;
    expect(query).toContain(lockSet);
    expect(query).toContain(guard);
    expect(query.indexOf(lockSet)).toBeLessThan(query.indexOf(guard));
    // transition + resolution timestamps written with the Cypher datetime() function
    expect(query).toContain(`SET ${nodeName}.status = $to`);
    expect(query).toContain(`${nodeName}.resolvedAt = datetime()`);
    expect(query).toContain(`${nodeName}.updatedAt = datetime()`);
    // Cypher requires WITH between the transition SET and buildReturnStatement's
    // leading MATCH ("WITH is required between SET and MATCH" — seen live in dev)
    const transitionSet = `SET ${nodeName}.status = $to`;
    const returnMatch = `MATCH (${nodeName}:AssistantAction)-[:BELONGS_TO]->(${nodeName}_company:Company)`;
    expect(query).toContain(returnMatch);
    const withBridge = query.indexOf(`WITH ${nodeName}`, query.indexOf(transitionSet));
    expect(withBridge).toBeGreaterThan(query.indexOf(transitionSet));
    expect(withBridge).toBeLessThan(query.indexOf(returnMatch));
    // no raw temporal strings passed as parameters
    expect(Object.keys(issued[0].queryParams)).not.toContain("resolvedAt");
  });

  it("lets only one of two concurrent approve attempts win", async () => {
    // Simulate the Cypher guard: the first write matches, every later one does not.
    let matched = false;
    neo4j.writeOne.mockImplementation(async (q: any) => {
      issued.push({ query: q.query, queryParams: q.queryParams });
      if (matched) return null;
      matched = true;
      return makeAction();
    });

    const [first, second] = await Promise.all([
      repo.resolveStatus({ id: "act-1", from: "pending", to: "approved" }),
      repo.resolveStatus({ id: "act-1", from: "pending", to: "approved" }),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(issued).toHaveLength(2);
    for (const { query } of issued) {
      expect(query.startsWith(initQueryPrefix)).toBe(true);
    }
  });
});

describe("AssistantActionRepository.expireAction", () => {
  let repo: AssistantActionRepository;
  let neo4j: any;
  let issued: Array<{ query: string; queryParams: Record<string, unknown> }>;

  beforeEach(() => {
    issued = [];
    neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      writeOne: vi.fn(async (q: any) => {
        issued.push({ query: q.query, queryParams: q.queryParams });
        return null;
      }),
      readOne: vi.fn(),
      read: vi.fn(),
    };
    const cls = { get: vi.fn(() => undefined) } as unknown as ClsService;
    const securityService = {
      recordAccess: ({ label }: { label: string }) => `/*rbac:${label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: vi.fn((params: { validator: () => string }) => params.validator()),
    } as any;
    repo = new AssistantActionRepository(neo4j, securityService, cls);
  });

  it("guards on pending status AND overdue expiresAt, scoped to the company", async () => {
    await repo.expireAction({ assistantActionId: "act-1", companyId: "c-1" });

    expect(issued).toHaveLength(1);
    const { query, queryParams } = issued[0];
    const { nodeName, labelName } = assistantActionMeta;
    // company-scoped MATCH: the action node is bound by id AND anchored to the
    // company resolved by the sweep read
    expect(query).toContain(
      `MATCH (${nodeName}:${labelName} {id: $assistantActionId})-[:BELONGS_TO]->(company:Company {id: $companyId})`,
    );
    // BOTH guard predicates: still pending AND already overdue, so a
    // concurrent approval/denial between sweep and write is never overwritten
    expect(query).toContain(`${nodeName}.status = $pendingStatus`);
    expect(query).toContain(`${nodeName}.expiresAt < datetime()`);
    // transition to expired with Cypher-side timestamps
    expect(query).toContain(`SET ${nodeName}.status = $expiredStatus`);
    expect(query).toContain(`${nodeName}.resolvedAt = datetime()`);
    expect(queryParams).toMatchObject({
      assistantActionId: "act-1",
      companyId: "c-1",
      pendingStatus: "pending",
      expiredStatus: "expired",
    });
  });
});

describe("AssistantActionRepository.findOverduePendingActions", () => {
  let repo: AssistantActionRepository;
  let neo4j: any;
  let scalarRows: Record<string, unknown>[];

  beforeEach(() => {
    scalarRows = [];
    neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      writeOne: vi.fn(),
      readOne: vi.fn(),
      readScalars: vi.fn(async (params: { map: (row: Record<string, unknown>) => unknown }) =>
        scalarRows.map((row) => params.map(row)),
      ),
    };
    const cls = { get: vi.fn(() => undefined) } as unknown as ClsService;
    const securityService = {
      recordAccess: ({ label }: { label: string }) => `/*rbac:${label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: vi.fn((params: { validator: () => string }) => params.validator()),
    } as any;
    repo = new AssistantActionRepository(neo4j, securityService, cls);
  });

  it("reads the CLS company's pending, overdue actions through buildDefaultMatch", async () => {
    await repo.findOverduePendingActions();

    expect(neo4j.readScalars).toHaveBeenCalledTimes(1);
    const [{ query, queryParams }] = neo4j.readScalars.mock.calls[0];
    const { nodeName, labelName } = assistantActionMeta;
    expect(neo4j.initQuery).toHaveBeenCalledWith(expect.objectContaining({ serialiser: expect.anything() }));
    // company scope from buildDefaultMatch, never a hand-written company predicate
    expect(query).toContain(`MATCH (${nodeName}:${labelName})`);
    expect(query).toContain(`MATCH (${nodeName})-[:BELONGS_TO]-(company)`);
    expect(query).not.toContain("(company:Company)");
    expect(query).toContain(`${nodeName}.status = $pendingStatus AND ${nodeName}.expiresAt < datetime()`);
    expect(queryParams).toMatchObject({ pendingStatus: "pending" });
    expect(query).toContain(`RETURN ${nodeName}.id AS assistantActionId, $companyId AS companyId`);
  });

  it("returns the thread, the stored run context and the thread owner (no owner check: the cron has no user)", async () => {
    await repo.findOverduePendingActions();

    const [{ query }] = neo4j.readScalars.mock.calls[0];
    const { nodeName } = assistantActionMeta;
    expect(query).toContain(
      `OPTIONAL MATCH (assistant:Assistant)-[:HAS_ACTION]->(${nodeName}), (assistant)-[:CREATED_BY]->(owner:User)`,
    );
    expect(query).toContain(`${nodeName}.threadId AS threadId`);
    expect(query).toContain(`${nodeName}.userModuleIds AS userModuleIds`);
    expect(query).toContain(`${nodeName}.contentScope AS contentScope`);
    expect(query).toContain("owner.id AS ownerId");
    expect(query).not.toContain("$currentUserId");
  });

  it("maps scalar rows to the action, its company, thread, stored run context and owner", async () => {
    const rows: Record<string, unknown>[] = [
      {
        assistantActionId: "act-1",
        companyId: "c-1",
        threadId: "asst-1:msg-1",
        ownerId: "u-1",
        userModuleIds: '["m-1"]',
        contentScope: '{"contentId":"camp-1","contentType":"campaigns"}',
      },
      {
        assistantActionId: "act-2",
        companyId: "c-2",
        threadId: "asst-2:msg-2",
        ownerId: null,
        userModuleIds: null,
        contentScope: null,
      },
    ];
    scalarRows = rows;

    const result = await repo.findOverduePendingActions();

    expect(result).toEqual([
      {
        assistantActionId: "act-1",
        companyId: "c-1",
        threadId: "asst-1:msg-1",
        ownerId: "u-1",
        userModuleIds: '["m-1"]',
        contentScope: '{"contentId":"camp-1","contentType":"campaigns"}',
      },
      {
        assistantActionId: "act-2",
        companyId: "c-2",
        threadId: "asst-2:msg-2",
        ownerId: undefined,
        userModuleIds: undefined,
        contentScope: undefined,
      },
    ]);
  });
});

describe("AssistantActionRepository.updateApprovedCall", () => {
  const initQueryPrefix = "MATCH (company:Company {id: $companyId})\n";
  let neo4j: any;
  let securityService: any;
  let repo: AssistantActionRepository;

  beforeEach(() => {
    neo4j = {
      initQuery: vi.fn(() => ({ query: initQueryPrefix, queryParams: {} })),
      writeOne: vi.fn(async () => ({ id: "act-1" })),
    };
    securityService = {
      recordAccess: ({ label }: { label: string }) => `/*rbac:${label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: vi.fn((params: { validator: () => string }) => params.validator()),
    };
    repo = new AssistantActionRepository(neo4j, securityService, { get: vi.fn() } as unknown as ClsService);
  });

  it("writes toolArgs and proposal as parameters, company-scoped and owner-guarded", async () => {
    const updated = await repo.updateApprovedCall({ id: "act-1", toolArgs: '{"a":1}', proposal: '{"b":2}' });

    expect(updated).toBe(true);
    expect(neo4j.initQuery).toHaveBeenCalledWith(
      expect.objectContaining({ serialiser: AssistantActionDescriptor.model }),
    );
    const q = neo4j.writeOne.mock.calls[0][0];
    const { nodeName, labelName } = assistantActionMeta;
    expect(q.query.startsWith(initQueryPrefix)).toBe(true);
    expect(q.query).toContain(`MATCH (${nodeName}:${labelName} {id: $searchValue})`);
    expect(securityService.userHasAccess).toHaveBeenCalled();
    expect(q.query).toContain(`SET ${nodeName}.toolArgs = $toolArgs`);
    expect(q.query).toContain(`${nodeName}.proposal = coalesce($proposal, ${nodeName}.proposal)`);
    expect(q.queryParams).toMatchObject({ searchValue: "act-1", toolArgs: '{"a":1}', proposal: '{"b":2}' });
  });

  it("keeps the stored proposal when none is given, and reports a miss", async () => {
    neo4j.writeOne.mockResolvedValueOnce(null);
    const updated = await repo.updateApprovedCall({ id: "act-1", toolArgs: "{}" });
    expect(updated).toBe(false);
    expect(neo4j.writeOne.mock.calls[0][0].queryParams.proposal).toBeNull();
  });
});

import { describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { SearchEntitiesTool } from "../search-entities.tool";
import { ReadEntityTool } from "../read-entity.tool";
import { ToolFieldFormatterService } from "../../services/field-formatting";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";

const formatter = new ToolFieldFormatterService(new BlockNoteService());

const npc = {
  type: "npcs",
  labelName: "Npc",
  nodeName: "npc",
  moduleId: "m-npc",
  description: "An npc.",
  fields: [{ name: "name", type: "string", description: "Name.", filterable: true, sortable: true }],
  relationships: [],
  scope: {
    rootType: "campaigns",
    rootLabel: "Campaign",
    path: [
      {
        key: "campaign",
        cypherLabel: "PART_OF",
        cypherDirection: "out",
        targetLabel: "Campaign",
        targetType: "campaigns",
      },
    ],
  },
} as any;

const ctx = { companyId: "c", userId: "u", userModuleIds: ["m-npc"], scopeId: "camp-1", scopeType: "campaigns" };

describe("search_entities under scope", () => {
  it("queries across the scope relationship instead of the whole company", async () => {
    const findRelatedRecords = vi.fn().mockResolvedValue([{ id: "n1", name: "A" }]);
    const findRecords = vi.fn();
    const factory = {
      resolveEntity: () => npc,
      resolveService: () => ({ findRelatedRecords, findRecords }),
      capture: (_r: any, fn: any) => fn(),
    };
    const tool = new SearchEntitiesTool(
      factory as any,
      {} as any,
      {} as any,
      {} as any,
      { filter: async (p: any) => p.records } as any,
      formatter,
    );

    const recorder = [{ tool: "describe_entity", input: { type: "npcs" }, durationMs: 0 }];
    await tool.invoke({ type: "npcs", limit: 5 } as any, ctx as any, recorder as any);

    expect(findRecords).not.toHaveBeenCalled();
    // Single declared one-hop path: the relationship read, unchanged (no extraWhere).
    expect(findRelatedRecords).toHaveBeenCalledWith({
      relationship: "campaign",
      id: "camp-1",
      filters: [],
      orderByFields: [],
      limit: 6,
    });
  });

  it("falls back to findRecords when the run is unscoped", async () => {
    const findRelatedRecords = vi.fn();
    const findRecords = vi.fn().mockResolvedValue([]);
    const factory = {
      resolveEntity: () => npc,
      resolveService: () => ({ findRelatedRecords, findRecords }),
      capture: (_r: any, fn: any) => fn(),
    };
    const tool = new SearchEntitiesTool(
      factory as any,
      {} as any,
      {} as any,
      {} as any,
      { filter: async (p: any) => p.records } as any,
      formatter,
    );

    const recorder = [{ tool: "describe_entity", input: { type: "npcs" }, durationMs: 0 }];
    await tool.invoke(
      { type: "npcs", limit: 5 } as any,
      { ...ctx, scopeId: undefined, scopeType: undefined } as any,
      recorder as any,
    );

    expect(findRelatedRecords).not.toHaveBeenCalled();
    expect(findRecords).toHaveBeenCalled();
  });

  /** Runs a scoped search on `entity` and returns the spies. `findRecords` resolves `rows`. */
  const runScoped = async (entity: any, rows: any[] = [{ id: "n1", name: "A" }], limit = 5) => {
    const findRelatedRecords = vi.fn();
    const findRecords = vi.fn().mockResolvedValue(rows);
    const filter = vi.fn(async (p: any) => p.records);
    const factory = {
      resolveEntity: () => entity,
      resolveService: () => ({ findRelatedRecords, findRecords }),
      capture: (_r: any, fn: any) => fn(),
    };
    const tool = new SearchEntitiesTool(factory as any, {} as any, {} as any, {} as any, { filter } as any, formatter);
    const recorder = [{ tool: "describe_entity", input: { type: "npcs" }, durationMs: 0 }];
    const result: any = await tool.invoke(
      { type: "npcs", limit, filters: [{ field: "name", op: "eq", value: "A" }] } as any,
      ctx as any,
      recorder as any,
    );
    return { findRelatedRecords, findRecords, filter, result };
  };

  it("reads a scope with several paths with the ORed EXISTS inside the query; ScopeGuard.filter runs only as the backstop", async () => {
    const multiNpc = {
      ...npc,
      scope: {
        ...npc.scope,
        alternativePaths: [
          [
            {
              key: "",
              dtoKey: "",
              cypherLabel: "PARTY_OF",
              cypherDirection: "in",
              targetLabel: "Party",
              targetType: "parties",
              inline: true,
            },
            { ...npc.scope.path[0] },
          ],
        ],
      },
    };

    const { findRelatedRecords, findRecords, filter } = await runScoped(multiNpc);

    expect(findRelatedRecords).not.toHaveBeenCalled();
    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
    expect(findRecords).toHaveBeenCalledWith({
      filters: [{ field: "name", op: "eq", value: "A" }],
      orderByFields: [],
      limit: 6,
      extraWhere: {
        clause:
          "(EXISTS { MATCH (npc)-[:PART_OF]->(:Campaign { id: $searchScopeRootId }) } OR " +
          "EXISTS { MATCH (npc)<-[:PARTY_OF]-(:Party)-[:PART_OF]->(:Campaign { id: $searchScopeRootId }) })",
        params: { searchScopeRootId: "camp-1" },
      },
    });
  });

  it("a multi-path read keeps limit+1 in-scope rows and flags hasMore", async () => {
    const multiNpc = {
      ...npc,
      scope: { ...npc.scope, alternativePaths: [[{ ...npc.scope.path[0], cypherLabel: "IN" }]] },
    };
    const rows = [1, 2, 3].map((n) => ({ id: `n${n}`, name: `N${n}` }));

    const { result, filter } = await runScoped(multiNpc, rows, 2);

    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
    expect(result.items.map((i: any) => i.id)).toEqual(["n1", "n2"]);
    expect(result.hasMore).toBe(true);
  });

  it("reads an inline one-hop scope with the EXISTS inside the query; ScopeGuard.filter runs only as the backstop", async () => {
    const inlineNpc = {
      ...npc,
      scope: {
        ...npc.scope,
        path: [{ ...npc.scope.path[0], key: "", dtoKey: "", cypherLabel: "PART_OF|IN", inline: true }],
      },
    };

    const { findRelatedRecords, findRecords, filter } = await runScoped(inlineNpc);

    expect(findRelatedRecords).not.toHaveBeenCalled();
    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
    expect(findRecords.mock.calls[0][0].extraWhere).toEqual({
      clause: "EXISTS { MATCH (npc)-[:PART_OF|IN]->(:Campaign { id: $searchScopeRootId }) }",
      params: { searchScopeRootId: "camp-1" },
    });
  });

  it("reads a scope deeper than one hop with the EXISTS inside the query; ScopeGuard.filter runs only as the backstop", async () => {
    const deepNpc = {
      ...npc,
      scope: {
        ...npc.scope,
        path: [
          {
            key: "party",
            cypherLabel: "IN_PARTY",
            cypherDirection: "out",
            targetLabel: "Party",
            targetType: "parties",
          },
          { ...npc.scope.path[0] },
        ],
      },
    };

    const { findRelatedRecords, findRecords, filter } = await runScoped(deepNpc);

    expect(findRelatedRecords).not.toHaveBeenCalled();
    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
    expect(findRecords.mock.calls[0][0].extraWhere).toEqual({
      clause: "EXISTS { MATCH (npc)-[:IN_PARTY]->(:Party)-[:PART_OF]->(:Campaign { id: $searchScopeRootId }) }",
      params: { searchScopeRootId: "camp-1" },
    });
  });

  it("reads the scope root itself by id inside the query; ScopeGuard.filter runs only as the backstop", async () => {
    const rootNpc = { ...npc, scope: { ...npc.scope, path: [] } };

    const { findRelatedRecords, findRecords, filter } = await runScoped(rootNpc);

    expect(findRelatedRecords).not.toHaveBeenCalled();
    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
    expect(findRecords.mock.calls[0][0].extraWhere).toEqual({
      clause: "npc.id = $searchScopeRootId",
      params: { searchScopeRootId: "camp-1" },
    });
  });

  it("keeps the ScopeGuard.filter path for a service-scoped type (no Cypher scope exists)", async () => {
    const viaServiceNpc = { ...npc, scope: { ...npc.scope, path: [], viaService: true } };

    const { findRecords, filter } = await runScoped(viaServiceNpc);

    expect(findRecords.mock.calls[0][0].extraWhere).toBeUndefined();
    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
  });

  it("keeps the ScopeGuard.filter path when the type's scope root is not the run's", async () => {
    const otherRootNpc = { ...npc, scope: { ...npc.scope, rootType: "worlds" } };

    const { findRecords, filter } = await runScoped(otherRootNpc);

    expect(findRecords.mock.calls[0][0].extraWhere).toBeUndefined();
    expect(filter).toHaveBeenCalledWith(expect.objectContaining({ type: "npcs" }));
  });
});

describe("search_entities scopeWhere backstop", () => {
  const deepNpc = {
    ...npc,
    scope: {
      ...npc.scope,
      path: [
        { key: "party", cypherLabel: "IN_PARTY", cypherDirection: "out", targetLabel: "Party", targetType: "parties" },
        { ...npc.scope.path[0] },
      ],
    },
  };

  /** A scoped search whose findRecords resolves `rows` and whose ScopeGuard keeps only `inScope` ids. */
  const run = async (rows: any[], inScope: string[], service: Record<string, unknown> = {}) => {
    const findRecords = vi.fn().mockResolvedValue(rows);
    const filter = vi.fn(async (p: any) => p.records.filter((r: any) => inScope.includes(r.id)));
    const factory = {
      resolveEntity: () => deepNpc,
      resolveService: () => ({ findRelatedRecords: vi.fn(), findRecords, ...service }),
      capture: (_r: any, fn: any) => fn(),
    };
    const tool = new SearchEntitiesTool(factory as any, {} as any, {} as any, {} as any, { filter } as any, formatter);
    const recorder = [{ tool: "describe_entity", input: { type: "npcs" }, durationMs: 0 }];
    const result: any = await tool.invoke({ type: "npcs", limit: 5 } as any, ctx as any, recorder as any);
    return { findRecords, filter, result };
  };

  it("runs ScopeGuard.filter on the scopeWhere rows", async () => {
    const rows = [{ id: "n1", name: "A" }];

    const { filter } = await run(rows, ["n1"]);

    expect(filter).toHaveBeenCalledWith({ type: "npcs", records: rows, ctx });
  });

  it("returns in-scope rows unchanged and logs nothing", async () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const rows = [
      { id: "n1", name: "A" },
      { id: "n2", name: "B" },
    ];

    const { result } = await run(rows, ["n1", "n2"]);

    expect(result.items.map((i: any) => i.id)).toEqual(["n1", "n2"]);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("drops an out-of-scope row and logs an error naming the entity", async () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const rows = [
      { id: "n1", name: "A" },
      { id: "leak", name: "Other tenant" },
    ];

    const { result } = await run(rows, ["n1"]);

    expect(result.items.map((i: any) => i.id)).toEqual(["n1"]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('"npcs"');
    expect(error.mock.calls[0][0]).toContain("1 of 2");
    expect(error.mock.calls[0][0]).toContain("extraWhere");
    error.mockRestore();
  });

  it("reads through findRecordsWithWarnings with the extraWhere and returns its warnings", async () => {
    const rows = [{ id: "n1", name: "A" }];
    const findRecordsWithWarnings = vi.fn(async () => ({ records: rows, warnings: ["Ambiguous name."] }));

    const { findRecords, result } = await run(rows, ["n1"], { findRecordsWithWarnings });

    expect(findRecords).not.toHaveBeenCalled();
    expect(findRecordsWithWarnings).toHaveBeenCalledWith({
      filters: [],
      orderByFields: [],
      limit: 6,
      extraWhere: {
        clause: "EXISTS { MATCH (npc)-[:IN_PARTY]->(:Party)-[:PART_OF]->(:Campaign { id: $searchScopeRootId }) }",
        params: { searchScopeRootId: "camp-1" },
      },
    });
    expect(result.warnings).toEqual(["Ambiguous name."]);
    expect(result.items.map((i: any) => i.id)).toEqual(["n1"]);
  });
});

describe("read_entity under scope", () => {
  it("reports an out-of-scope id as not found and never reads the record", async () => {
    const findRecordById = vi.fn();
    const factory = {
      resolveEntity: () => npc,
      resolveService: () => ({ findRecordById }),
      capture: (_r: any, fn: any) => fn(),
    };
    const guard = { isInScope: vi.fn().mockResolvedValue(false), filter: async (p: any) => p.records };
    const tool = new ReadEntityTool(factory as any, {} as any, {} as any, guard as any, formatter);

    const recorder = [{ tool: "describe_entity", input: { type: "npcs" }, durationMs: 0 }];
    const result: any = await tool.invoke(
      { type: "npcs", id: "other-campaign-npc" } as any,
      ctx as any,
      recorder as any,
    );

    // Must be the exact string a genuinely missing record produces
    // (read-entity.tool.ts: `No ${entity.type} with id ${input.id}.`), so an
    // out-of-scope id is indistinguishable from a deleted one.
    expect(result.error).toBe("No npcs with id other-campaign-npc.");
    expect(findRecordById).not.toHaveBeenCalled();
  });
});

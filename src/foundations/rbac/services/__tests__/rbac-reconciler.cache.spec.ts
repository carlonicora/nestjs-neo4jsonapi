import { vi, describe, it, expect, beforeEach } from "vitest";
import { RbacReconcilerService } from "../rbac-reconciler.service";
import { perm } from "../../dsl/perm";
import type { RbacMatrix } from "../../dsl/types";
import type { CacheService } from "../../../../core/cache/services/cache.service";

describe("RbacReconcilerService — response cache", () => {
  const ROLE_ID = "role-uuid-finance";
  const MODULE_ID = "module-uuid-guarded";

  const matrix: RbacMatrix = {
    [MODULE_ID]: {
      default: [],
      [ROLE_ID]: perm.full,
    },
  };

  /** In-memory Module/Role/HAS_PERMISSIONS store answering the reconciler's queries. */
  function makeNeo4j() {
    const db = {
      moduleDefaults: {} as Record<string, string>,
      edges: [] as Array<{ roleId: string; moduleId: string; permissions: string }>,
    };
    const record = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] ?? null });

    const service = {
      read: vi.fn(async (query: string, params?: any) => {
        if (query.includes("WHERE n.id IN $ids"))
          return { records: (params?.ids ?? []).map((id: string) => record({ id })) };
        if (query.includes("RETURN m.id AS id, m.permissions AS permissions"))
          return { records: [record({ id: MODULE_ID, permissions: db.moduleDefaults[MODULE_ID] })] };
        if (query.includes("HAS_PERMISSIONS")) return { records: db.edges.map((edge) => record(edge)) };
        return { records: [] };
      }),
      executeInTransaction: vi.fn(async (queries: Array<{ query: string; params: any }>) => {
        for (const { query, params } of queries) {
          if (query.includes("SET m.permissions")) db.moduleDefaults[params.moduleId] = params.permissions;
          else if (query.includes("MERGE (role)-[permissions:HAS_PERMISSIONS]")) {
            const existing = db.edges.find((e) => e.roleId === params.roleId && e.moduleId === params.moduleId);
            if (existing) existing.permissions = params.permissions;
            else db.edges.push({ ...params });
          } else if (query.includes("DELETE p"))
            db.edges = db.edges.filter((e) => !(e.roleId === params.roleId && e.moduleId === params.moduleId));
        }
        return [];
      }),
    };
    return { db, service };
  }

  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let cacheService: { clearAll: ReturnType<typeof vi.fn> };

  const makeReconciler = (neo4j: unknown) =>
    new RbacReconcilerService(
      neo4j as any,
      matrix,
      logger as any,
      undefined,
      undefined,
      undefined,
      undefined,
      cacheService as unknown as CacheService,
    );

  /** A DB already matching the matrix: one reconcile run, then the cache spy is reset. */
  async function reconciledDb() {
    const neo4j = makeNeo4j();
    await makeReconciler(neo4j.service).onApplicationBootstrap();
    cacheService.clearAll.mockClear();
    return neo4j;
  }

  beforeEach(() => {
    cacheService = { clearAll: vi.fn().mockResolvedValue(undefined) };
  });

  it("a run that changes a permission edge clears the response cache", async () => {
    const { db, service } = await reconciledDb();
    db.edges[0].permissions = "stale";

    await makeReconciler(service).onApplicationBootstrap();

    expect(cacheService.clearAll).toHaveBeenCalledTimes(1);
  });

  it("a run that changes only a module default clears it too", async () => {
    const { db, service } = await reconciledDb();
    db.moduleDefaults[MODULE_ID] = "stale";

    await makeReconciler(service).onApplicationBootstrap();

    expect(service.executeInTransaction).toHaveBeenLastCalledWith([
      expect.objectContaining({ params: expect.objectContaining({ moduleId: MODULE_ID }) }),
    ]);
    expect(cacheService.clearAll).toHaveBeenCalledTimes(1);
  });

  it("a run that changes nothing does not", async () => {
    const { service } = await reconciledDb();

    await makeReconciler(service).onApplicationBootstrap();

    expect(cacheService.clearAll).not.toHaveBeenCalled();
  });
});

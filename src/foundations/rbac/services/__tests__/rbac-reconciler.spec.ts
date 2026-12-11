import { vi, describe, it, expect, type Mocked } from "vitest";
import type { RedisLockService } from "../../../../core/redis/services/redis.lock.service";
import { RbacReconcilerService } from "../rbac-reconciler.service";
import { perm } from "../../dsl/perm";
import type { RbacMatrix } from "../../dsl/types";
import type { RbacPermissionRepository } from "../../repositories/rbac-permission.repository";
import { SystemRoles } from "../../../../common/constants/system.roles";

describe("RbacReconcilerService", () => {
  const ADMIN_ID: string = SystemRoles.Administrator;
  const WM_ID = "role-uuid-wm";
  const MOD_PART = "module-uuid-part";
  const MOD_WH = "module-uuid-wh";

  const matrix: RbacMatrix = {
    [MOD_PART]: {
      default: [perm.read],
      [ADMIN_ID]: perm.full, // will be SKIPPED (Administrator excluded from edges)
      [WM_ID]: [perm.create, perm.update("warehouse.managedBy")],
    },
    [MOD_WH]: {
      default: [],
      [ADMIN_ID]: perm.full,
      [WM_ID]: [perm.read],
    },
  };

  const createMockLogger = () => ({
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    logWithContext: vi.fn(),
    errorWithContext: vi.fn(),
    setRequestContext: vi.fn(),
    getRequestContext: vi.fn(),
    clearRequestContext: vi.fn(),
    createChildLogger: vi.fn(),
    logHttpRequest: vi.fn(),
    logHttpError: vi.fn(),
    logBusinessEvent: vi.fn(),
    logSecurityEvent: vi.fn(),
  });

  function makeNeo4j(initial: {
    moduleDefaults?: Record<string, string>;
    edges?: Array<{ roleId: string; moduleId: string; permissions: string }>;
    existingRoleIds?: string[];
    existingModuleIds?: string[];
  }) {
    const db = {
      moduleDefaults: { ...(initial.moduleDefaults ?? {}) } as Record<string, string>,
      edges: [...(initial.edges ?? [])],
      roles: new Set(initial.existingRoleIds ?? [ADMIN_ID, WM_ID]),
      modules: new Set(initial.existingModuleIds ?? [MOD_PART, MOD_WH]),
    };

    const service = {
      read: vi.fn().mockImplementation(async (query: string, params?: any) => {
        // Preflight existence-check queries: MATCH (n:Role)/(n:Module) WHERE n.id IN $ids
        if (query.includes("WHERE n.id IN $ids")) {
          const ids: string[] = params?.ids ?? [];
          const pool = query.includes("(n:Role)") ? db.roles : db.modules;
          return {
            records: ids
              .filter((id) => pool.has(id))
              .map((id) => ({
                get: (key: string) => (key === "id" ? id : null),
              })),
          };
        }

        // Read all module defaults
        if (query.includes("RETURN m.id AS id, m.permissions AS permissions")) {
          return {
            records: Array.from(db.modules).map((id) => ({
              get: (key: string) => (key === "id" ? id : (db.moduleDefaults[id] ?? null)),
            })),
          };
        }

        // Read all edges
        if (query.includes("HAS_PERMISSIONS")) {
          return {
            records: db.edges.map((e) => ({
              get: (key: string) =>
                (
                  ({
                    roleId: e.roleId,
                    moduleId: e.moduleId,
                    permissions: e.permissions,
                  }) as Record<string, string>
                )[key],
            })),
          };
        }

        return { records: [] };
      }),
      executeInTransaction: vi.fn().mockImplementation(async (queries: Array<{ query: string; params: any }>) => {
        for (const { query, params } of queries) {
          if (query.includes("SET m.permissions")) {
            db.moduleDefaults[params.moduleId] = params.permissions;
          } else if (query.includes("MERGE (role)-[permissions:HAS_PERMISSIONS]")) {
            const existing = db.edges.find((e) => e.roleId === params.roleId && e.moduleId === params.moduleId);
            if (existing) existing.permissions = params.permissions;
            else
              db.edges.push({
                roleId: params.roleId,
                moduleId: params.moduleId,
                permissions: params.permissions,
              });
          } else if (query.includes("DELETE p")) {
            db.edges = db.edges.filter((e) => !(e.roleId === params.roleId && e.moduleId === params.moduleId));
          }
        }
        return [];
      }),
    };

    return { db, service };
  }

  it("applies full matrix to empty DB, skipping Administrator edges", async () => {
    const { db, service } = makeNeo4j({});
    const logger = createMockLogger();
    const reconciler = new RbacReconcilerService(service as any, matrix, logger as any);

    await reconciler.onApplicationBootstrap();

    // Administrator edges NOT written
    expect(db.edges.find((e) => e.roleId === ADMIN_ID)).toBeUndefined();

    // Warehouse-Manager edges written for both modules
    expect(db.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ roleId: WM_ID, moduleId: MOD_PART }),
        expect.objectContaining({ roleId: WM_ID, moduleId: MOD_WH }),
      ]),
    );

    // Module defaults set
    expect(db.moduleDefaults[MOD_PART]).toBeDefined();
    const partDefaults = JSON.parse(db.moduleDefaults[MOD_PART]);
    expect(partDefaults[0]).toEqual({ type: "read", value: true });
  });

  it("deletes edges for declared modules that are no longer in the matrix", async () => {
    const { db, service } = makeNeo4j({
      edges: [
        {
          roleId: WM_ID,
          moduleId: MOD_PART,
          permissions: "{old}",
        },
        {
          roleId: "role-uuid-old",
          moduleId: MOD_PART,
          permissions: "{old}",
        }, // should be deleted
      ],
      existingRoleIds: [ADMIN_ID, WM_ID, "role-uuid-old"],
    });
    const logger = createMockLogger();
    const reconciler = new RbacReconcilerService(service as any, matrix, logger as any);

    await reconciler.onApplicationBootstrap();

    expect(db.edges.find((e) => e.roleId === "role-uuid-old")).toBeUndefined();
    expect(db.edges.find((e) => e.roleId === WM_ID && e.moduleId === MOD_PART)).toBeDefined();
  });

  it("is a no-op when DB matches matrix", async () => {
    const wmPartEdge = {
      roleId: WM_ID,
      moduleId: MOD_PART,
      permissions: JSON.stringify([
        { type: "read", value: true },
        { type: "create", value: true },
        { type: "update", value: "warehouse.managedBy" },
        { type: "delete", value: false },
      ]),
    };
    const wmWhEdge = {
      roleId: WM_ID,
      moduleId: MOD_WH,
      permissions: JSON.stringify([
        { type: "read", value: true },
        { type: "create", value: false },
        { type: "update", value: false },
        { type: "delete", value: false },
      ]),
    };
    const { service } = makeNeo4j({
      edges: [wmPartEdge, wmWhEdge],
      moduleDefaults: {
        [MOD_PART]: JSON.stringify([
          { type: "read", value: true },
          { type: "create", value: false },
          { type: "update", value: false },
          { type: "delete", value: false },
        ]),
        [MOD_WH]: JSON.stringify([
          { type: "read", value: false },
          { type: "create", value: false },
          { type: "update", value: false },
          { type: "delete", value: false },
        ]),
      },
    });
    const logger = createMockLogger();
    const reconciler = new RbacReconcilerService(service as any, matrix, logger as any);

    await reconciler.onApplicationBootstrap();

    expect(service.executeInTransaction).not.toHaveBeenCalled();
  });

  it("aborts with clear error when a referenced role or module does not exist in DB", async () => {
    const { service } = makeNeo4j({
      existingRoleIds: [ADMIN_ID], // Warehouse-Manager missing
    });
    const logger = createMockLogger();
    const reconciler = new RbacReconcilerService(service as any, matrix, logger as any);

    await expect(reconciler.onApplicationBootstrap()).rejects.toThrow(/Role.*missing/);
  });

  it("skips reconcile when no matrix is configured", async () => {
    const { service } = makeNeo4j({});
    const logger = createMockLogger();
    const reconciler = new RbacReconcilerService(service as any, null, logger as any);

    await reconciler.onApplicationBootstrap();

    expect(service.read).not.toHaveBeenCalled();
    expect(service.executeInTransaction).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining("no matrix configured"));
  });

  describe("start-up lock", () => {
    const makeLock = (runFn: boolean) => ({
      scopedKey: vi.fn<RedisLockService["scopedKey"]>((name) => `q:lock:${name}`),
      withLock: vi.fn(async (_key, _ttl, fn) => (runFn ? fn() : null)),
    });

    it("reconciles inside the startup:rbac lock", async () => {
      const { db, service } = makeNeo4j({});
      const lock = makeLock(true);
      const reconciler = new RbacReconcilerService(
        service as any,
        matrix,
        createMockLogger() as any,
        undefined,
        lock as unknown as RedisLockService,
      );

      await reconciler.onApplicationBootstrap();

      expect(lock.withLock).toHaveBeenCalledWith("q:lock:startup:rbac", 600, expect.any(Function), {
        retryOnRedisError: true,
      });
      expect(db.edges.length).toBeGreaterThan(0);
    });

    it("runs no query when another process holds the lock", async () => {
      const { service } = makeNeo4j({});
      const lock = makeLock(false);
      const reconciler = new RbacReconcilerService(
        service as any,
        matrix,
        createMockLogger() as any,
        undefined,
        lock as unknown as RedisLockService,
      );

      await reconciler.onApplicationBootstrap();

      expect(service.read).not.toHaveBeenCalled();
      expect(service.executeInTransaction).not.toHaveBeenCalled();
    });

    it("reconciles as before with no lock service", async () => {
      const { db, service } = makeNeo4j({});
      const reconciler = new RbacReconcilerService(service as any, matrix, createMockLogger() as any);

      await reconciler.onApplicationBootstrap();

      expect(service.executeInTransaction).toHaveBeenCalled();
      expect(db.edges.length).toBeGreaterThan(0);
    });
  });

  describe("unknown scoped paths report", () => {
    const makeReportNeo4j = (opts: { existingRoleIds?: string[] } = {}) =>
      makeNeo4j({ existingModuleIds: ["m1"], existingRoleIds: opts.existingRoleIds ?? [] }).service;
    const makeRepository = (findModuleNames?: ReturnType<typeof vi.fn>) =>
      ({
        findModuleNames: findModuleNames ?? vi.fn().mockResolvedValue(new Map([["m1", "Opportunity"]])),
      }) as unknown as RbacPermissionRepository & Mocked<Pick<RbacPermissionRepository, "findModuleNames">>;

    it("logs unknown scoped paths per module", async () => {
      const neo4j = makeReportNeo4j();
      const repository = makeRepository();
      const logger = createMockLogger();
      const reportMatrix: RbacMatrix = { m1: { default: [perm.read("owner|users"), perm.update("id")] } };
      const reconciler = new RbacReconcilerService(
        neo4j as any,
        reportMatrix,
        logger as any,
        undefined,
        undefined,
        { m1: ["owner"] },
        repository,
      );

      await reconciler.onApplicationBootstrap();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      const message = logger.warn.mock.calls[0][0] as string;
      expect(message).toContain("m1");
      expect(message).toContain("Opportunity");
      expect(message).toContain("users");
      expect(message).not.toContain("owner");
      expect(message).not.toMatch(/\bid\b/);
    });

    it("reads a name-keyed map", async () => {
      const neo4j = makeReportNeo4j();
      const repository = makeRepository();
      const logger = createMockLogger();
      const reportMatrix: RbacMatrix = { m1: { default: [perm.read("owner|users"), perm.update("id")] } };
      const reconciler = new RbacReconcilerService(
        neo4j as any,
        reportMatrix,
        logger as any,
        undefined,
        undefined,
        { opportunity: ["owner", "users"] },
        repository,
      );

      await reconciler.onApplicationBootstrap();

      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("logs nothing without a map", async () => {
      const neo4j = makeReportNeo4j();
      const repository = makeRepository();
      const logger = createMockLogger();
      const reportMatrix: RbacMatrix = { m1: { default: [perm.read("owner|users")] } };
      const reconciler = new RbacReconcilerService(
        neo4j as any,
        reportMatrix,
        logger as any,
        undefined,
        undefined,
        undefined,
        repository,
      );

      await reconciler.onApplicationBootstrap();

      expect(logger.warn).not.toHaveBeenCalled();
      expect(repository.findModuleNames).not.toHaveBeenCalled();
    });

    it("reports even when another process holds the lock", async () => {
      const neo4j = makeReportNeo4j();
      const repository = makeRepository();
      const logger = createMockLogger();
      const lock = {
        scopedKey: vi.fn<RedisLockService["scopedKey"]>((name) => `q:lock:${name}`),
        withLock: vi.fn(async () => null),
      };
      const reportMatrix: RbacMatrix = { m1: { default: [perm.read("owner|users")] } };
      const reconciler = new RbacReconcilerService(
        neo4j as any,
        reportMatrix,
        logger as any,
        undefined,
        lock as unknown as RedisLockService,
        { m1: ["owner"] },
        repository,
      );

      await reconciler.onApplicationBootstrap();

      expect(lock.withLock).toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain("users");
    });

    it("reads every scoped token, also next to a `true`", async () => {
      const neo4j = makeReportNeo4j({ existingRoleIds: ["r1"] });
      const repository = makeRepository();
      const logger = createMockLogger();
      const reportMatrix: RbacMatrix = { m1: { default: [perm.read], r1: [perm.read("bad")] } };
      const reconciler = new RbacReconcilerService(
        neo4j as any,
        reportMatrix,
        logger as any,
        undefined,
        undefined,
        { m1: [] },
        repository,
      );

      await reconciler.onApplicationBootstrap();

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain("bad");
    });

    it("never fails the boot", async () => {
      const neo4j = makeReportNeo4j();
      const repository = makeRepository(vi.fn().mockRejectedValue(new Error("neo4j down")));
      const logger = createMockLogger();
      const reportMatrix: RbacMatrix = { m1: { default: [perm.read("owner|users")] } };
      const reconciler = new RbacReconcilerService(
        neo4j as any,
        reportMatrix,
        logger as any,
        undefined,
        undefined,
        { m1: ["owner"] },
        repository,
      );

      await expect(reconciler.onApplicationBootstrap()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("neo4j down"));
    });
  });
});

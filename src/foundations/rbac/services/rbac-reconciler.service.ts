import { Inject, Injectable, Optional, OnApplicationBootstrap } from "@nestjs/common";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { RedisLockService } from "../../../core/redis/services/redis.lock.service";
import { CacheService } from "../../../core/cache/services/cache.service";
import { SystemRoles } from "../../../common/constants/system.roles";
import { PERMISSIONS_ENFORCE, RBAC_MATRIX_TOKEN } from "../rbac.tokens";
import { MODULE_USER_PATHS_TOKEN } from "../rbac.constants";
import type { PermToken, RbacMatrix } from "../dsl/types";
import { RbacPermissionRepository } from "../repositories/rbac-permission.repository";
import { iterateDeclaredEdges, iterateDeclaredModules, resolveDefault, resolveForRole } from "../dsl/resolver";

const ADMINISTRATOR_ID: string = SystemRoles.Administrator;

type ReconcileOperation =
  | { kind: "setDefault"; params: { moduleId: string; permissions: string } }
  | { kind: "upsertEdge"; params: { roleId: string; moduleId: string; permissions: string } }
  | { kind: "deleteEdge"; params: { roleId: string; moduleId: string } };

interface ActualState {
  moduleDefaults: Record<string, string | null>;
  edges: Array<{ roleId: string; moduleId: string; permissions: string }>;
}

/**
 * Applies the declared `RbacMatrix` to Neo4j at application bootstrap.
 *
 * Behaviour (per spec §6.3):
 *  - Administrator role is never written as an HAS_PERMISSIONS edge — the
 *    security layer short-circuits for it. Exception: with
 *    `permissions.enforce` on (no administrator bypass in the request gate)
 *    its edges are reconciled like any other role's.
 *  - Module defaults are stored on `Module.permissions`.
 *  - Role-specific permissions are stored on `(Role)-[:HAS_PERMISSIONS]->(Module)`.
 *  - Deletions are scoped to modules declared in the matrix: edges for
 *    undeclared modules are left untouched.
 *  - Preflight aborts with a clear error if any referenced role or module is
 *    missing from the DB (seed migrations must run first).
 */
@Injectable()
export class RbacReconcilerService implements OnApplicationBootstrap {
  constructor(
    private readonly neo4j: Neo4jService,
    @Optional() @Inject(RBAC_MATRIX_TOKEN) private readonly matrix: RbacMatrix | null,
    private readonly logger: AppLoggingService,
    @Optional() @Inject(PERMISSIONS_ENFORCE) private readonly enforce?: boolean,
    @Optional() private readonly redisLock?: RedisLockService,
    @Optional() @Inject(MODULE_USER_PATHS_TOKEN) private readonly moduleUserPaths?: Record<string, readonly string[]>,
    @Optional() private readonly permissionRepository?: RbacPermissionRepository,
    @Optional() private readonly cacheService?: CacheService,
  ) {}

  /**
   * The Administrator role is skipped (never written, never deleted) unless the
   * request permission gate is on: the gate has no administrator bypass, so the
   * Administrator's grants must then be reconciled like any other role's.
   */
  private skipsRole(roleId: string): boolean {
    return this.enforce !== true && roleId === ADMINISTRATOR_ID;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.matrix) {
      this.logger.log("RBAC reconciler: no matrix configured, skipping");
      return;
    }

    // Runs on every boot, whether or not this process wins the reconcile lock.
    try {
      await this.reportUnknownPaths();
    } catch (error) {
      this.logger.warn(`RBAC paths report failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (!this.redisLock) {
      await this.reconcile();
      return;
    }
    // One process reconciles; another one booting at the same time skips.
    await this.redisLock.withLock(this.redisLock.scopedKey("startup:rbac"), 600, () => this.reconcile(), {
      retryOnRedisError: true,
    });
  }

  /**
   * Warns once per declared module whose scoped permission paths are not in the
   * generated `MODULE_USER_PATHS` map. Reads the raw tokens (default and every
   * role), not the merged value, so a path next to a `true` is still reported.
   */
  private async reportUnknownPaths(): Promise<void> {
    const paths = this.moduleUserPaths;
    if (!paths || Object.keys(paths).length === 0) return;

    const ids = Array.from(iterateDeclaredModules(this.matrix!));
    if (ids.length === 0) return;

    // Without the repository (a test or a host without RbacPermissionModule) only id-keyed maps resolve.
    const nameById: Map<string, string> = this.permissionRepository
      ? await this.permissionRepository.findModuleNames(ids)
      : new Map();

    for (const moduleId of ids) {
      const name = nameById.get(moduleId) ?? null;
      const known = new Set<string>(
        paths[moduleId] ?? (name !== null ? paths[this.normaliseModuleName(name)] : undefined) ?? [],
      );

      const unknown = new Set<string>();
      const block: Record<string, PermToken<string>[]> = this.matrix![moduleId] ?? {};
      for (const tokens of Object.values(block)) {
        for (const token of tokens ?? []) {
          if (typeof token.scope !== "string") continue;
          for (const raw of token.scope.split("|")) {
            const alternative = raw.trim();
            if (alternative === "" || alternative === "id") continue;
            if (!known.has(alternative)) unknown.add(alternative);
          }
        }
      }

      if (unknown.size === 0) continue;
      this.logger.warn(
        `RBAC paths not in the generated map for module ${name ?? moduleId} (${moduleId}): ` +
          `${Array.from(unknown).sort().join(", ")}. Run generate:rbac-paths and fix permissions.ts.`,
      );
    }
  }

  /** Lower-case, whitespace removed: the generator's module-name key. */
  private normaliseModuleName(name: string): string {
    return name.toLowerCase().replace(/\s+/g, "");
  }

  private async reconcile(): Promise<void> {
    await this.preflight();

    const actual = await this.readActualState();
    const diff = this.computeDiff(actual);

    if (diff.operations.length === 0) {
      this.logger.log("RBAC reconcile: no changes");
      return;
    }

    await this.apply(diff.operations);
    this.logger.log(
      `RBAC reconcile: ${diff.defaultsChanged} defaults changed, ${diff.edgesUpserted} edges upserted, ${diff.edgesRemoved} edges removed`,
    );

    // A changed grant changes what every user may read: cached responses are dropped at once.
    if (diff.defaultsChanged + diff.edgesUpserted + diff.edgesRemoved > 0) await this.cacheService?.clearAll();
  }

  private async preflight(): Promise<void> {
    const moduleIds = new Set<string>();
    const roleIds = new Set<string>();

    for (const moduleId of iterateDeclaredModules(this.matrix!)) {
      moduleIds.add(moduleId);
    }
    for (const { roleId } of iterateDeclaredEdges(this.matrix!)) {
      if (this.skipsRole(roleId)) continue;
      roleIds.add(roleId);
    }

    const missingRoles = await this.findMissing("Role", Array.from(roleIds));
    const missingModules = await this.findMissing("Module", Array.from(moduleIds));

    if (missingRoles.length > 0 || missingModules.length > 0) {
      throw new Error(
        `RBAC reconcile aborted - referenced entities not found in DB. ` +
          `Roles missing: ${missingRoles.join(", ") || "none"}. ` +
          `Modules missing: ${missingModules.join(", ") || "none"}. ` +
          `Apply seed migrations before declaring these in the matrix.`,
      );
    }
  }

  private async findMissing(label: "Role" | "Module", ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const result = await this.neo4j.read(`MATCH (n:${label}) WHERE n.id IN $ids RETURN n.id AS id`, { ids });
    const found = new Set<string>(result.records.map((r: any) => r.get("id") as string));
    return ids.filter((id) => !found.has(id));
  }

  private async readActualState(): Promise<ActualState> {
    const modulesResult = await this.neo4j.read(`MATCH (m:Module) RETURN m.id AS id, m.permissions AS permissions`, {});
    const edgesResult = await this.neo4j.read(
      `MATCH (r:Role)-[p:HAS_PERMISSIONS]->(m:Module) RETURN r.id AS roleId, m.id AS moduleId, p.permissions AS permissions`,
      {},
    );

    const moduleDefaults: Record<string, string | null> = {};
    for (const rec of modulesResult.records) {
      moduleDefaults[rec.get("id") as string] = rec.get("permissions") as string | null;
    }
    const edges: Array<{ roleId: string; moduleId: string; permissions: string }> = [];
    for (const rec of edgesResult.records) {
      edges.push({
        roleId: rec.get("roleId") as string,
        moduleId: rec.get("moduleId") as string,
        permissions: rec.get("permissions") as string,
      });
    }
    return { moduleDefaults, edges };
  }

  private computeDiff(actual: ActualState): {
    operations: ReconcileOperation[];
    defaultsChanged: number;
    edgesUpserted: number;
    edgesRemoved: number;
  } {
    const operations: ReconcileOperation[] = [];
    let defaultsChanged = 0;
    let edgesUpserted = 0;
    let edgesRemoved = 0;

    const declaredModules = new Set<string>(Array.from(iterateDeclaredModules(this.matrix!)));
    const sortedModules = Array.from(declaredModules).sort();

    // Defaults
    for (const moduleId of sortedModules) {
      const expected = resolveDefault(this.matrix!, moduleId);
      if (expected === undefined) continue;
      if (actual.moduleDefaults[moduleId] !== expected) {
        operations.push({ kind: "setDefault", params: { moduleId, permissions: expected } });
        defaultsChanged++;
      }
    }

    // Edges — expected (Administrator excluded)
    const expectedEdgeKeys = new Set<string>();
    const sortedEdges = Array.from(iterateDeclaredEdges(this.matrix!))
      .filter((e) => !this.skipsRole(e.roleId))
      .sort((a, b) => (a.moduleId + a.roleId).localeCompare(b.moduleId + b.roleId));

    const actualByKey = new Map<string, string>();
    for (const edge of actual.edges) {
      actualByKey.set(`${edge.roleId}|${edge.moduleId}`, edge.permissions);
    }

    for (const { roleId, moduleId } of sortedEdges) {
      const expected = resolveForRole(this.matrix!, roleId, moduleId);
      if (expected === undefined) continue;
      const key = `${roleId}|${moduleId}`;
      expectedEdgeKeys.add(key);
      if (actualByKey.get(key) !== expected) {
        operations.push({
          kind: "upsertEdge",
          params: { roleId, moduleId, permissions: expected },
        });
        edgesUpserted++;
      }
    }

    // Edges — to delete (scoped to declared modules only; Administrator never managed)
    for (const edge of actual.edges) {
      if (!declaredModules.has(edge.moduleId)) continue;
      if (this.skipsRole(edge.roleId)) continue;
      const key = `${edge.roleId}|${edge.moduleId}`;
      if (!expectedEdgeKeys.has(key)) {
        operations.push({
          kind: "deleteEdge",
          params: { roleId: edge.roleId, moduleId: edge.moduleId },
        });
        edgesRemoved++;
      }
    }

    return { operations, defaultsChanged, edgesUpserted, edgesRemoved };
  }

  private async apply(operations: ReconcileOperation[]): Promise<void> {
    const queries = operations.map((op) => {
      if (op.kind === "setDefault") {
        return {
          query: `MATCH (m:Module {id: $moduleId}) SET m.permissions = $permissions`,
          params: op.params,
        };
      }
      if (op.kind === "upsertEdge") {
        return {
          query:
            `MATCH (role:Role {id: $roleId}) ` +
            `MATCH (module:Module {id: $moduleId}) ` +
            `MERGE (role)-[permissions:HAS_PERMISSIONS]->(module) ` +
            `ON CREATE SET permissions.permissions = $permissions ` +
            `ON MATCH SET permissions.permissions = $permissions`,
          params: op.params,
        };
      }
      // deleteEdge
      return {
        query: `MATCH (role:Role {id: $roleId})-[p:HAS_PERMISSIONS]->(module:Module {id: $moduleId}) DELETE p`,
        params: op.params,
      };
    });

    await this.neo4j.executeInTransaction(queries);
  }
}

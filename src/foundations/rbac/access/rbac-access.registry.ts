import { Logger } from "@nestjs/common";
import { mergePermissionValues } from "../dsl/merge-permission-values";
import type { ModuleBlock, PermToken, RbacMatrix } from "../dsl/types";
import { compilePath } from "./compile-path";
import type { RbacRecordAction } from "./rbac-access.constants";

const logger = new Logger("RbacAccess");

const RECORD_ACTIONS: readonly RbacRecordAction[] = ["read", "update", "delete"];

/**
 * The record rule of the app's RBAC matrix, by label: which records of a label a set of roles may read,
 * update or delete. Configured once by `RbacModule.register({ rbac, moduleIds })`.
 *
 * NOT @Injectable: a static registry like `modelRegistry`, read by repositories and `SecurityService`.
 */
export class RbacAccessRegistry {
  private static rbac: RbacMatrix | null = null;
  private static moduleIds: Record<string, string> = {};
  private static readonly ruleCache = new Map<string, true | false | string[]>();
  private static readonly pathActionsCache = new Map<string, ReadonlySet<RbacRecordAction>>();
  private static readonly compiledCache = new Map<string, string | null>();
  private static readonly loggedFailures = new Set<string>();
  private static dependents: Map<string, Set<string>> | null = null;

  /** Sets the matrix and the label → module id map; clears every cache. */
  static configure(params: { rbac: RbacMatrix | null; moduleIds: Record<string, string> }): void {
    RbacAccessRegistry.rbac = params.rbac;
    RbacAccessRegistry.moduleIds = { ...params.moduleIds };
    RbacAccessRegistry.clearCaches();
  }

  /** Test helper: back to no matrix and no map. */
  static reset(): void {
    RbacAccessRegistry.configure({ rbac: null, moduleIds: {} });
  }

  /** True when any module block holds a read, update or delete path. */
  static hasAnyPath(): boolean {
    for (const block of Object.values(RbacAccessRegistry.rbac ?? {})) {
      if (block && RbacAccessRegistry.blockPaths(block).length) return true;
    }
    return false;
  }

  /** The actions other than create for which any entry of the label's module block holds a path. */
  static pathActions(label: string): ReadonlySet<RbacRecordAction> {
    const cached = RbacAccessRegistry.pathActionsCache.get(label);
    if (cached) return cached;
    const block = RbacAccessRegistry.blockOf(label);
    const actions = new Set<RbacRecordAction>(
      block ? RbacAccessRegistry.blockPaths(block).map(({ action }) => action) : [],
    );
    RbacAccessRegistry.pathActionsCache.set(label, actions);
    return actions;
  }

  /** The labels of the map with at least one path action. */
  static pathLabels(): string[] {
    return Object.keys(RbacAccessRegistry.moduleIds).filter((label) => RbacAccessRegistry.pathActions(label).size > 0);
  }

  /**
   * The merged rule of `roleIds` for `action` on `label`: `true` (every record), `false` (none: the
   * request gate's job) or the path alternatives. A label with no module, or whose module is not in the
   * matrix, is `true`. A role id the block does not name contributes nothing.
   */
  static rule(params: {
    label: string;
    action: RbacRecordAction;
    roleIds: readonly string[];
  }): true | false | string[] {
    const { label, action } = params;
    const roleIds = [...new Set(params.roleIds)].sort();
    const key = `${label}|${action}|${roleIds.join(",")}`;
    const cached = RbacAccessRegistry.ruleCache.get(key);
    if (cached !== undefined) return cached;

    const block = RbacAccessRegistry.blockOf(label);
    let result: true | false | string[];
    if (!block) {
      result = true;
    } else {
      const values: (boolean | string)[] = [...RbacAccessRegistry.tokenValues(block.default ?? [], action)];
      for (const roleId of roleIds) {
        if (roleId === "default" || !Object.prototype.hasOwnProperty.call(block, roleId)) continue;
        values.push(...RbacAccessRegistry.tokenValues(block[roleId] ?? [], action));
      }
      const merged = mergePermissionValues(values);
      result = typeof merged === "string" ? merged.split("|") : merged;
    }
    RbacAccessRegistry.ruleCache.set(key, result);
    return result;
  }

  /**
   * One path alternative compiled for `alias` (see `compilePath`), or `null` when it does not compile.
   * A failure is logged once per `label|path`.
   */
  static compiledAlternatives(params: { label: string; path: string; alias: string }): string | null {
    const { label, path, alias } = params;
    const key = `${label}|${path}|${alias}`;
    if (RbacAccessRegistry.compiledCache.has(key)) return RbacAccessRegistry.compiledCache.get(key)!;

    const cypher = compilePath({ label, alias, path })?.cypher ?? null;
    if (cypher === null && !RbacAccessRegistry.loggedFailures.has(`${label}|${path}`)) {
      RbacAccessRegistry.loggedFailures.add(`${label}|${path}`);
      logger.error(`rbac: path "${path}" on ${label} does not compile`);
    }
    RbacAccessRegistry.compiledCache.set(key, cypher);
    return cypher;
  }

  /**
   * The path labels whose compiled path (any action) has a hop of one of `relationshipTypes` with
   * `label` at one end: the cached lists a write of those relationships on `label` can make wrong.
   */
  static dependentPathLabels(params: { label: string; relationshipTypes: readonly string[] }): string[] {
    const dependents = RbacAccessRegistry.dependents ?? RbacAccessRegistry.buildDependents();
    const result = new Set<string>();
    for (const relationshipType of params.relationshipTypes) {
      for (const pathLabel of dependents.get(`${params.label}|${relationshipType}`) ?? []) result.add(pathLabel);
    }
    return [...result].sort();
  }

  /** One line per create path in the matrix: the API never evaluates them. */
  static createPathWarnings(): string[] {
    const warnings: string[] = [];
    for (const [moduleId, block] of Object.entries(RbacAccessRegistry.rbac ?? {})) {
      if (!block) continue;
      const labels = RbacAccessRegistry.labelsOfModule(moduleId);
      const paths = new Set<string>();
      for (const tokens of Object.values(block)) {
        for (const token of tokens ?? []) {
          if (token.action === "create" && typeof token.scope === "string") paths.add(token.scope);
        }
      }
      for (const path of paths) {
        for (const label of labels.length ? labels : [moduleId]) {
          warnings.push(`rbac: create path "${path}" on ${label} is not enforced by the API`);
        }
      }
    }
    return warnings;
  }

  /** Compiles every read/update/delete path once; logs each that does not compile and each create path. */
  static warmUp(log: { error(m: string): void; warn(m: string): void }): void {
    for (const label of RbacAccessRegistry.pathLabels()) {
      for (const path of RbacAccessRegistry.labelPaths(label)) {
        if (!compilePath({ label, alias: "node", path }))
          log.error(`rbac: path "${path}" on ${label} does not compile`);
      }
    }
    for (const warning of RbacAccessRegistry.createPathWarnings()) log.warn(warning);
  }

  private static clearCaches(): void {
    RbacAccessRegistry.ruleCache.clear();
    RbacAccessRegistry.pathActionsCache.clear();
    RbacAccessRegistry.compiledCache.clear();
    RbacAccessRegistry.loggedFailures.clear();
    RbacAccessRegistry.dependents = null;
  }

  private static blockOf(label: string): ModuleBlock | undefined {
    const moduleId = RbacAccessRegistry.moduleIds[label];
    if (!moduleId || !RbacAccessRegistry.rbac) return undefined;
    return RbacAccessRegistry.rbac[moduleId] ?? undefined;
  }

  private static labelsOfModule(moduleId: string): string[] {
    return Object.entries(RbacAccessRegistry.moduleIds)
      .filter(([, id]) => id === moduleId)
      .map(([label]) => label);
  }

  /** Every read/update/delete path token of a block, any entry. */
  private static blockPaths(block: ModuleBlock): { action: RbacRecordAction; scope: string }[] {
    const paths: { action: RbacRecordAction; scope: string }[] = [];
    for (const tokens of Object.values(block)) {
      for (const token of tokens ?? []) {
        if (typeof token.scope === "string" && RECORD_ACTIONS.includes(token.action as RbacRecordAction)) {
          paths.push({ action: token.action as RbacRecordAction, scope: token.scope });
        }
      }
    }
    return paths;
  }

  /** The distinct path alternatives of a label, every record action. */
  private static labelPaths(label: string): string[] {
    const block = RbacAccessRegistry.blockOf(label);
    if (!block) return [];
    const paths = new Set<string>();
    for (const { scope } of RbacAccessRegistry.blockPaths(block)) {
      for (const part of scope.split("|")) {
        const path = part.trim();
        if (path) paths.add(path);
      }
    }
    return [...paths];
  }

  /** The values one entry's tokens give `action`: `true`, a path string, or `false` when it has none. */
  private static tokenValues(tokens: PermToken[], action: RbacRecordAction): (boolean | string)[] {
    const values = tokens.filter((token) => token.action === action).map((token) => token.scope);
    return values.length ? values : [false];
  }

  private static buildDependents(): Map<string, Set<string>> {
    const dependents = new Map<string, Set<string>>();
    const add = (key: string, pathLabel: string) => {
      const labels = dependents.get(key) ?? new Set<string>();
      labels.add(pathLabel);
      dependents.set(key, labels);
    };
    for (const pathLabel of RbacAccessRegistry.pathLabels()) {
      for (const path of RbacAccessRegistry.labelPaths(pathLabel)) {
        for (const hop of compilePath({ label: pathLabel, alias: "node", path })?.hops ?? []) {
          add(`${hop.from}|${hop.relationship}`, pathLabel);
          add(`${hop.to}|${hop.relationship}`, pathLabel);
        }
      }
    }
    RbacAccessRegistry.dependents = dependents;
    return dependents;
  }
}

import { ModuleUserPaths } from "./paths";

export type PermissionMatrix = Record<string, Record<string, Array<{ action: string; scope: true | string }>>>;

/**
 * Every scoped alternative of every grant of `matrix` (an app's compiled `rbac` export) that is neither
 * `id` nor in its module's generated list in `map`, per module id (the map is keyed by module id).
 * A scope string holds alternatives separated by `|`: each is trimmed and empty ones are dropped.
 * Modules with no unknown alternative are left out; each list is deduplicated and sorted.
 */
export function findUnknownPermissionPaths(matrix: PermissionMatrix, map: ModuleUserPaths): Record<string, string[]> {
  const unknown: Record<string, string[]> = {};
  for (const [moduleId, roles] of Object.entries(matrix ?? {})) {
    const known = new Set<string>(["id", ...(map[moduleId] ?? [])]);
    const found = new Set<string>();
    for (const grants of Object.values(roles ?? {})) {
      for (const grant of Array.isArray(grants) ? grants : []) {
        if (typeof grant?.scope !== "string") continue;
        for (const alternative of grant.scope.split("|").map((a) => a.trim())) {
          if (alternative && !known.has(alternative)) found.add(alternative);
        }
      }
    }
    if (found.size) unknown[moduleId] = [...found].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return unknown;
}

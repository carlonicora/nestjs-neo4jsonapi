// define-rbac.ts
import type { RbacMatrix } from "./types";

/**
 * Identity function used to attach typing to an rbac matrix literal.
 *
 * The generic parameter binds the matrix keys to a concrete `MODULE_USER_PATHS`
 * shape. Scoped paths are strings: `generate-rbac-paths --check --permissions`
 * fails on a path the map does not list, and the worker logs such paths at boot.
 *
 * Usage:
 *   export const rbac = defineRbac<typeof MODULE_USER_PATHS>({
 *     [ModuleId.Part]: { default: [perm.read], ... },
 *   });
 */
export function defineRbac<ModuleUserPaths extends Record<string, readonly string[]>>(
  matrix: RbacMatrix<ModuleUserPaths>,
): RbacMatrix<ModuleUserPaths> {
  return matrix;
}

/** CLS key holding the role ids loaded for this request (`string[]`). Not the token's `roles`. */
export const RBAC_ROLES_CLS_KEY = "rbacRoles";

/** CLS key set to `true` inside `SecurityService.runAsSystem`: system work, not a user edit. */
export const RBAC_SYSTEM_CLS_KEY = "rbacSystem";

/** The record actions a path can scope. Create paths are never evaluated by the API. */
export type RbacRecordAction = "read" | "update" | "delete";

/** Why a record-access expression is `true` without a rule: system work, no user, or an existence check. */
export type RbacMarkerKind = "system" | "anonymous" | "existence";

/**
 * The comment that marks a record-access expression in Cypher text: `/*rbac:<label>*\/` or
 * `/*rbac:<label> <kind>*\/`. The dev/test read guard looks for it next to every scoped label.
 */
export function rbacMarker(label: string, kind?: RbacMarkerKind): string {
  return kind ? `/*rbac:${label} ${kind}*/` : `/*rbac:${label}*/`;
}

/**
 * The comment that marks a read deliberately left without the rule (a system read): `/*rbac:exempt <reason>*\/`.
 * Throws when `reason` would close the comment early.
 */
export function rbacExempt(reason: string): string {
  if (reason.includes("*/")) throw new Error(`rbacExempt: the reason must not contain "*/": ${reason}`);
  return `/*rbac:exempt ${reason}*/`;
}

/** Matches every record-access marker; group 1 is the label, group 2 the kind when present. */
export const RBAC_MARKER_PATTERN = /\/\*rbac:([A-Za-z0-9_]+)(?: (system|anonymous|existence))?\*\//g;

/** Matches an exemption marker. */
export const RBAC_EXEMPT_PATTERN = /\/\*rbac:exempt [^*]+\*\//;

/** Reflect metadata key set by `@RbacSafeOverride()` on a repository method that overrides a guarded one. */
export const RBAC_SAFE_OVERRIDE_METADATA = "rbac:safe-override";

/**
 * Starts the default return statement: linked records are not filtered, so the dev/test read guard
 * ignores every node pattern after it.
 */
export const RBAC_LINKED_MARKER = "/*rbac:linked*/";

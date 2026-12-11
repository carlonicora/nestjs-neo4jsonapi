import { mergePermissionValues } from "./merge-permission-values";
import { ACTION_ORDER, Action, PermToken } from "./types";

/**
 * Serialise a PermToken[] to the JSON-string shape stored on
 * `Module.permissions` and `HAS_PERMISSIONS.permissions` edges.
 *
 * Format: a JSON-stringified array of `{ type: Action, value: boolean | string }`
 * in fixed action order (read, create, update, delete).
 *
 * Merge rule within the input (spec §5.2, `mergePermissionValues`): any
 * unconditional `true` wins; else the union of every scoped path's alternatives
 * (split on `|`, trimmed, deduped, sorted, joined with `|`); else `false`.
 */
export function toPermissionsJson(tokens: PermToken[]): string {
  const array = ACTION_ORDER.map((action: Action) => ({
    type: action,
    value: mergePermissionValues(tokens.filter((token) => token.action === action).map((token) => token.scope)),
  }));
  return JSON.stringify(array);
}

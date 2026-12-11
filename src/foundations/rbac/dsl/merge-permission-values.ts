/**
 * Merge the permission values a user holds for one action of one module
 * (the module default plus one value per role) into the single effective value.
 *
 * Rule (spec §5.2): any `true` → `true`; else, if the strings hold at least one
 * alternative, the union of alternatives (split on `|`, trimmed, empties dropped,
 * deduped, sorted, joined with `|`); else the first value (`false` when none).
 *
 * The Cypher twin is `effectivePermissionCypher` in
 * `foundations/module/queries/feature.module.query.ts`; keep both in step.
 */
export function mergePermissionValues(values: ReadonlyArray<boolean | string | null | undefined>): boolean | string {
  if (values.some((value) => value === true)) return true;

  const alternatives = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const part of value.split("|")) {
      const alternative = part.trim();
      if (alternative !== "") alternatives.add(alternative);
    }
  }
  if (alternatives.size > 0) return [...alternatives].sort().join("|");

  return values[0] ?? false;
}

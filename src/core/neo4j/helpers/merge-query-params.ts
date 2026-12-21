import { Logger } from "@nestjs/common";

/**
 * Keys the framework binds on every query: `companyId` / `currentUserId` (initQuery), `term`
 * (find / findByRelated) and `cursor` / `take` (readMany, set after the query is built). A
 * caller's param under one of these names collides with the framework value even before the
 * framework has set it.
 */
export const RESERVED_QUERY_PARAM_KEYS: ReadonlySet<string> = new Set([
  "companyId",
  "currentUserId",
  "term",
  "cursor",
  "take",
]);

const logger = new Logger("mergeQueryParams");

/**
 * What happens when a caller-supplied param collides with a key already bound or reserved by
 * the framework:
 * - `"frameworkWins"`: the caller's value is dropped and an error is logged.
 * - `"callerWins"`: the caller's value replaces the existing one and a warning is logged.
 */
export type QueryParamCollision = "frameworkWins" | "callerWins";

/**
 * Merges caller-supplied params (e.g. an `extraWhere`'s params) into the query parameters.
 * A collision with a key already in `existing` or a reserved framework key (`companyId`,
 * `currentUserId`, `term`, `cursor`, `take`) never throws: it is resolved by `onCollision` and
 * logged.
 *
 * @param existing - The query parameters built so far; left untouched.
 * @param additions - The params to add; `undefined` adds nothing.
 * @param options.source - Names the additions in the log, e.g. "extraWhere".
 * @param options.onCollision - Which value a colliding key keeps.
 * @returns A new object holding both.
 */
export function mergeQueryParams(
  existing: Record<string, unknown>,
  additions: Record<string, unknown> | undefined,
  options: { source: string; onCollision: QueryParamCollision },
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(additions ?? {})) {
    const collides = Object.prototype.hasOwnProperty.call(existing, key) || RESERVED_QUERY_PARAM_KEYS.has(key);
    if (collides && options.onCollision === "frameworkWins") {
      logger.error(
        `${options.source} param "${key}" collides with a query parameter bound by the framework; the caller's value is ignored`,
      );
      continue;
    }
    if (collides) {
      logger.warn(
        `${options.source} param "${key}" collides with a query parameter bound by the framework; the caller's value replaces it`,
      );
    }
    merged[key] = value;
  }
  return merged;
}

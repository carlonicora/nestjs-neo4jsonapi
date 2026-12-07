import { CatalogScope, CatalogScopeHop } from "../interfaces/graph.catalog.interface";

/**
 * `(alias)-[:REL]->(:Label)…-[:REL]->(:Root { id: $<paramName> })`
 *
 * The single place a scope chain becomes Cypher. Both consumers — `ScopeGuard`
 * (post-filtering records an agent already read) and `ScopePredicateService`
 * (pre-filtering retrieval before it reads anything) — build their patterns
 * here, so "is this node inside the run's scope root" cannot drift between
 * the two. `buildScopeExists` ORs the paths of a multi-path scope.
 */

/** Every path of a scope: `path` first, then each of `alternativePaths`. */
export const scopePaths = (scope: CatalogScope): CatalogScopeHop[][] => [scope.path, ...(scope.alternativePaths ?? [])];

export const buildScopePattern = (params: {
  scope: CatalogScope;
  /** The path to walk; `scope.path` when absent. Pass one of `scopePaths(scope)`. */
  path?: CatalogScopeHop[];
  alias: string;
  /** Pins the root to a known id: `(:Root { id: $<paramName> })`. */
  paramName?: string;
  /**
   * Binds the root to a variable instead of pinning it: `(<rootAlias>:Root)`.
   * For the inverse question — "which root is this node under?" — where the id
   * is the answer rather than the input. Ignored when `paramName` is given.
   */
  rootAlias?: string;
}): string => {
  const path = params.path ?? params.scope.path;
  let pattern = `(${params.alias})`;
  path.forEach((hop, index) => {
    const isLast = index === path.length - 1;
    const root = params.paramName
      ? `(:${hop.targetLabel} { id: $${params.paramName} })`
      : `(${params.rootAlias ?? "scopeRoot"}:${hop.targetLabel})`;
    const node = isLast ? root : `(:${hop.targetLabel})`;
    pattern += hop.cypherDirection === "out" ? `-[:${hop.cypherLabel}]->${node}` : `<-[:${hop.cypherLabel}]-${node}`;
  });
  return pattern;
};

/**
 * "Is `alias` under the root `$<paramName>`" as one boolean expression.
 * One path: `EXISTS { MATCH <pattern> }`. Several: one EXISTS per path, ORed
 * and wrapped in parentheses so it composes with a surrounding `AND`.
 */
export const buildScopeExists = (params: { scope: CatalogScope; alias: string; paramName: string }): string => {
  const clauses = scopePaths(params.scope).map(
    (path) =>
      `EXISTS { MATCH ${buildScopePattern({ scope: params.scope, path, alias: params.alias, paramName: params.paramName })} }`,
  );
  return clauses.length === 1 ? clauses[0] : `(${clauses.join(" OR ")})`;
};

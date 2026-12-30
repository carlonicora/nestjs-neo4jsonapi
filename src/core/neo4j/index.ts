/**
 * Neo4j Module
 *
 * Provides Neo4j graph database services including query building, entity mapping,
 * and relationship management.
 */

export * from "./neo4j.module";
export * from "./services/neo4j.service";
export * from "./services/cypher.service";
export { TokenResolverService, type DynamicTokenResult } from "./services/token-resolver.service";
export { EntityFactory } from "./factories/entity.factory";
export { orderBy } from "./queries/order.by";
export { buildFulltextTerm, escapeLuceneTerm } from "./helpers/build-fulltext-term";
export { buildFilterClauses, type BuildFilterClausesResult } from "./helpers/build-filter-clauses";
export { buildListFilterCondition } from "./helpers/build-list-filter";
export { buildListSortExpressions } from "./helpers/build-list-sort";
export { mergeQueryParams } from "./helpers/merge-query-params";
export { buildListOrderByClause, buildOrderByClause, codeOrderBy, type CodeOrderBy } from "./helpers/build-order-by";
export { parseJsonApiSort } from "./helpers/parse-jsonapi-sort";
export { buildDescriptorMatch } from "./helpers/build-default-match";
export { updateRelationshipQuery } from "./queries/update.relationship";

// Abstracts
export * from "./abstracts";

// Types (filter & sort criteria)
export * from "./types";

// Re-export ModelRegistry from common
export { ModelRegistry, modelRegistry } from "../../common/registries/registry";

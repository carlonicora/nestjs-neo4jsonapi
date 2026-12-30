import type { ListPathStep, ListSortRule, ListSortRules } from "../types/list.query";
import { assertIdentifier, buildListPathPattern } from "./build-list-filter";
import { codeOrderBy, type CodeOrderBy } from "./build-order-by";

/** A rank value stands in the Cypher text between quotes, so it may hold nothing that ends them. */
const RANK_VALUE = /^[A-Za-z0-9_-]+$/;

/**
 * The ORDER BY keys of a list that declares sort rules, for `buildListOrderByClause`'s
 * `expressions`: one per sortable field and one per rule, a rule winning over a field of the same
 * name.
 *
 * Each key is `<x> IS NULL, <x>`. The direction is appended after it and so reaches only the last
 * part: records without a value stay last in both directions. No key holds a `{`, because the
 * count query strips the ORDER BY only up to one.
 *
 * @param input.sortableFields - The descriptor's `sortable` fields, name → descriptor type.
 */
export function buildListSortExpressions(input: {
  nodeAlias: string;
  rules: ListSortRules;
  sortableFields: Readonly<Record<string, string>>;
}): Record<string, CodeOrderBy> {
  assertIdentifier(input.nodeAlias);

  const expressions: Record<string, CodeOrderBy> = {};
  for (const [field, type] of Object.entries(input.sortableFields)) {
    expressions[field] = emptyLast(ownFieldKey(input.nodeAlias, field, type));
  }
  for (const [name, rule] of Object.entries(input.rules)) {
    expressions[name] = emptyLast(ruleKey(input.nodeAlias, rule));
  }
  return expressions;
}

function emptyLast(key: string): CodeOrderBy {
  return codeOrderBy(`${key} IS NULL, ${key}`);
}

function ownFieldKey(alias: string, field: string, type: string): string {
  assertIdentifier(field);
  const property = `${alias}.${field}`;
  if (type !== "string") return property;
  return `CASE WHEN ${property} IS NULL OR ${property} = '' THEN null ELSE toLower(${property}) END`;
}

function ruleKey(alias: string, rule: ListSortRule): string {
  switch (rule.kind) {
    case "related":
      return relatedTextKey(alias, rule.path, rule.property);
    case "firstRelated": {
      if (!rule.paths.length) throw new Error(`A firstRelated sort rule needs paths: ${rule.property}`);
      const keys = rule.paths.map((path) => relatedTextKey(alias, path, rule.property));
      return keys.length === 1 ? keys[0] : `coalesce(${keys.join(", ")})`;
    }
    case "edge":
      return edgeKey(alias, rule);
    case "relatedKeys":
      return relatedKeysKey(alias, rule);
    case "rank": {
      assertIdentifier(rule.field);
      if (!rule.values.length) throw new Error(`A rank sort rule needs values: ${rule.field}`);
      const ranks = rule.values.map((value, index) => {
        if (!RANK_VALUE.test(value)) throw new Error(`Invalid value in a rank sort rule: ${value}`);
        return `WHEN '${value}' THEN ${index}`;
      });
      return `CASE ${alias}.${rule.field} ${ranks.join(" ")} ELSE null END`;
    }
    case "boolean": {
      assertIdentifier(rule.field);
      return `CASE WHEN coalesce(${alias}.${rule.field}, ${rule.empty}) = ${rule.first} THEN 0 ELSE 1 END`;
    }
    default: {
      const unhandled: never = rule;
      throw new Error(`Unknown kind of list sort rule: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** The lower-case text `property` of the record at the end of `path`; null without one. */
function relatedTextKey(alias: string, path: readonly ListPathStep[], property: string): string {
  assertIdentifier(property);
  const pattern = buildListPathPattern({ nodeAlias: alias, path, target: "listSortNode" });
  const value = `listSortNode.${property}`;
  return `head([${pattern} WHERE ${value} <> '' | toLower(${value})])`;
}

function edgeKey(alias: string, rule: Extract<ListSortRule, { kind: "edge" }>): string {
  assertIdentifier(rule.property);
  const pattern = buildListPathPattern({
    nodeAlias: alias,
    path: rule.path,
    target: rule.relatedBy ? "listSortNode" : "",
    edge: "listSortEdge",
  });
  // `findByRelated` binds $relatedIds to the record the list is shown for.
  const onlyRelated = rule.relatedBy ? "listSortNode.id IN $relatedIds AND " : "";
  const value = `listSortEdge.${rule.property}`;
  return rule.type === "number"
    ? `head([${pattern} WHERE ${onlyRelated}${value} IS NOT NULL | ${value}])`
    : `head([${pattern} WHERE ${onlyRelated}${value} <> '' | toLower(${value})])`;
}

function relatedKeysKey(alias: string, rule: Extract<ListSortRule, { kind: "relatedKeys" }>): string {
  if (rule.keys[0]?.type !== "string") throw new Error("A relatedKeys sort rule needs a text as its first key");
  const names = rule.path.map((_step, index) => `listSortNode${index}`);
  const pattern = buildListPathPattern({ nodeAlias: alias, path: rule.path, target: names });
  const property = (key: (typeof rule.keys)[number]): string => {
    assertIdentifier(key.property);
    if (names[key.step] === undefined) throw new Error(`A relatedKeys step is outside the path: ${key.step}`);
    return `${names[key.step]}.${key.property}`;
  };
  const values = rule.keys.map((key) => {
    if (key.type === "string") return `toLower(${property(key)})`;
    return key.type === "boolean" ? `coalesce(${property(key)}, false)` : property(key);
  });
  return `head([${pattern} WHERE ${property(rule.keys[0])} <> '' | [${values.join(", ")}]])`;
}

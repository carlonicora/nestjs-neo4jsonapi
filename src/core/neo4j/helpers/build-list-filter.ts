import { BadRequestException } from "@nestjs/common";
import type { ExtraWhereCondition } from "../types/filter.criterion";
import type { ListFilterDefinition, ListFilterDefinitions, ListPathStep } from "../types/list.query";
import { temporalFilterValueError } from "./build-filter-clauses";

const VALID_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/;
const FLAT_KEY = /^filter\[([^[\]]+)\]$/;

/** The most ids one record filter may name. */
const MAX_RECORD_IDS = 50;

/** Every node stores these as datetimes, whether or not the descriptor lists them. */
const ALWAYS_DATETIME: readonly string[] = ["createdAt", "updatedAt"];

/**
 * The WHERE condition for the `filter[<name>]=<value>[,<value>…]` keys of a list request, or
 * `undefined` when the request sets no filter. A record must match every filter sent.
 *
 * Anything the declarations do not accept (an unknown name, an unknown or empty value, a repeated
 * or malformed key) throws `BadRequestException("Invalid filter")`. A mistake in a declaration
 * (a bad identifier, a period on a field that holds no date) throws a plain `Error`.
 *
 * The clause is built only from the declarations; every request value is a `listFilter_*` parameter.
 *
 * @param input.query - The request's query object, with flat (`"filter[status]"`) or nested keys.
 * @param input.fieldTypes - Field name → descriptor type, which decides how a period is compared.
 */
export function buildListFilterCondition(input: {
  definitions: ListFilterDefinitions;
  query: unknown;
  nodeAlias: string;
  fieldTypes: Readonly<Record<string, string>>;
}): ExtraWhereCondition | undefined {
  assertIdentifier(input.nodeAlias);

  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  for (const [name, value] of readFilterParams(input.query)) {
    if (!Object.prototype.hasOwnProperty.call(input.definitions, name)) throw invalidFilter();
    assertIdentifier(name);
    const condition = buildCondition({
      name,
      definition: input.definitions[name],
      values: readValues(value),
      alias: input.nodeAlias,
      fieldTypes: input.fieldTypes,
    });
    if (!condition) continue;
    clauses.push(condition.clause);
    Object.assign(params, condition.params);
  }

  return clauses.length ? { clause: clauses.join(" AND "), params } : undefined;
}

/**
 * The pattern from `nodeAlias` along `path`, naming only the last node `target`:
 * `(gr)-[:RECEIVES]->(:PurchaseOrder)-[:ORDERED_FROM]->(target:Account)`.
 *
 * @param input.target - The name of the last node, or one name per step. "" leaves a node unnamed.
 * @param input.edge - The name of the relationship, for a path of one step.
 */
export function buildListPathPattern(input: {
  nodeAlias: string;
  path: readonly ListPathStep[];
  target: string | readonly string[];
  edge?: string;
}): string {
  if (!input.path.length) throw new Error("A list path needs at least one step");
  const { target, edge = "" } = input;
  const nodeName = (index: number): string => {
    if (typeof target !== "string") return target[index];
    return index === input.path.length - 1 ? target : "";
  };
  const steps = input.path.map((step, index) => {
    assertIdentifier(step.relationship);
    assertIdentifier(step.label);
    const node = `(${nodeName(index)}:${step.label})`;
    const relationship = `[${edge}:${step.relationship}]`;
    return step.direction === "in" ? `<-${relationship}-${node}` : `-${relationship}->${node}`;
  });
  return `(${input.nodeAlias})${steps.join("")}`;
}

/** Throws a plain `Error` unless `value`, written in code, can stand in Cypher text as a name. */
export function assertIdentifier(value: string): void {
  if (!VALID_IDENTIFIER.test(value)) throw new Error(`Invalid identifier in a list declaration: ${value}`);
}

/**
 * The raw value of each filter in the request. The keys are read by hand because `qs` silently
 * drops names such as `constructor`, which must be refused like any other unknown name.
 */
function readFilterParams(query: unknown): Map<string, unknown> {
  const found = new Map<string, unknown>();
  if (typeof query !== "object" || query === null) return found;

  const add = (name: string, value: unknown): void => {
    if (found.has(name)) throw invalidFilter();
    found.set(name, value);
  };

  for (const [key, value] of Object.entries(query)) {
    if (key === "filter") {
      if (value === undefined) continue;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidFilter();
      for (const [name, nested] of Object.entries(value)) add(name, nested);
    } else if (key.startsWith("filter[")) {
      const match = FLAT_KEY.exec(key);
      if (!match) throw invalidFilter();
      add(match[1], value);
    }
  }
  return found;
}

function readValues(value: unknown): string[] {
  if (typeof value !== "string") throw invalidFilter();
  const values = value.split(",");
  if (values.some((item) => item === "")) throw invalidFilter();
  return values;
}

function buildCondition(input: {
  name: string;
  definition: ListFilterDefinition;
  values: string[];
  alias: string;
  fieldTypes: Readonly<Record<string, string>>;
}): ExtraWhereCondition | undefined {
  const { definition, values, alias } = input;
  const param = `listFilter_${input.name}`;

  switch (definition.kind) {
    case "values": {
      assertIdentifier(definition.field);
      if (values.some((value) => !definition.values.includes(value))) throw invalidFilter();
      return { clause: `${alias}.${definition.field} IN $${param}`, params: { [param]: [...new Set(values)] } };
    }
    case "boolean": {
      assertIdentifier(definition.field);
      if (values.some((value) => value !== "true" && value !== "false")) throw invalidFilter();
      if (new Set(values).size > 1) return undefined;
      const property = `${alias}.${definition.field}`;
      const value = definition.empty === undefined ? property : `coalesce(${property}, ${definition.empty})`;
      return { clause: `${value} = $${param}`, params: { [param]: values[0] === "true" } };
    }
    case "record": {
      const pattern = buildListPathPattern({ nodeAlias: alias, path: definition.path, target: "listFilterNode" });
      if (values.length > MAX_RECORD_IDS || values.some((value) => !RECORD_ID.test(value))) throw invalidFilter();
      return {
        clause: `EXISTS { MATCH ${pattern} WHERE listFilterNode.id IN $${param} }`,
        params: { [param]: [...new Set(values)] },
      };
    }
    case "period":
      return buildPeriodCondition({ definition, values, alias, param, fieldTypes: input.fieldTypes });
    case "condition": {
      if (values.length !== 1 || !Object.prototype.hasOwnProperty.call(definition.conditions, values[0])) {
        throw invalidFilter();
      }
      return { clause: `(${definition.conditions[values[0]](alias)})`, params: {} };
    }
    default: {
      const unhandled: never = definition;
      throw new Error(`Unknown kind of list filter: ${JSON.stringify(unhandled)}`);
    }
  }
}

function buildPeriodCondition(input: {
  definition: Extract<ListFilterDefinition, { kind: "period" }>;
  values: string[];
  alias: string;
  param: string;
  fieldTypes: Readonly<Record<string, string>>;
}): ExtraWhereCondition {
  const { definition, values, alias, param } = input;

  const bounds = (field: string) => periodBounds({ alias, field, param, fieldTypes: input.fieldTypes });
  let clause: string;
  if ("field" in definition) {
    const { from, to } = bounds(definition.field);
    clause = `${from} AND ${to}`;
  } else {
    // Overlap of the period with [start, end]. The ORs also cover a record with one date (it lasts
    // that day) and reversed dates; with no date every comparison is null, so the record is hidden.
    const start = bounds(definition.start);
    const end = bounds(definition.end);
    clause = `(${start.to} OR ${end.to}) AND (${start.from} OR ${end.from})`;
  }

  if (values.length !== 2 || !values.every(isCalendarDay) || values[1] < values[0]) throw invalidFilter();
  return { clause, params: { [`${param}_from`]: values[0], [`${param}_to`]: values[1] } };
}

/** "On or after the first day" and "on or before the last day", for one field. */
function periodBounds(input: {
  alias: string;
  field: string;
  param: string;
  fieldTypes: Readonly<Record<string, string>>;
}): { from: string; to: string } {
  assertIdentifier(input.field);
  const property = `${input.alias}.${input.field}`;
  const from = `$${input.param}_from`;
  const to = `$${input.param}_to`;

  switch (fieldType(input.fieldTypes, input.field)) {
    case "date":
      return { from: `${property} >= date(${from})`, to: `${property} <= date(${to})` };
    case "datetime":
      return {
        from: `${property} >= datetime(${from} + 'T00:00:00Z')`,
        to: `${property} < datetime(${to} + 'T00:00:00Z') + duration({days: 1})`,
      };
    default:
      throw new Error(`A period filter needs a date or datetime field: ${input.field}`);
  }
}

function fieldType(fieldTypes: Readonly<Record<string, string>>, field: string): string | undefined {
  if (ALWAYS_DATETIME.includes(field)) return "datetime";
  return Object.prototype.hasOwnProperty.call(fieldTypes, field) ? fieldTypes[field] : undefined;
}

function isCalendarDay(value: string): boolean {
  return (
    CALENDAR_DAY.test(value) && !temporalFilterValueError({ field: "listFilterDay", type: "date", op: "eq", value })
  );
}

function invalidFilter(): BadRequestException {
  return new BadRequestException("Invalid filter");
}

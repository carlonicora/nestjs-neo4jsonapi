import { BadRequestException } from "@nestjs/common";
import type { CypherType } from "../../../common/interfaces/entity.schema.interface";
import { FilterCriterion, FilterOperator } from "../types/filter.criterion";

const VALID_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const COMPARISON_OP: Partial<Record<FilterOperator, string>> = {
  eq: "=",
  ne: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

/**
 * Base fields every node carries as a native Neo4j datetime, whether or not the descriptor
 * lists them. They win over the descriptor's field map.
 */
const BASE_FIELD_TYPES: Readonly<Record<string, CypherType>> = {
  createdAt: "datetime",
  updatedAt: "datetime",
};

/**
 * How a bound value is cast before it is compared with a property stored as a native Neo4j
 * temporal; comparing a temporal property with a plain string never matches. The argument is
 * always a parameter reference or a list-comprehension variable, never a value. Keyed by
 * string so the lookup works for any descriptor type name.
 */
const TEMPORAL_CASTS: Readonly<Record<string, (expr: string) => string>> = {
  date: (expr) => `date(left(${expr}, 10))`,
  datetime: (expr) => `datetime(${expr})`,
  time: (expr) => `localtime(${expr})`,
};

function castFor(fieldTypes: Readonly<Record<string, string>>, field: string): ((expr: string) => string) | undefined {
  if (!Object.prototype.hasOwnProperty.call(fieldTypes, field)) return undefined;
  const type = fieldTypes[field];
  return Object.prototype.hasOwnProperty.call(TEMPORAL_CASTS, type) ? TEMPORAL_CASTS[type] : undefined;
}

/** What each temporal cast accepts, as named in the error a malformed value gets. */
const TEMPORAL_FORMATS: Readonly<Record<string, string>> = {
  date: 'a date as YYYY-MM-DD, for example "2024-01-15" (anything after the 10th character is ignored)',
  datetime:
    'an ISO 8601 datetime: YYYY-MM-DD, or YYYY-MM-DDTHH:MM[:SS[.fff]] with an optional Z or offset (+HH, +HHMM or +HH:MM, at most 18 hours), for example "2024-01-15T10:30:00Z"',
  time: 'a time as HH:MM[:SS[.fff]] with no offset, for example "14:30"',
};

const DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})/;
const DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2})(?::?(\d{2}))?)?)?$/;
const TIME = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/;

function isCalendarDate(year: string, month: string, day: string): boolean {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= daysInMonth;
}

function isClock(hour: string, minute: string, second: string | undefined): boolean {
  return Number(hour) <= 23 && Number(minute) <= 59 && (second === undefined || Number(second) <= 59);
}

/** True when `value` is a string the cast for `type` accepts (see TEMPORAL_CASTS). */
function isValidTemporal(type: string, value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (type === "date") {
    const m = DATE_PREFIX.exec(value);
    return !!m && isCalendarDate(m[1], m[2], m[3]);
  }
  if (type === "datetime") {
    const m = DATETIME.exec(value);
    if (!m || !isCalendarDate(m[1], m[2], m[3])) return false;
    if (m[4] !== undefined && !isClock(m[4], m[5], m[6])) return false;
    if (m[8] !== undefined) {
      const offsetHours = Number(m[8]);
      const offsetMinutes = Number(m[9] ?? 0);
      if (offsetMinutes > 59 || offsetHours * 60 + offsetMinutes > 18 * 60) return false;
    }
    return true;
  }
  if (type === "time") {
    const m = TIME.exec(value);
    return !!m && isClock(m[1], m[2], m[3]);
  }
  return true;
}

/**
 * The error for a filter value the temporal cast of its field cannot read, or `undefined`
 * when the value is fine or the field is not a date / datetime / time. `createdAt` and
 * `updatedAt` are always datetime, as in `buildFilterClauses`. A value Neo4j cannot cast
 * makes the whole query fail, so it is refused before it reaches Cypher. An "in" value is
 * checked element by element; a missing value and the operators that bind no cast value
 * (`like`, `isNull`, `isNotNull`) are not checked.
 */
export function temporalFilterValueError(input: {
  field: string;
  /** The field's descriptor type. */
  type: string | undefined;
  op: string;
  value: unknown;
}): string | undefined {
  const type = Object.prototype.hasOwnProperty.call(BASE_FIELD_TYPES, input.field)
    ? BASE_FIELD_TYPES[input.field]
    : input.type;
  if (!type || !Object.prototype.hasOwnProperty.call(TEMPORAL_FORMATS, type)) return undefined;
  if (input.op === "like" || input.op === "isNull" || input.op === "isNotNull") return undefined;
  if (input.value === undefined || input.value === null) return undefined;

  const expected = TEMPORAL_FORMATS[type];
  if (input.op === "in") {
    if (!Array.isArray(input.value)) {
      return `Invalid filter value ${JSON.stringify(input.value)} for ${type} field "${input.field}": operator "in" expects a list. Each element must be ${expected}.`;
    }
    const badIndex = input.value.findIndex((element) => !isValidTemporal(type, element));
    return badIndex === -1
      ? undefined
      : `Invalid filter value ${JSON.stringify(input.value[badIndex]) ?? "undefined"} in the list for ${type} field "${input.field}". Each element must be ${expected}.`;
  }
  return isValidTemporal(type, input.value)
    ? undefined
    : `Invalid filter value ${JSON.stringify(input.value)} for ${type} field "${input.field}". Expected ${expected}.`;
}

export interface BuildFilterClausesResult {
  clause: string;
  params: Record<string, unknown>;
}

export function buildFilterClauses(input: {
  nodeAlias: string;
  filters: FilterCriterion[];
  paramPrefix: string;
  /** Field name → descriptor type. A "date" / "datetime" / "time" field has its bound value cast. */
  fieldTypes?: Readonly<Record<string, CypherType>>;
}): BuildFilterClausesResult {
  if (!VALID_IDENTIFIER.test(input.nodeAlias)) {
    throw new Error(`Invalid nodeAlias identifier: ${input.nodeAlias}`);
  }
  if (!VALID_IDENTIFIER.test(input.paramPrefix)) {
    throw new Error(`Invalid paramPrefix: ${input.paramPrefix}`);
  }

  const fragments: string[] = [];
  const params: Record<string, unknown> = {};
  const fieldTypes: Readonly<Record<string, string>> = { ...(input.fieldTypes ?? {}), ...BASE_FIELD_TYPES };

  input.filters.forEach((criterion, index) => {
    if (!VALID_IDENTIFIER.test(criterion.field)) {
      throw new Error(`Invalid field identifier: ${criterion.field}`);
    }
    const paramKey = `${input.paramPrefix}_${index}`;
    const lhs = `${input.nodeAlias}.${criterion.field}`;
    const cast = castFor(fieldTypes, criterion.field);
    if (cast) {
      const valueError = temporalFilterValueError({
        field: criterion.field,
        type: fieldTypes[criterion.field],
        op: criterion.op,
        value: criterion.value,
      });
      if (valueError) throw new BadRequestException(valueError);
    }

    switch (criterion.op) {
      case "eq":
      case "ne":
      case "gt":
      case "gte":
      case "lt":
      case "lte": {
        const rhs = cast ? cast(`$${paramKey}`) : `$${paramKey}`;
        fragments.push(`${lhs} ${COMPARISON_OP[criterion.op]} ${rhs}`);
        params[paramKey] = criterion.value;
        break;
      }
      case "in": {
        fragments.push(cast ? `${lhs} IN [x IN $${paramKey} | ${cast("x")}]` : `${lhs} IN $${paramKey}`);
        params[paramKey] = criterion.value;
        break;
      }
      case "like": {
        fragments.push(`toLower(${lhs}) CONTAINS toLower($${paramKey})`);
        params[paramKey] = criterion.value;
        break;
      }
      case "isNull": {
        fragments.push(`${lhs} IS NULL`);
        break;
      }
      case "isNotNull": {
        fragments.push(`${lhs} IS NOT NULL`);
        break;
      }
      default: {
        throw new Error(`Unsupported operator: ${String((criterion as FilterCriterion).op)}`);
      }
    }
  });

  if (!fragments.length) return { clause: "", params };
  return {
    clause: fragments.join(" AND "),
    params,
  };
}

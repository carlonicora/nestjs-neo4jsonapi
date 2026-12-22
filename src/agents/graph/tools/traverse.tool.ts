import { Injectable } from "@nestjs/common";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { describeGate, ToolFactory, ToolCallRecord, UserContext, withFirstUseSchema } from "./tool.factory";
import { ToolFieldFormatterService } from "../services/field-formatting";
import { materialiseBridge } from "../services/materialise-bridge";
import { GraphCatalogService } from "../services/graph.catalog.service";
import { CatalogEntity, CatalogField, CatalogRelationship } from "../interfaces/graph.catalog.interface";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { ScopeGuard } from "../services/scope.guard";
import { RelatedEdgesService } from "../services/related-edges.service";
import type {
  ExternalEntitySource,
  ExternalFilterCapability,
} from "../../../common/interfaces/external.entity.source.interface";
import { answersRelatedIds } from "../../../common/interfaces/external.entity.source.interface";
import { allowedFilterOperators, serviceFilterCapabilities } from "../services/filter-operators";
import { renderEntitySchema } from "./describe-entity.tool";
import { temporalFilterValueError } from "../../../core/neo4j/helpers/build-filter-clauses";
import { filterFieldsMessage } from "./filter-fields.message";

// Moved to services/filter-operators; re-exported so existing imports keep working.
export { TYPE_TO_OP_ALLOWED, serviceFilterCapabilities, allowedFilterOperators } from "../services/filter-operators";

/** Every filter operator the graph tools accept, in the order they are advertised. */
export const FILTER_OPERATORS = ["eq", "ne", "in", "like", "gt", "gte", "lt", "lte", "isNull", "isNotNull"] as const;
export type FilterOperator = (typeof FILTER_OPERATORS)[number];

const FilterOpEnum = z.enum(FILTER_OPERATORS);

/**
 * The error for an operator a field does not accept, or `undefined` when it
 * accepts it. The allowed list named is the one that decided: the source's
 * capabilities when declared, the type table otherwise.
 */
export function filterOperatorError(params: {
  field: CatalogField;
  op: string;
  entityType: string;
  capabilities: ExternalFilterCapability[] | undefined;
}): string | undefined {
  const { field, op, entityType, capabilities } = params;
  const allowed = allowedFilterOperators(field, capabilities);
  if (allowed.includes(op)) return undefined;
  if (capabilities) {
    const filterable = capabilities.filter((c) => c.operators.length).map((c) => c.field);
    return allowed.length
      ? `Operator "${op}" is not valid for field "${field.name}" on ${entityType}. The source supports only: [${allowed.join(", ")}].`
      : `Field "${field.name}" cannot be filtered on ${entityType}: the source supports no operator on it. Filterable fields on ${entityType}: [${filterable.join(", ") || "none"}].`;
  }
  return `Operator "${op}" is not valid for field "${field.name}" of type ${field.type}. Allowed operators: [${allowed.join(", ")}].`;
}

const FILTER_VALUE_JSON_SCHEMA = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    { type: "array", items: { type: "string" } },
    { type: "array", items: { type: "number" } },
  ],
};

/** Operator-map value of the map form: { "<op>": <value> }, e.g. { "gte": 2023 }. */
const FILTER_OPERATOR_MAP_JSON_SCHEMA = {
  type: "object",
  description: 'One entry per operator: { "<op>": <value> }. For "isNull" and "isNotNull" the value is true.',
  propertyNames: { enum: [...FILTER_OPERATORS] },
  additionalProperties: { anyOf: [FILTER_VALUE_JSON_SCHEMA, { type: "null" }] },
  minProperties: 1,
};

/**
 * JSON Schema of `filters` on the MCP wire. The Zod input schemas accept `any`
 * (coerceFilters owns the contract), so without this the client sees `{}` and
 * cannot know the shape.
 */
export const filtersJsonSchema: Record<string, unknown> = {
  description:
    'Filters. Either an array of { field, op, value } or the map form { "<field>": <value> }, where a scalar value means "eq", an array value means "in" and an object of operators ({ "<op>": <value> }) applies each of them. Use "like" for a substring match.',
  oneOf: [
    {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: { type: "string", description: "Field name from describe_entity." },
          op: { type: "string", enum: [...FILTER_OPERATORS] },
          value: {
            ...FILTER_VALUE_JSON_SCHEMA,
            description: 'Omitted for "isNull" and "isNotNull"; an array for "in".',
          },
        },
        required: ["field", "op"],
        additionalProperties: false,
      },
    },
    {
      type: "object",
      description:
        'Map form: { "<field>": <value> }. A scalar means "eq", an array means "in"; an object of operators ({ "<field>": { "<op>": <value> } }) applies each operator to the field.',
      additionalProperties: { anyOf: [FILTER_VALUE_JSON_SCHEMA, FILTER_OPERATOR_MAP_JSON_SCHEMA] },
    },
  ],
};

/**
 * What the model reads on the `filters` argument of search_entities and
 * traverse. Without it the argument is untyped and the model has to guess the
 * shape. No curly brace: a description may be rendered through a prompt
 * templater.
 */
export const FILTERS_ARGUMENT_DESCRIPTION =
  "Conditions on the fields of the listed records. A JSON array with one object per condition, each holding three keys: field (a filterable field of the listed type), op (one of the operators that field accepts) and value. Leave value out for isNull and isNotNull; give an array for in. like matches a substring: pass the bare text, with no wildcard characters. A plain object keyed by field name is accepted too: a scalar value means eq, an array value means in.";

/** What the model reads on the `sort` argument of search_entities and traverse. No curly brace, like the filters one. */
export const SORT_ARGUMENT_DESCRIPTION =
  "Order of the listed records. A JSON array with one object per sort key, each holding two keys: field (a sortable field of the listed type) and direction (asc or desc, asc when left out).";

/** The sort directions, matched case-insensitively ("DESC" is "desc"). */
export const SORT_DIRECTIONS = ["asc", "desc"] as const;

const SORT_ITEM_JSON_SCHEMA = {
  type: "object",
  properties: {
    field: { type: "string", description: "Sortable field name from describe_entity." },
    direction: { type: "string", enum: [...SORT_DIRECTIONS], description: 'Default "asc".' },
  },
  required: ["field"],
  additionalProperties: false,
};

const SORT_STRING_JSON_SCHEMA = {
  type: "string",
  description: '"field", "field asc" or "field desc".',
  pattern: "^\\s*\\S+(\\s+([aA][sS][cC]|[dD][eE][sS][cC]))?\\s*$",
};

const SORT_MAP_JSON_SCHEMA = {
  type: "object",
  description: 'Map form: { "<field>": "asc" | "desc" }.',
  additionalProperties: { type: "string", enum: [...SORT_DIRECTIONS] },
  minProperties: 1,
};

/**
 * JSON Schema of `sort` on the MCP wire: exactly the shapes coerceSort accepts
 * ({ field, direction } items, "field desc" strings or the map form), as an
 * array or a single item.
 */
export const sortJsonSchema: Record<string, unknown> = {
  description:
    'Sort. An array of { field, direction } (direction "asc" | "desc"), of "field desc" strings or of map-form objects { "<field>": "asc" | "desc" }; a single item is accepted too.',
  oneOf: [
    { type: "array", items: { anyOf: [SORT_ITEM_JSON_SCHEMA, SORT_STRING_JSON_SCHEMA, SORT_MAP_JSON_SCHEMA] } },
    SORT_ITEM_JSON_SCHEMA,
    SORT_STRING_JSON_SCHEMA,
    SORT_MAP_JSON_SCHEMA,
  ],
};

// Schemas accept `any` at the input boundary because small models emit many
// non-canonical shapes for filters and sort — single-object-instead-of-array,
// map-style `{field: "asc"}`, nested arrays. We coerce everything to the
// canonical array of `{field, direction}` / `{field, op, value}` in code.
// `.strict()` like searchEntitiesInputSchema: an unknown key (`filter` for
// `filters`) is a validation error, never a silently ignored parameter.
const inputSchema = z
  .object({
    fromType: z.string(),
    fromId: z.string(),
    relationship: z.string().describe("Traversal name from the graph map."),
    filters: z.any().optional().describe(FILTERS_ARGUMENT_DESCRIPTION),
    sort: z.any().optional().describe(SORT_ARGUMENT_DESCRIPTION),
    limit: z.number().int().optional(),
  })
  .strict();

export { inputSchema as traverseInputSchema };

export interface NormalisedSort {
  field: string;
  direction: "asc" | "desc";
}
export type NormalisedFilterValue = string | number | boolean | string[] | number[];
export interface NormalisedFilter {
  field: string;
  op: z.infer<typeof FilterOpEnum>;
  value?: NormalisedFilterValue;
}

function coerceFilterValue(v: unknown): NormalisedFilterValue | undefined {
  if (v == null) return undefined;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) {
    if (v.every((x) => typeof x === "string")) return v as string[];
    if (v.every((x) => typeof x === "number")) return v as number[];
  }
  return undefined;
}

export type SortCoercionResult = { sort: NormalisedSort[] } | { error: string };

const CANONICAL_SORT_SHAPE =
  'Use an array of { field, direction } with direction asc | desc (for example [{ "field": "decisionDate", "direction": "desc" }]), "field desc" strings, or the map form { "<field>": "asc" | "desc" }.';

function invalidSortShape(item: unknown): { error: string } {
  return { error: `Sort ${JSON.stringify(item)} is not valid. ${CANONICAL_SORT_SHAPE}` };
}

function invalidSortDirection(direction: unknown): { error: string } {
  return { error: `Sort direction ${JSON.stringify(direction)} is not valid. Allowed: asc | desc.` };
}

/** "asc" / "desc" in any case; anything else is not a direction. */
function sortDirection(raw: unknown): NormalisedSort["direction"] | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  return lower === "asc" || lower === "desc" ? lower : undefined;
}

/**
 * Coerce any LLM-emitted sort shape into an array of {field, direction}.
 * Accepts:
 *   [{field:"date", direction:"desc"}]     — canonical
 *   {field:"date", direction:"desc"}       — single object
 *   {date:"desc"}                          — map form
 *   [{date:"desc"}, {name:"asc"}]          — array of maps
 *   "date"                                 — bare field (asc default)
 *   "date desc"                            — bare field with direction
 *   ["date", "name desc"]                  — array of strings
 * The direction is matched case-insensitively. Anything else (an unknown
 * direction such as "descending", an item of another shape) is an error,
 * never dropped or defaulted to "asc": a silently changed sort returns the
 * wrong first page.
 */
export function coerceSort(raw: unknown): SortCoercionResult {
  if (raw == null) return { sort: [] };
  const items = Array.isArray(raw) ? raw : [raw];
  const out: NormalisedSort[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      const parts = item.trim().split(/\s+/).filter(Boolean);
      if (parts.length < 1 || parts.length > 2) return invalidSortShape(item);
      const direction = parts.length === 2 ? sortDirection(parts[1]) : "asc";
      if (!direction) return invalidSortDirection(parts[1]);
      out.push({ field: parts[0], direction });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return invalidSortShape(item);
    const rec = item as Record<string, unknown>;

    if ("field" in rec || "direction" in rec) {
      const extraKeys = Object.keys(rec).filter((key) => key !== "field" && key !== "direction");
      if (typeof rec.field !== "string" || !rec.field || extraKeys.length) return invalidSortShape(item);
      const direction = rec.direction === undefined ? "asc" : sortDirection(rec.direction);
      if (!direction) return invalidSortDirection(rec.direction);
      out.push({ field: rec.field, direction });
      continue;
    }

    // Map form: { date: "desc" } — one or more entries.
    const entries = Object.entries(rec);
    if (!entries.length) return invalidSortShape(item);
    for (const [field, v] of entries) {
      const direction = sortDirection(v);
      if (!direction) return invalidSortDirection(v);
      out.push({ field, direction });
    }
  }
  return { sort: out };
}

/** Hard cap on the `limit` of the list tools (search_entities, traverse). */
export const MAX_LIST_LIMIT = 50;

/**
 * The `hasMore` note. Below the cap the caller can raise `limit`; at the cap
 * raising it is impossible, so the only way forward is narrower filters.
 */
export function truncationNote(limit: number): string {
  return limit >= MAX_LIST_LIMIT
    ? `Only the first ${limit} matches are shown. Narrow the filters; the limit cannot exceed ${MAX_LIST_LIMIT}.`
    : `Only the first ${limit} matches are shown. Call this tool again with a higher "limit" (max ${MAX_LIST_LIMIT}) to fetch the rest.`;
}

export type FilterCoercionResult = { filters: NormalisedFilter[] } | { error: string };

const CANONICAL_FILTER_SHAPE =
  'Use an array of { field, op, value } (for example [{ "field": "number", "op": "eq", "value": "14345" }]) or the map form { "<field>": <value> }, where a scalar value means "eq" and an array value means "in".';

function invalidFilterShape(item: unknown): { error: string } {
  return { error: `Filter ${JSON.stringify(item)} is not valid. ${CANONICAL_FILTER_SHAPE}` };
}

/**
 * Coerce any LLM-emitted filters shape into an array of {field, op, value}.
 * Accepts:
 *   [{field:"number", op:"eq", value:"1"}]  — canonical
 *   {field:"number", op:"eq", value:"1"}    — single object
 *   {number:"1", year:["2023","2024"]}      — map form: scalar → eq, array → in
 *   [{number:"1"}]                          — array of maps
 *   {year:{gte:2023, lte:2024}}             — operator map: one filter per operator
 *   {deletedAt:{isNull:true}}               — operator map, valueless operator
 * Anything else — an unknown operator, an item mixing the two shapes, a value
 * that is neither a scalar nor a homogeneous array — is an error, never
 * dropped: a silently discarded filter runs the search unfiltered.
 */
export function coerceFilters(raw: unknown): FilterCoercionResult {
  if (raw == null) return { filters: [] };
  const items = Array.isArray(raw) ? raw : [raw];
  const out: NormalisedFilter[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return invalidFilterShape(item);
    const rec = item as Record<string, unknown>;

    if ("field" in rec || "op" in rec) {
      if (typeof rec.field !== "string" || typeof rec.op !== "string") return invalidFilterShape(item);
      const opResult = FilterOpEnum.safeParse(rec.op);
      if (!opResult.success) {
        return {
          error: `Operator "${rec.op}" is not valid. Allowed: [${FILTER_OPERATORS.join(", ")}]; use "like" for a substring.`,
        };
      }
      const value = coerceFilterValue(rec.value);
      if (rec.value != null && value === undefined) return invalidFilterShape(item);
      out.push({ field: rec.field, op: opResult.data, value });
      continue;
    }

    // Map form: { number: "14345", year: ["2023", "2024"] } — one or more entries.
    const entries = Object.entries(rec);
    if (!entries.length) return invalidFilterShape(item);
    for (const [field, v] of entries) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const fromOperators = coerceOperatorMap(field, v as Record<string, unknown>);
        if (!fromOperators) return invalidFilterShape(item);
        out.push(...fromOperators);
        continue;
      }
      const value = coerceFilterValue(v);
      if (value === undefined) return invalidFilterShape(item);
      out.push({ field, op: Array.isArray(value) ? "in" : "eq", value });
    }
  }
  return { filters: out };
}

const VALUELESS_OPERATORS: ReadonlySet<string> = new Set(["isNull", "isNotNull"]);

/**
 * The operator-map value of the map form: { gte: 2023, lte: 2024 } on a field
 * is one filter per entry. Every key must be a filter operator and every value
 * must fit it, otherwise the whole item is invalid (`undefined`): a partly
 * understood filter would run the search with fewer conditions than asked.
 * A valueless operator takes `true` (or nothing); `false` is rejected, never
 * read as the opposite operator.
 */
function coerceOperatorMap(field: string, operators: Record<string, unknown>): NormalisedFilter[] | undefined {
  const entries = Object.entries(operators);
  if (!entries.length) return undefined;
  const out: NormalisedFilter[] = [];
  for (const [rawOp, rawValue] of entries) {
    const op = FilterOpEnum.safeParse(rawOp);
    if (!op.success) return undefined;
    if (VALUELESS_OPERATORS.has(op.data)) {
      if (rawValue != null && rawValue !== true) return undefined;
      out.push({ field, op: op.data, value: undefined });
      continue;
    }
    const value = coerceFilterValue(rawValue);
    if (value === undefined) return undefined;
    out.push({ field, op: op.data, value });
  }
  return out;
}

/** One related record and the catalog entity it is projected with. */
type RelatedRow = { entity: CatalogEntity; record: any };

/** The related records a typed traverse returns, and its truncation marker. */
type RelatedRead = { rows: RelatedRow[]; truncation: { hasMore?: true; note?: string } };

@Injectable()
export class TraverseTool {
  constructor(
    private readonly factory: ToolFactory,
    private readonly catalog: GraphCatalogService,
    private readonly registry: EntityServiceRegistry,
    private readonly scopeGuard: ScopeGuard,
    private readonly formatter: ToolFieldFormatterService,
    // RelatedEdgesService is deliberately the LAST constructor parameter
    // so existing positional call sites keep working.
    private readonly relatedEdges: RelatedEdgesService,
  ) {}

  build(ctx: UserContext, recorder: ToolCallRecord[]): DynamicStructuredTool {
    return new DynamicStructuredTool({
      name: "traverse",
      description: "Walks a relationship from a known record to related records, optionally filtered and sorted.",
      schema: inputSchema,
      func: async (input) => JSON.stringify(await this.invoke(input, ctx, recorder)),
    });
  }

  async invoke(input: z.infer<typeof inputSchema>, ctx: UserContext, recorder: ToolCallRecord[]): Promise<unknown> {
    const coerced = coerceFilters(input.filters);
    const filters = "error" in coerced ? [] : coerced.filters;
    const coercedSort = coerceSort(input.sort);
    const sort = "error" in coercedSort ? [] : coercedSort.sort;
    const localMaterialised: Array<{ relName: string; count: number }> = [];
    // Set when this call is the first on an undescribed type and the caller opted into describe-on-first-use.
    let firstUseSchema: string | undefined;

    const result = await this.factory.capture(
      {
        tool: "traverse",
        input: {
          ...input,
          filters: "error" in coerced ? input.filters : filters,
          sort: "error" in coercedSort ? input.sort : sort,
        },
      },
      async () => {
        if ("error" in coerced) return { error: coerced.error };
        if ("error" in coercedSort) return { error: coercedSort.error };
        const source = this.factory.resolveEntity(input.fromType, ctx);
        if ("error" in source) return source;
        const gate = describeGate(ctx, recorder, source.type);
        if (gate === "first-use") firstUseSchema = renderEntitySchema(source, this.factory.resolveService(source.type));
        if (gate === "refuse") {
          return {
            error: `You must call describe_entity({ type: "${input.fromType}" }) before traversing from ${input.fromType}. The schema is included below — either call describe_entity({ type: "${input.fromType}" }) to record the contract and retry this traverse, or proceed using the listed relationships. Never stop on this error.`,
            schema: renderEntitySchema(source, this.factory.resolveService(source.type)),
          };
        }

        const rel = source.relationships.find((r) => r.name === input.relationship);
        if (!rel) {
          const relationshipNames = source.relationships.map((r) => r.name).join(", ");
          return {
            error: `Relationship "${input.relationship}" is not available on ${source.type}. Valid relationships on ${source.type}: [${relationshipNames || "none"}].`,
          };
        }

        if (rel.polymorphic) {
          return this.invokePolymorphic({ source, rel, input, filters, sort, ctx });
        }

        const target = this.factory.resolveEntity(rel.targetType, ctx);
        if ("error" in target) return target;

        // Resolved before validation: a service that declares filter
        // capabilities decides which operators run (capabilities win).
        const targetSvc = this.factory.resolveService(target.type);
        const capabilities = serviceFilterCapabilities(targetSvc);

        const byName = new Map(target.fields.map((f) => [f.name, f]));
        const sortableFieldNames = target.fields
          .filter((f) => f.sortable)
          .map((f) => f.name)
          .join(", ");
        for (const f of filters ?? []) {
          const def = byName.get(f.field);
          if (!def) {
            return {
              error: `Field "${f.field}" is not available on ${target.type}. ${filterFieldsMessage(target, capabilities)}`,
            };
          }
          const opError = filterOperatorError({ field: def, op: f.op, entityType: target.type, capabilities });
          if (opError) return { error: opError };
          // Checked here so a malformed date reaches the model as a tool error, not as a thrown query failure.
          const valueError = temporalFilterValueError({ field: def.name, type: def.type, op: f.op, value: f.value });
          if (valueError) return { error: valueError };
        }
        for (const s of sort ?? []) {
          const def = byName.get(s.field);
          if (!def || !def.sortable) {
            return {
              error: `Field "${s.field}" is not sortable on ${target.type}. Sortable fields on ${target.type}: [${sortableFieldNames || "none"}].`,
            };
          }
        }

        if (!targetSvc) return { error: `Service not available for "${target.type}".` };

        const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_LIST_LIMIT);

        // A source whose edges do not live in the app database supplies its
        // own related ids for a typed relationship only when it opted in
        // (ExternalEntitySource.relatedIdsForEveryRelationship) — the same rule
        // read_entity applies to its includes. Every other source keeps the
        // target's edge lookup.
        const sourceSvc = this.factory.resolveService(source.type);
        if (!sourceSvc) return { error: `Service not available for "${source.type}".` };

        // Source gate, the same read the polymorphic path performs: the target's own rule does not
        // cover the source, so without it the records linked to a hidden record would be listed.
        const sourceRecord = await sourceSvc.findRecordById({ id: input.fromId });
        if (!sourceRecord) return { error: `No ${source.type} with id ${input.fromId}.` };

        const read = answersRelatedIds(sourceSvc, rel)
          ? await this.readExternalRelated({ sourceSvc, rel, input, filters, sort, limit, ctx })
          : await this.readEdgeRelated({ source, target, targetSvc, rel, input, filters, sort, limit, ctx });
        const { rows, truncation } = read;

        const baseItems = rows.map(({ entity, record }) => this.listItem(entity, record, ctx));

        if (!rows.some(({ entity }) => entity.bridge)) {
          return { items: baseItems, ...truncation };
        }

        // Bridge fanout: each item gets its `materialiseTo` relationships inlined.
        const items = await Promise.all(
          baseItems.map((item, index) =>
            rows[index].entity.bridge
              ? materialiseBridge({
                  bridge: rows[index].entity,
                  record: { id: item.id, fields: item.fields },
                  ctx,
                  deps: {
                    catalog: this.catalog,
                    registry: this.registry,
                    scopeGuard: this.scopeGuard,
                    formatter: this.formatter,
                  },
                  onMaterialised: (relName, count) => localMaterialised.push({ relName, count }),
                }).then((m) => (item.generated ? { ...m, generated: item.generated } : m))
              : item,
          ),
        );
        return { items, ...truncation };
      },
      recorder,
    );

    if (localMaterialised.length && recorder.length) {
      recorder[recorder.length - 1].materialised = localMaterialised;
    }
    return withFirstUseSchema(result, firstUseSchema);
  }

  /**
   * Polymorphic traversal: one edge label, no single target type. The edge
   * lookup returns bare ids + labels; every surviving row is then re-read
   * through its OWN type's service, so tenancy stays in the repository layer
   * and each item is projected with its own type's stage-1 fields.
   *
   * Silent drops (unknown label, module-gated type, out-of-scope record) match
   * the materialise-bridge contract: the model is never told a record exists
   * that it may not see.
   */
  private async invokePolymorphic(params: {
    source: CatalogEntity;
    rel: CatalogRelationship;
    input: z.infer<typeof inputSchema>;
    filters: NormalisedFilter[];
    sort: NormalisedSort[];
    ctx: UserContext;
  }): Promise<unknown> {
    const { source, rel, input, filters, sort, ctx } = params;

    if (filters.length || sort.length) {
      return {
        error: `Filters and sort are typed per-target and do not apply to the polymorphic "${rel.name}" traversal. Call traverse again without them, or traverse a typed relationship.`,
      };
    }

    // Source gate: the same company-scoped read the read tool performs, and on
    // a miss the byte-identical message — an id in another tenant must be
    // indistinguishable from an id that does not exist.
    const sourceSvc = this.factory.resolveService(source.type);
    if (!sourceSvc) return { error: `Service not available for "${source.type}".` };
    const sourceRecord = await sourceSvc.findRecordById({ id: input.fromId });
    if (!sourceRecord) return { error: `No ${source.type} with id ${input.fromId}.` };

    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_LIST_LIMIT);
    const typeByLabel = new Map(this.catalog.getAllEntities().map((e) => [e.labelName, e.type]));
    // Probe one extra row so truncation is visible to the model: without this,
    // a silently clipped list is reported as complete.
    // A source whose edges do not live in the app database (an
    // ExternalEntitySource implementing findRelatedIds) supplies its own
    // related ids, already typed; every other source reads the edge here.
    const externalFindRelatedIds = (sourceSvc as unknown as Partial<ExternalEntitySource>).findRelatedIds;
    const pairs: Array<{ id: string; type: string | undefined }> =
      typeof externalFindRelatedIds === "function"
        ? await externalFindRelatedIds.call(sourceSvc, {
            id: input.fromId,
            cypherLabel: rel.cypherLabel,
            limit: limit + 1,
            relationship: { name: rel.name, direction: rel.polymorphic ? "both" : rel.cypherDirection },
          })
        : (
            await this.relatedEdges.findRelatedIds({
              labelName: source.labelName,
              id: input.fromId,
              cypherLabel: rel.cypherLabel,
              limit: limit + 1,
            })
          ).map((pair) => ({ id: pair.id, type: typeByLabel.get(pair.label) }));
    const hasMore = pairs.length > limit;
    const kept = hasMore ? pairs.slice(0, limit) : pairs;
    const truncation = hasMore
      ? {
          hasMore: true,
          note: truncationNote(limit),
        }
      : {};

    const items = (await this.readTypedPairs(kept, ctx)).map(({ entity, record }) =>
      this.listItem(entity, record, ctx),
    );

    return { items, ...truncation };
  }

  /**
   * The edge lookup for a typed relationship: the TARGET service reads the
   * records linked to the source by the catalog's raw edge spec, applying the
   * filters, sort and limit itself.
   */
  private async readEdgeRelated(params: {
    source: CatalogEntity;
    target: CatalogEntity;
    targetSvc: NonNullable<ReturnType<ToolFactory["resolveService"]>>;
    rel: CatalogRelationship;
    input: z.infer<typeof inputSchema>;
    filters: NormalisedFilter[];
    sort: NormalisedSort[];
    limit: number;
    ctx: UserContext;
  }): Promise<RelatedRead> {
    const { source, target, targetSvc, rel, input, filters, sort, limit, ctx } = params;
    // Walk via the catalog's raw edge spec so the traversal works even
    // when the target's own descriptor does not declare the relationship
    // (e.g. a reverse-only materialisation). Direction is inverted
    // because catalog.cypherDirection is from the source's perspective,
    // but findRelatedRecordsByEdge expects it from the target's (this-node)
    // perspective.
    const targetDirection: "in" | "out" = rel.cypherDirection === "out" ? "in" : "out";
    // Probe one extra record so truncation is visible to the model:
    // without this, a silently clipped list is reported as complete.
    const fetched: any[] = await this.filterInScope(
      target.type,
      await targetSvc.findRelatedRecordsByEdge({
        cypherLabel: rel.cypherLabel,
        cypherDirection: targetDirection,
        relatedLabel: source.labelName,
        relatedId: input.fromId,
        filters,
        orderByFields: sort,
        limit: limit + 1,
      }),
      ctx,
    );
    const hasMore = fetched.length > limit;
    const records = hasMore ? fetched.slice(0, limit) : fetched;
    return {
      rows: records.map((record) => ({ entity: target, record })),
      truncation: hasMore ? { hasMore: true, note: truncationNote(limit) } : {},
    };
  }

  /**
   * A typed relationship on a source that implements
   * `ExternalEntitySource.findRelatedIds` and declares
   * `relatedIdsForEveryRelationship`: the source receives the validated
   * filters, sort and `limit + 1` (the truncation probe) and returns the typed
   * ids of the final ordered page. Each record is then read on its own type's
   * service and scope-filtered (the polymorphic path's read), in the order the
   * source returned. An ExternalSourceUnavailableError propagates to
   * `ToolFactory.capture`, which turns it into the unavailable-source result.
   */
  private async readExternalRelated(params: {
    sourceSvc: Required<Pick<ExternalEntitySource, "findRelatedIds">> &
      NonNullable<ReturnType<ToolFactory["resolveService"]>>;
    rel: CatalogRelationship;
    input: z.infer<typeof inputSchema>;
    filters: NormalisedFilter[];
    sort: NormalisedSort[];
    limit: number;
    ctx: UserContext;
  }): Promise<RelatedRead> {
    const { sourceSvc, rel, input, filters, sort, limit, ctx } = params;

    const pairs = await sourceSvc.findRelatedIds({
      id: input.fromId,
      cypherLabel: rel.cypherLabel,
      limit: limit + 1,
      relationship: { name: rel.name, direction: rel.polymorphic ? "both" : rel.cypherDirection },
      ...(filters.length ? { filters } : {}),
      ...(sort.length ? { orderByFields: sort } : {}),
    });
    const hasMore = pairs.length > limit;
    const kept = (hasMore ? pairs.slice(0, limit) : pairs).map((pair) => ({
      id: pair.id,
      type: pair.type ?? rel.targetType,
    }));
    // readTypedPairs groups by type; put the rows back in the source's order.
    const position = new Map(kept.map((pair, index) => [pair.id, index]));
    const rows = (await this.readTypedPairs(kept, ctx)).sort(
      (a, b) => (position.get(a.record.id) ?? 0) - (position.get(b.record.id) ?? 0),
    );
    return { rows, truncation: hasMore ? { hasMore: true, note: truncationNote(limit) } : {} };
  }

  /**
   * Read typed (id, type) pairs through each type's own service, grouped by
   * type, then scope-filter per type. Tenancy stays in the repository layer.
   * Silent drops (no type, unknown or module-gated type, missing or
   * out-of-scope record) match the materialise-bridge contract: the model is
   * never told a record exists that it may not see.
   */
  private async readTypedPairs(
    pairs: Array<{ id: string; type: string | undefined }>,
    ctx: UserContext,
  ): Promise<RelatedRow[]> {
    const entityByType = new Map<string, CatalogEntity>();
    const idsByType = new Map<string, string[]>();
    const gatedTypes = new Set<string>();
    const seenIds = new Set<string>();
    for (const pair of pairs) {
      // The Cypher DISTINCT is the primary defence against a pair linked in
      // both directions; this set keeps the guarantee local to the tool too.
      if (seenIds.has(pair.id)) continue;
      seenIds.add(pair.id);
      const type = pair.type;
      if (!type || gatedTypes.has(type)) continue;
      if (!entityByType.has(type)) {
        const resolved = this.factory.resolveEntity(type, ctx);
        if ("error" in resolved) {
          gatedTypes.add(type);
          continue;
        }
        entityByType.set(type, resolved);
      }
      idsByType.set(type, [...(idsByType.get(type) ?? []), pair.id]);
    }

    const rows: RelatedRow[] = [];
    for (const [type, ids] of idsByType) {
      const entity = entityByType.get(type)!;
      const svc = this.factory.resolveService(type);
      if (!svc) continue;
      // Typed, company-scoped read: the only place a related record's contents are
      // ever loaded. One read for every id of this type; the service may answer them
      // in one call.
      const records: any[] = (await svc.findRecordsByIds({ ids })).map((found) => found.record);
      for (const record of await this.filterInScope(type, records, ctx)) rows.push({ entity, record });
    }
    return rows;
  }

  /** One list item: the record projected with its own type's stage-1 fields. */
  private listItem(entity: CatalogEntity, record: any, ctx: UserContext) {
    const { fields, availableOnRead, generated } = this.formatter.build({
      entity,
      record,
      stage: "list",
      // Read per call: the registry sets it after building the tools.
      preserveMentions: ctx.preserveMentions === true,
      mentionRunHash: ctx.mentionRunHash,
      userModuleIds: ctx.userModuleIds,
    });
    return {
      id: record.id,
      type: entity.type,
      summary: entity.summary ? entity.summary(record) : String(record.name ?? record.id),
      fields,
      ...(availableOnRead ? { availableOnRead } : {}),
      ...(generated ? { generated } : {}),
    };
  }
  /**
   * Drop records outside the run's scope. An unscoped run short-circuits
   * before the guard is consulted — the same contract ScopeGuard.filter
   * applies internally, restated here so an unscoped run never depends on it.
   */
  private async filterInScope(type: string, records: any[], ctx: UserContext): Promise<any[]> {
    if (!ctx.scopeId || !ctx.scopeType) return records;
    return this.scopeGuard.filter({ type, records, ctx });
  }
}

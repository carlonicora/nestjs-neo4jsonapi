import { randomUUID } from "crypto";
import { Injectable } from "@nestjs/common";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { ToolCallRecord, ToolFactory, UserContext } from "./tool.factory";
import { filterFieldsMessage } from "./filter-fields.message";
import { CatalogEntity, CatalogField, CatalogRelationship } from "../interfaces/graph.catalog.interface";
import { GraphCatalogService } from "../services/graph.catalog.service";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { isExternalEntitySource } from "../../../common/interfaces/external.entity.source.interface";
import { ScopeGuard } from "../services/scope.guard";
import { buildScopeExists } from "../services/scope.pattern";
import { ExtraWhereCondition, FilterCriterion } from "../../../core/neo4j/types/filter.criterion";
import { temporalFilterValueError } from "../../../core/neo4j/helpers/build-filter-clauses";
import type {
  AggregateOperation,
  AggregateParams,
  AggregateRow,
} from "../../../core/neo4j/abstracts/abstract.repository";
import type {
  FigureBound,
  FigureFormat,
  FigureGroup,
  FigureLabel,
  FigureResult,
  FigureResultMeasure,
  FigureToolOutput,
  FigureWarningCount,
} from "../../figures/interfaces/figure.interface";
import { formatFigureValue } from "../../figures/services/figure.format";
import { boundReadingText, readingBound, toToolOutput } from "../../figures/services/figure.reading";
import { FigureRegistry } from "../../figures/services/figure.registry";
import { figureRecordName } from "../../figures/services/figure.binding.service";
import {
  coerceFilters,
  filterOperatorError,
  FILTERS_ARGUMENT_DESCRIPTION,
  serviceFilterCapabilities,
} from "./traverse.tool";

/** Groups returned before the rest is folded into Other (spec C12, C20). */
const MAX_GROUPS = 50;

const ONE_LINK_ERROR = "at most one linked record, as a filter or a split";
const NONE_KEY = "__none";
const HIDDEN_KEY = "__hidden";
const NUMBER_TYPES: ReadonlySet<string> = new Set(["number"]);
const DATE_TYPES: ReadonlySet<string> = new Set(["date", "datetime"]);

/** English text of each operation's measure label; the keys are `bi_figures.count_records.<operation>` (spec C15). */
const OPERATION_LABELS: Readonly<Record<AggregateOperation, string>> = {
  count: "Count",
  sum: "Sum",
  avg: "Average",
  min: "Minimum",
  max: "Maximum",
};

const linkSchema = z
  .object({
    relationship: z
      .string()
      .describe(
        "Relationship name of the counted type, as describe_entity lists it (for example the user who closed it).",
      ),
    id: z
      .string()
      .optional()
      .describe(
        "Id of the linked record, from resolve_entity: only records linked to it are counted. Leave it out to split the result by the linked record instead.",
      ),
  })
  .strict();

const inputSchema = z
  .object({
    type: z.string().describe("Entity type name of the records to count, as listed in the catalog."),
    operation: z
      .enum(["count", "sum", "avg", "min", "max"])
      .describe(
        "count: how many records. sum and avg: total or average of a number or money field. min and max: lowest or highest value of a number, money or date field.",
      ),
    field: z
      .string()
      .optional()
      .describe(
        "Field the operation reads. Required for sum, avg, min and max; with count, counts records where it is set.",
      ),
    filters: z.any().optional().describe(FILTERS_ARGUMENT_DESCRIPTION),
    link: z
      .union([linkSchema, z.array(linkSchema)])
      .optional()
      .describe(
        "At most one linked record: with an id it filters the counted records, without an id it splits them by the linked record.",
      ),
    groupBy: z
      .string()
      .optional()
      .describe(
        "Split the result by one field of the counted type, or by the relationship named in link. At most 50 groups plus Other.",
      ),
  })
  .strict();

export { inputSchema as countRecordsInputSchema };

export type CountRecordsInput = {
  type: string;
  operation: AggregateOperation;
  field?: string;
  filters?: unknown;
  link?: { relationship: string; id?: string } | Array<{ relationship: string; id?: string }>;
  groupBy?: string;
};

/**
 * `count_records` runs with a user context; a caller that knows the answer language passes it as
 * `locale`, and the module ids get_figure is built with as `figureModuleIds` (spec C10).
 */
export type CountRecordsContext = UserContext & { locale?: string; figureModuleIds?: string[] };

const TOOL_DESCRIPTION =
  "Counts records of a type, or computes the total, average, lowest or highest value of one of their fields, in the database over every matching record (not only the first 50). " +
  "Use it for questions such as how many work orders were closed in March or the total of a field over some records. " +
  "Business figures (margin, revenue, profitability, utilisation, conversion and the other figures get_figure lists) always go through get_figure: a plain total here is not the Business Intelligence figure. " +
  "Filters work as in search_entities. At most one linked record, either as a filter (link with an id) or as a split (link without an id). " +
  "Each value comes back raw and as display text: copy the display text into the answer exactly as given; never add, average, round or convert values yourself.";

type ResolvedLink = {
  relationship: CatalogRelationship;
  target: CatalogEntity;
  id?: string;
  name?: string;
};

/**
 * `count_records`: count, sum, average, min and max over the plain fields the
 * catalog shows, computed by `AbstractRepository.aggregate` (spec C20, D11).
 * Company and record rules apply as in search_entities, and so does the run's
 * scope. The result is recorded as a count `FigureResult` (no rows, no link).
 */
@Injectable()
export class CountRecordsTool {
  constructor(
    private readonly factory: ToolFactory,
    private readonly catalog: GraphCatalogService,
    private readonly registry: EntityServiceRegistry,
    private readonly scopeGuard: ScopeGuard,
    private readonly figures: FigureRegistry,
  ) {}

  build(ctx: CountRecordsContext, recorder: ToolCallRecord[]): DynamicStructuredTool {
    return new DynamicStructuredTool({
      name: "count_records",
      description: TOOL_DESCRIPTION,
      schema: inputSchema,
      func: async (input) => JSON.stringify(await this.invoke(input as CountRecordsInput, ctx, recorder)),
    });
  }

  async invoke(
    input: CountRecordsInput,
    ctx: CountRecordsContext,
    recorder: ToolCallRecord[],
  ): Promise<FigureToolOutput | { error: string }> {
    const locale = ctx.locale ?? "en";
    const coerced = coerceFilters(input.filters);
    let result: FigureResult | undefined;

    return this.factory.capture<FigureToolOutput | { error: string }>(
      {
        tool: "count_records",
        input: {
          ...input,
          ...(input.filters !== undefined && !("error" in coerced) ? { filters: coerced.filters } : {}),
        },
      },
      async () => {
        if ("error" in coerced) return { error: coerced.error };

        const resolved = this.factory.resolveEntity(input.type, ctx);
        if ("error" in resolved) return { error: resolved.error };
        const entity = resolved;
        const svc = this.factory.resolveService(entity.type);
        if (
          !svc ||
          isExternalEntitySource(svc) ||
          entity.scope?.viaService ||
          typeof svc.aggregateRecords !== "function"
        ) {
          return { error: `Records of type "${entity.type}" are not available for counting.` };
        }

        const fields = new Map<string, CatalogField>(entity.fields.map((f) => [f.name, f]));
        const capabilities = serviceFilterCapabilities(svc);

        // Field of the operation.
        let field: CatalogField | undefined;
        if (input.field !== undefined) {
          field = fields.get(input.field);
          if (!field) return { error: `Field "${input.field}" is not available on ${entity.type}.` };
        }
        const fieldError = this.operationFieldError(input.operation, field, entity);
        if (fieldError) return { error: fieldError };

        // Filters, validated exactly as search_entities validates them.
        const filterFields = new Map<string, CatalogField>(entity.fields.map((f) => [f.name, f]));
        for (const f of coerced.filters) {
          const def = filterFields.get(f.field);
          if (!def) {
            return {
              error: `Field "${f.field}" is not available on ${entity.type}. ${filterFieldsMessage(entity, capabilities)}`,
            };
          }
          const opError = filterOperatorError({ field: def, op: f.op, entityType: entity.type, capabilities });
          if (opError) return { error: opError };
          const valueError = temporalFilterValueError({ field: def.name, type: def.type, op: f.op, value: f.value });
          if (valueError) return { error: valueError };
        }

        // The one linked record, as a filter or a split.
        const links = input.link === undefined ? [] : Array.isArray(input.link) ? input.link : [input.link];
        if (links.length > 1) return { error: ONE_LINK_ERROR };
        const linkInput = links[0];
        const groupRelationship =
          input.groupBy !== undefined &&
          !fields.has(input.groupBy) &&
          entity.relationships.some((r) => r.name === input.groupBy)
            ? input.groupBy
            : undefined;
        if (input.groupBy !== undefined && !fields.has(input.groupBy) && !groupRelationship) {
          return {
            error: `"${input.groupBy}" is not a field or relationship of ${entity.type}. Fields: [${entity.fields.map((f) => f.name).join(", ") || "none"}]. Relationships: [${
              this.usableRelationships(entity, ctx)
                .map((r) => r.name)
                .join(", ") || "none"
            }].`,
          };
        }
        if (linkInput?.id !== undefined && groupRelationship) return { error: ONE_LINK_ERROR };
        if (
          linkInput &&
          linkInput.id === undefined &&
          input.groupBy !== undefined &&
          input.groupBy !== linkInput.relationship
        ) {
          return { error: ONE_LINK_ERROR };
        }
        const linkName = linkInput?.relationship ?? groupRelationship;
        let link: ResolvedLink | undefined;
        if (linkName) {
          const linkResult = this.resolveLink(entity, linkName, ctx);
          if ("error" in linkResult) return linkResult;
          link = { ...linkResult, ...(linkInput?.id !== undefined ? { id: linkInput.id } : {}) };
        }
        const splitByLink = !!link && link.id === undefined;
        const groupField = input.groupBy !== undefined && !splitByLink ? input.groupBy : undefined;

        // The run's scope (as search_entities applies it), named in the reading.
        let bound: FigureBound | undefined;
        let scopeWhere: ExtraWhereCondition | undefined;
        if (ctx.scopeId && ctx.scopeType) {
          bound = { type: ctx.scopeType, id: ctx.scopeId, name: await this.recordName(ctx.scopeType, ctx.scopeId) };
          const scope = entity.scope;
          if (!entity.scopeShared) {
            if (!scope || scope.rootType !== ctx.scopeType)
              return { error: `this assistant is limited to ${bound.name}` };
            scopeWhere = {
              clause:
                scope.path.length === 0
                  ? `${entity.nodeName}.id = $countScopeRootId`
                  : buildScopeExists({ scope, alias: entity.nodeName, paramName: "countScopeRootId" }),
              params: { countScopeRootId: ctx.scopeId },
            };
          }
        }

        // A link filter names a record the reader can read, inside the scope when its type has one.
        if (link?.id !== undefined) {
          const targetService = this.registry.get(link.target.type);
          const record = targetService ? await targetService.findRecordById({ id: link.id }) : null;
          if (!record) return { error: `${link.relationship.name} "${link.id}" not found` };
          link.name = figureRecordName(record, link.id);
          if (bound && this.scopedTo(link.target, ctx.scopeType!)) {
            const inScope = await this.scopeGuard.isInScope({ type: link.target.type, id: link.id, ctx });
            if (!inScope) return { error: `this assistant is limited to ${bound.name}` };
          }
        }

        const isMoney = field?.kind?.type === "money" && input.operation !== "count";
        const currencyField = isMoney && entity.fields.some((f) => f.name === "currency") ? "currency" : undefined;
        const filters: FilterCriterion[] = coerced.filters.map((f) => ({
          field: f.field,
          op: f.op,
          ...(f.value !== undefined ? { value: f.value as FilterCriterion["value"] } : {}),
        }));
        const base: AggregateParams = {
          operation: input.operation,
          ...(field ? { field: field.name } : {}),
          ...(filters.length ? { filters } : {}),
          ...(scopeWhere ? { extraWhere: scopeWhere } : {}),
          ...(link
            ? {
                link: {
                  cypherLabel: link.relationship.cypherLabel,
                  cypherDirection: link.relationship.cypherDirection,
                  relatedLabel: link.target.labelName,
                  ...(link.id !== undefined ? { relatedId: link.id } : {}),
                },
              }
            : {}),
          ...(currencyField ? { currencyField } : {}),
        };

        // Totals always come from their own read: a link split counts a record under every linked record.
        const totalRows: AggregateRow[] = await svc.aggregateRecords(base);
        let groupRows: AggregateRow[] | undefined =
          splitByLink || groupField
            ? await svc.aggregateRecords({ ...base, groupBy: splitByLink ? { link: true } : { field: groupField! } })
            : undefined;
        // The aggregate names linked records with the role rule only; the target type's own service
        // (its buildDefaultMatch: company and record rules) decides which ones the reader sees, as the
        // link-filter path does. A key it does not return folds into "Not shown".
        if (splitByLink && groupRows) groupRows = await this.shownLinkGroups(groupRows, link!.target.type);

        result = this.buildResult({
          input,
          entity,
          field,
          isMoney,
          link,
          splitName: splitByLink ? link!.relationship.name : groupField,
          totalRows,
          groupRows,
          bound,
          ctx,
          filters: coerced.filters,
        });
        return this.toOutput(result, field, locale);
      },
      recorder,
      () => (result ? { figure: result } : {}),
    );
  }

  /**
   * Link-split rows re-read through the target type's service: a key it returns keeps its row,
   * named as that service reads it; any other key becomes the "Not shown" row (hidden, no key,
   * no label), so neither its id nor its name reaches the result.
   */
  private async shownLinkGroups(rows: AggregateRow[], targetType: string): Promise<AggregateRow[]> {
    const keys = [...new Set(rows.filter((r) => !r.hidden && r.key !== null).map((r) => r.key!))];
    if (!keys.length) return rows;
    const service = this.registry.get(targetType);
    const found = service ? await service.findRecordsByIds({ ids: keys }) : [];
    const names = new Map(found.map(({ id, record }) => [id, figureRecordName(record, id)]));
    return rows.map((r) => {
      if (r.hidden || r.key === null) return r;
      const name = names.get(r.key);
      return name === undefined ? { ...r, key: null, label: null, hidden: true } : { ...r, label: name };
    });
  }

  /** The validation error of an operation on a field, or undefined. */
  private operationFieldError(operation: AggregateOperation, field: CatalogField | undefined, entity: CatalogEntity) {
    if (operation === "count") return undefined;
    const numeric = entity.fields.filter((f) => NUMBER_TYPES.has(f.type)).map((f) => f.name);
    if (operation === "sum" || operation === "avg") {
      if (!field || !NUMBER_TYPES.has(field.type)) {
        return `${operation} needs a number or money field. Number and money fields on ${entity.type}: [${numeric.join(", ") || "none"}].`;
      }
      return undefined;
    }
    if (!field || (!NUMBER_TYPES.has(field.type) && !DATE_TYPES.has(field.type))) {
      const allowed = entity.fields
        .filter((f) => NUMBER_TYPES.has(f.type) || DATE_TYPES.has(f.type))
        .map((f) => f.name);
      return `${operation} needs a number, money or date field. Fields it takes on ${entity.type}: [${allowed.join(", ") || "none"}].`;
    }
    return undefined;
  }

  /** Relationships of the type the catalog shows to this user with a single, readable target type. */
  private usableRelationships(entity: CatalogEntity, ctx: UserContext): CatalogRelationship[] {
    return entity.relationships.filter(
      (r) => !r.polymorphic && r.targetType !== "*" && !!this.catalog.getEntityDetail(r.targetType, ctx.userModuleIds),
    );
  }

  private resolveLink(
    entity: CatalogEntity,
    name: string,
    ctx: UserContext,
  ): { relationship: CatalogRelationship; target: CatalogEntity } | { error: string } {
    const usable = this.usableRelationships(entity, ctx);
    const relationship = usable.find((r) => r.name === name);
    const target = relationship ? this.catalog.getEntityDetail(relationship.targetType, ctx.userModuleIds) : null;
    if (!relationship || !target) {
      return {
        error: `Relationship "${name}" is not available on ${entity.type}. Relationships you can use: [${usable.map((r) => r.name).join(", ") || "none"}].`,
      };
    }
    return { relationship, target };
  }

  /** True when the type is confined by a run scoped to `scopeType`. */
  private scopedTo(entity: CatalogEntity, scopeType: string): boolean {
    return !entity.scopeShared && entity.scope?.rootType === scopeType;
  }

  private async recordName(type: string, id: string): Promise<string> {
    const service = this.registry.get(type);
    const record = service ? await service.findRecordById({ id }) : null;
    return record ? figureRecordName(record, id) : id;
  }

  private buildResult(params: {
    input: CountRecordsInput;
    entity: CatalogEntity;
    field: CatalogField | undefined;
    isMoney: boolean;
    link: ResolvedLink | undefined;
    splitName: string | undefined;
    totalRows: AggregateRow[];
    groupRows: AggregateRow[] | undefined;
    bound: FigureBound | undefined;
    ctx: CountRecordsContext;
    filters: Array<{ field: string; op: string; value?: unknown }>;
  }): FigureResult {
    const { input, entity, field, isMoney, link, splitName, totalRows, groupRows, bound, ctx } = params;
    const operation = input.operation;
    const hasValue = operation !== "count";
    const valueFormat: FigureFormat = isMoney
      ? "money"
      : field?.type === "date"
        ? "date"
        : field?.type === "datetime"
          ? "datetime"
          : "number";
    const measures: FigureResultMeasure[] = [
      ...(hasValue
        ? [
            {
              name: "value",
              key: `bi_figures.count_records.${operation}`,
              label: `${OPERATION_LABELS[operation]} of ${field!.name}`,
              params: { field: field!.name },
              format: valueFormat,
            },
          ]
        : []),
      field && !hasValue
        ? {
            name: "count",
            key: "bi_figures.count_records.count_with",
            label: `records with ${field.name}`,
            params: { field: field.name },
            format: "count",
          }
        : { name: "count", key: "bi_figures.count_records.count", label: "records", format: "count" },
    ];

    // Currencies the records carry (spec C20): one value when they agree. Records with no
    // currency are taken to be in the one currency the others use.
    const currencyCodes = [
      ...new Set([...totalRows, ...(groupRows ?? [])].map((r) => r.currency).filter((c): c is string => !!c)),
    ].sort();
    const mixed = currencyCodes.length > 1;
    const currency = currencyCodes[0] ?? "";
    // Money is stored in the field's minor units; a result carries it as cents of the 2-decimal
    // display (the contract's money), so formatFigureValue's ÷ 100 is right for every minorUnits.
    // Money with no currency code cannot be shown as a currency: it becomes a plain number in major units.
    const plainMoney = isMoney && !currency;
    const minorUnits = field?.kind?.type === "money" ? (field.kind.minorUnits ?? 2) : 2;
    // Shift of the decimal point from stored minor units: to major units (plain), or to cents.
    const shift = !isMoney ? 0 : plainMoney ? -minorUnits : 2 - minorUnits;
    const scaled = (value: number | null) =>
      value === null || shift === 0 ? value : shift > 0 ? value * 10 ** shift : value / 10 ** -shift;
    const measuresOut = plainMoney
      ? measures.map((m) => (m.name === "value" ? { ...m, format: "number" as const } : m))
      : measures;

    const valuesOf = (rows: AggregateRow[]): Record<string, number | null> =>
      operation === "count"
        ? { count: sumOf(rows.map((r) => r.value)) ?? 0 }
        : { value: scaled(combine(rows, operation)), count: rows.reduce((s, r) => s + r.count, 0) };

    const totals = mixed ? { ...valuesOf(totalRows), value: null } : valuesOf(totalRows);
    const recordCount = totalRows.reduce((s, r) => s + r.count, 0);
    const currencies = mixed
      ? Object.fromEntries(currencyCodes.map((code) => [code, valuesOf(totalRows.filter((r) => r.currency === code))]))
      : undefined;

    // Groups: ranked by value (count for a count), at most 50, the rest in Other.
    let groups: FigureGroup[] = [];
    let other: FigureGroup | null = null;
    let groupCount = 0;
    if (groupRows && splitName) {
      // One group per key (per key and currency when the currencies differ).
      const byKey = new Map<string, AggregateRow[]>();
      for (const row of groupRows) {
        const id = `${row.hidden ? HIDDEN_KEY : (row.key ?? NONE_KEY)}|${mixed ? (row.currency ?? "") : ""}`;
        byKey.set(id, [...(byKey.get(id) ?? []), row]);
      }
      const rank = hasValue ? "value" : "count";
      const all = [...byKey.values()]
        .map((rows) => this.groupOf(rows[0], valuesOf(rows), splitName, link, mixed))
        .sort((a, b) => (b.values[rank] ?? -Infinity) - (a.values[rank] ?? -Infinity));
      groupCount = all.length;
      groups = all.slice(0, MAX_GROUPS);
      const rest = all.slice(MAX_GROUPS);
      if (rest.length) {
        // Other holds only what adds up: counts, and a sum in one currency.
        const summable = operation === "sum" && !mixed;
        other = {
          dims: {},
          labels: { [splitName]: "Other" },
          values: {
            count: rest.reduce((s, g) => s + (g.values.count ?? 0), 0),
            ...(summable ? { value: sumOf(rest.map((g) => g.values.value)) } : {}),
          },
        };
      }
    }

    const warnings: FigureWarningCount[] = [];
    if (operation === "sum" && isMoney && this.figures.covers(entity.type)) {
      warnings.push({
        key: "bi_figures.notes.plain_total",
        label: "plain total, not the Business Intelligence figure",
        count: recordCount,
      });
    }
    const notes: FigureLabel[] =
      recordCount === 0 ? [{ key: "bi_figures.notes.no_records", label: "no records match" }] : [];

    const readingFilters: Array<FigureLabel & { value: string }> = params.filters.map((f) => ({
      key: `bi_figures.count_records.filter`,
      label: `${f.field} ${f.op}`,
      params: { field: f.field, op: f.op },
      value: f.value === undefined ? "" : Array.isArray(f.value) ? f.value.join(", ") : String(f.value),
    }));
    if (link?.id !== undefined) {
      readingFilters.push({
        key: "bi_figures.count_records.link",
        label: link.relationship.name,
        params: { relationship: link.relationship.name },
        value: link.name ?? link.id,
      });
    }

    return {
      resultId: randomUUID(),
      kind: "count",
      figureId: "count_records",
      moduleIds: [...new Set([entity.moduleId, ...(link ? [link.target.moduleId] : [])])],
      reading: {
        figure: {
          key: "bi_figures.figures.count_records",
          label: `Count of ${entity.type}`,
          params: { type: entity.type },
        },
        measures: measuresOut.map(({ key, label, params }) => ({ key, label, ...(params ? { params } : {}) })),
        filters: readingFilters,
        splits: splitName
          ? [{ key: "bi_figures.count_records.split", label: splitName, params: { field: splitName } }]
          : [],
        // A count has no period; its date conditions are filters.
        period: { from: "", to: "" },
        ...(bound ? { bound: readingBound(bound) } : {}),
        wholePeriodTotal: false,
      },
      measures: measuresOut,
      totals,
      figureValues: {},
      groups,
      other,
      groupCount,
      rows: [],
      rowCount: 0,
      warnings,
      notes,
      currency,
      ...(currencies ? { currencies } : {}),
      pageLink: null,
      asOf: new Date().toISOString(),
    };
  }

  private groupOf(
    row: AggregateRow,
    values: Record<string, number | null>,
    splitName: string,
    link: ResolvedLink | undefined,
    mixed: boolean,
  ): FigureGroup {
    const isLinkGroup = !!link && link.id === undefined;
    const key = row.hidden ? HIDDEN_KEY : row.key === null ? NONE_KEY : row.key;
    const label = row.hidden ? "Not shown" : row.key === null ? "None" : (row.label ?? row.key);
    const currency = mixed && row.currency ? { currency: row.currency } : {};
    return {
      dims: { [splitName]: key, ...currency },
      labels: { [splitName]: label, ...currency },
      values,
      ...(isLinkGroup && !row.hidden && row.key !== null ? { recordType: link!.target.type, recordId: row.key } : {}),
    };
  }

  /**
   * The model's view of the result: `toToolOutput`, with the count's own reading line (a count
   * has no period), each group's money in its own currency, and dates shown as dates.
   */
  private toOutput(result: FigureResult, field: CatalogField | undefined, locale: string): FigureToolOutput {
    const output = toToolOutput(result, locale);
    output.reading = countReadingText(result);

    // With mixed currencies each group shows its money in its own currency; a group of records
    // with no currency shows a plain number in major units.
    const moneyMeasure = result.measures.find((m) => m.name === "value" && m.format === "money");
    if (moneyMeasure && result.currencies) {
      result.groups.forEach((group, index) => {
        const code = group.dims.currency;
        const shown = output.groups[index]?.values.value;
        if (!shown) return;
        shown.display = code
          ? formatFigureValue(shown.value, "money", code, locale)
          : formatFigureValue(shown.value === null ? null : shown.value / 100, "number", "", locale);
      });
    }
    return output;
  }
}

/**
 * One value from rows of the same group that differ only by a missing currency: sum adds, min and
 * max keep the extreme, avg weighs each row by its record count.
 */
function combine(rows: AggregateRow[], operation: AggregateOperation): number | null {
  const present = rows.filter((r): r is AggregateRow & { value: number } => typeof r.value === "number");
  if (!present.length) return null;
  if (present.length === 1) return present[0].value;
  if (operation === "sum") return present.reduce((s, r) => s + r.value, 0);
  if (operation === "min") return Math.min(...present.map((r) => r.value));
  if (operation === "max") return Math.max(...present.map((r) => r.value));
  const weight = present.reduce((s, r) => s + r.count, 0);
  return weight ? present.reduce((s, r) => s + r.value * r.count, 0) / weight : null;
}

/** Sum of the non-null values; null when every value is null. */
function sumOf(values: Array<number | null | undefined>): number | null {
  const present = values.filter((v): v is number => typeof v === "number");
  return present.length ? present.reduce((s, v) => s + v, 0) : null;
}

/** One-line reading of a count: type · measures · filters · split · scope. */
function countReadingText(result: FigureResult): string {
  const reading = result.reading;
  const parts: string[] = [reading.figure.label];
  if (reading.measures.length) parts.push(reading.measures.map((m) => m.label).join(", "));
  for (const filter of reading.filters) parts.push(`${filter.label} ${filter.value}`.trim());
  if (reading.splits.length) parts.push(`by ${reading.splits.map((s) => s.label).join(" and ")}`);
  if (reading.bound) parts.push(boundReadingText(reading.bound));
  return parts.join(" · ");
}

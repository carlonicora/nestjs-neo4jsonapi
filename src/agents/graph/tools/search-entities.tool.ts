import { Injectable, Logger } from "@nestjs/common";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { describeGate, ToolFactory, ToolCallRecord, UserContext, withFirstUseSchema } from "./tool.factory";
import { renderEntitySchema } from "./describe-entity.tool";
import { filterFieldsMessage } from "./filter-fields.message";
import { CatalogEntity, CatalogField } from "../interfaces/graph.catalog.interface";
import { GraphSearchService } from "../services/graph.search.service";
import { GraphCatalogService } from "../services/graph.catalog.service";
import { ToolFieldFormatterService } from "../services/field-formatting";
import { materialiseBridge } from "../services/materialise-bridge";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { ScopeGuard } from "../services/scope.guard";
import { buildScopeExists } from "../services/scope.pattern";
import { ExtraWhereCondition } from "../../../core/neo4j/types/filter.criterion";
import { temporalFilterValueError } from "../../../core/neo4j/helpers/build-filter-clauses";
import { hasSearchWarnings } from "../../../common/interfaces/external.entity.source.interface";
import {
  coerceFilters,
  coerceSort,
  filterOperatorError,
  FILTERS_ARGUMENT_DESCRIPTION,
  MAX_LIST_LIMIT,
  NormalisedFilter,
  NormalisedSort,
  serviceFilterCapabilities,
  SORT_ARGUMENT_DESCRIPTION,
  truncationNote,
} from "./traverse.tool";

/** What a search_entities call actually ran: the coerced filters and sort and the clamped limit. */
export interface SearchEntitiesApplied {
  filters: NormalisedFilter[];
  sort: NormalisedSort[];
  limit: number;
}

const inputSchema = z
  .object({
    type: z.string().describe("Entity type name."),
    filters: z.any().optional().describe(FILTERS_ARGUMENT_DESCRIPTION),
    sort: z.any().optional().describe(SORT_ARGUMENT_DESCRIPTION),
    limit: z.number().int().optional(),
  })
  .strict();

export { inputSchema as searchEntitiesInputSchema };

@Injectable()
export class SearchEntitiesTool {
  private readonly logger = new Logger(SearchEntitiesTool.name);

  constructor(
    private readonly factory: ToolFactory,
    // Injected for DI compatibility with GraphModule; no longer used at runtime
    // now that name resolution lives in resolve_entity.
    private readonly _search: GraphSearchService,
    private readonly catalog: GraphCatalogService,
    private readonly registry: EntityServiceRegistry,
    private readonly scopeGuard: ScopeGuard,
    // ToolFieldFormatterService is deliberately the LAST constructor parameter
    // so existing positional call sites keep working.
    private readonly formatter: ToolFieldFormatterService,
  ) {}

  build(ctx: UserContext, recorder: ToolCallRecord[]): DynamicStructuredTool {
    return new DynamicStructuredTool({
      name: "search_entities",
      description:
        "Find records of a known type by filter and sort. Use this when you already have the type (from resolve_entity or because the user referred to a kind of record without identifying a specific one). To look up a specific record by its label, call resolve_entity first.",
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
    let searchWarnings: string[] = [];

    const result = await this.factory.capture(
      {
        tool: "search_entities",
        input: {
          ...input,
          filters: "error" in coerced ? input.filters : filters,
          sort: "error" in coercedSort ? input.sort : sort,
        },
      },
      async () => {
        if ("error" in coerced) return { error: coerced.error };
        if ("error" in coercedSort) return { error: coercedSort.error };
        const entity = this.factory.resolveEntity(input.type, ctx);
        if ("error" in entity) return entity;
        const gate = describeGate(ctx, recorder, entity.type);
        if (gate === "first-use") firstUseSchema = renderEntitySchema(entity, this.factory.resolveService(entity.type));
        if (gate === "refuse") {
          return {
            error: `You must call describe_entity({ type: "${input.type}" }) before searching ${input.type}. The schema is included below — either call describe_entity({ type: "${input.type}" }) to record the contract and retry this search, or proceed using the listed fields and relationships. Never stop on this error.`,
            schema: renderEntitySchema(entity, this.factory.resolveService(entity.type)),
          };
        }

        // Resolved before validation: a service that declares filter
        // capabilities decides which operators run (capabilities win).
        const svc = this.factory.resolveService(entity.type);
        const capabilities = serviceFilterCapabilities(svc);

        const byName = new Map<string, CatalogField>(entity.fields.map((f) => [f.name, f]));
        const relationshipNames = entity.relationships.map((r) => r.name).join(", ");
        for (const f of filters) {
          const def = byName.get(f.field);
          if (!def) {
            return {
              error: `Field "${f.field}" is not available on ${entity.type}. ${filterFieldsMessage(entity, capabilities)}\nTo reach records connected via a relationship, use the traverse tool — relationships on ${entity.type}: [${relationshipNames || "none"}]. Dotted paths like "account.name" are never valid here.`,
            };
          }
          const opError = filterOperatorError({ field: def, op: f.op, entityType: entity.type, capabilities });
          if (opError) return { error: opError };
          // Checked here so a malformed date reaches the model as a tool error, not as a thrown query failure.
          const valueError = temporalFilterValueError({ field: def.name, type: def.type, op: f.op, value: f.value });
          if (valueError) return { error: valueError };
        }
        const sortableFieldNames = entity.fields
          .filter((f) => f.sortable)
          .map((f) => f.name)
          .join(", ");
        for (const s of sort ?? []) {
          const def = byName.get(s.field);
          if (!def || !def.sortable) {
            return {
              error: `Field "${s.field}" is not available for sort on ${entity.type}. Sortable fields on ${entity.type}: [${sortableFieldNames || "none"}].`,
            };
          }
        }

        if (!svc) return { error: `Service not available for "${entity.type}".` };

        const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_LIST_LIMIT);

        // An inline hop is not a descriptor relationship, so it cannot be read
        // through the repository, and a scope with several paths is not one
        // relationship: both take the scope-predicate read below.
        const scopeRelKey =
          entity.scope?.path.length === 1 && !entity.scope.path[0].inline && !entity.scope.alternativePaths?.length
            ? entity.scope.path[0].key
            : undefined;
        const useScopedRead = !!ctx.scopeId && entity.scope?.rootType === ctx.scopeType;

        // Any other Cypher scope (several paths, an inline hop, a chain deeper
        // than one hop, or the root itself) goes INSIDE the read as a WHERE
        // condition, so the limit counts in-scope rows only. Reading first and
        // filtering afterwards clipped the list to whatever in-scope rows the
        // first limit+1 company-wide rows happened to hold. A service-scoped
        // type has no Cypher predicate and keeps the ScopeGuard.filter path.
        const scope = entity.scope;
        const scopeWhere: ExtraWhereCondition | undefined =
          useScopedRead && !scopeRelKey && scope && !scope.viaService
            ? {
                clause:
                  scope.path.length === 0
                    ? `${entity.nodeName}.id = $searchScopeRootId`
                    : buildScopeExists({ scope, alias: entity.nodeName, paramName: "searchScopeRootId" }),
                params: { searchScopeRootId: ctx.scopeId },
              }
            : undefined;

        // An unscoped or `scopeWhere` search prefers the service's
        // findRecordsWithWarnings hook, whose warnings come from the same search
        // as the records.
        const readRecords = async (extraWhere?: ExtraWhereCondition): Promise<any[]> => {
          const params = { filters, orderByFields: sort, limit: limit + 1, ...(extraWhere ? { extraWhere } : {}) };
          if (!hasSearchWarnings(svc)) return svc.findRecords(params);
          const found = await svc.findRecordsWithWarnings(params);
          searchWarnings = found.warnings ?? [];
          return found.records;
        };

        // A 1-hop scope is expressible as a relationship read, which reuses the
        // entity's own repository (and therefore its ownership rules). Every
        // other Cypher scope reads with `scopeWhere`; only a type without one
        // falls back to an unrestricted read plus a ScopeGuard filter.
        // Probe one extra record so truncation is visible to the model:
        // without this, a silently clipped list is reported as complete.
        // The scoped relationship read never sets ToolCallRecord.walkedEdge:
        // it runs on every scoped search, so counting it would silence the
        // graph node's traversal detector.
        const fetched =
          useScopedRead && scopeRelKey
            ? await svc.findRelatedRecords({
                relationship: scopeRelKey,
                id: ctx.scopeId!,
                filters,
                orderByFields: sort,
                limit: limit + 1,
              })
            : scopeWhere
              ? await this.backstopScope(entity.type, await readRecords(scopeWhere), ctx)
              : await this.filterInScope(entity.type, await readRecords(), ctx);
        const hasMore = fetched.length > limit;
        const records = hasMore ? fetched.slice(0, limit) : fetched;

        const applied: SearchEntitiesApplied = { filters, sort, limit };
        const built = await this.buildOutput(entity, records, ctx, localMaterialised, applied);
        // Warnings the service returned with the records (findRecordsWithWarnings); the key is omitted when empty.
        const output = searchWarnings.length ? { ...built, warnings: searchWarnings } : built;
        return hasMore
          ? {
              ...output,
              hasMore: true,
              note: truncationNote(limit),
            }
          : output;
      },
      recorder,
    );

    if (localMaterialised.length && recorder.length) {
      recorder[recorder.length - 1].materialised = localMaterialised;
    }
    return withFirstUseSchema(result, firstUseSchema);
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

  /**
   * Backstop for a `scopeWhere` read: the rows were already narrowed inside the
   * query, so ScopeGuard.filter keeps all of them. A row it drops means the
   * type's repository `find` (or its findRecordsWithWarnings) ignored
   * `extraWhere`: the row is still dropped, so the result stays in scope, and
   * the broken override is logged as an error.
   */
  private async backstopScope(type: string, records: any[], ctx: UserContext): Promise<any[]> {
    const kept = await this.filterInScope(type, records, ctx);
    if (kept.length < records.length) {
      this.logger.error(
        `search_entities: "${type}" returned ${records.length - kept.length} of ${records.length} row(s) outside scope ${ctx.scopeType} ${ctx.scopeId}; its find override ignores extraWhere. The rows were dropped.`,
      );
    }
    return kept;
  }

  private async buildOutput(
    entity: CatalogEntity,
    records: any[],
    ctx: UserContext,
    localMaterialised: Array<{ relName: string; count: number }>,
    applied: SearchEntitiesApplied,
  ) {
    const baseItems = records.map((r) => {
      const { fields, availableOnRead, generated } = this.formatter.build({
        entity,
        record: r,
        stage: "list",
        // Read per call: the registry sets it after building the tools.
        preserveMentions: ctx.preserveMentions === true,
        mentionRunHash: ctx.mentionRunHash,
        userModuleIds: ctx.userModuleIds,
      });
      return {
        id: r.id,
        type: entity.type,
        summary: entity.summary ? entity.summary(r) : String(r.name ?? r.id),
        fields,
        ...(availableOnRead ? { availableOnRead } : {}),
        ...(generated ? { generated } : {}),
        score: null as number | null,
      };
    });

    if (!entity.bridge) return { applied, items: baseItems };

    // Bridge fanout: each item is materialised. The `score` field is preserved
    // on the envelope so the search_entities response shape doesn't drift.
    const items = await Promise.all(
      baseItems.map(({ score, ...item }) =>
        materialiseBridge({
          bridge: entity,
          record: { id: item.id, fields: item.fields },
          ctx,
          deps: {
            catalog: this.catalog,
            registry: this.registry,
            scopeGuard: this.scopeGuard,
            formatter: this.formatter,
          },
          onMaterialised: (relName, count) => localMaterialised.push({ relName, count }),
        }).then((m) => ({ ...m, ...(item.generated ? { generated: item.generated } : {}), score })),
      ),
    );
    return { applied, items };
  }
}

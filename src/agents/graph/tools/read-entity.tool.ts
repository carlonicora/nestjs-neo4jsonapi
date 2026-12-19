import { Injectable, Logger } from "@nestjs/common";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { describeGate, ToolFactory, ToolCallRecord, UserContext, withFirstUseSchema } from "./tool.factory";
import { renderEntitySchema } from "./describe-entity.tool";
import { generatedFieldsIn, ToolFieldFormatterService } from "../services/field-formatting";
import { materialiseBridge } from "../services/materialise-bridge";
import { GraphCatalogService } from "../services/graph.catalog.service";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { ScopeGuard } from "../services/scope.guard";
import { isDetailFieldsSource } from "../../../common/interfaces/detail.fields.source.interface";
import {
  answersRelatedIds,
  externalSourceUnavailableResult,
  isExternalSourceUnavailableError,
} from "../../../common/interfaces/external.entity.source.interface";

/** Most related records one include returns. */
const INCLUDE_LIMIT = 50;

const inputSchema = z.object({
  type: z.string(),
  id: z.string(),
  include: z.array(z.string()).optional().describe("Relationship names to pull one-hop related records."),
});

export { inputSchema as readEntityInputSchema };

@Injectable()
export class ReadEntityTool {
  private readonly logger = new Logger(ReadEntityTool.name);

  constructor(
    private readonly factory: ToolFactory,
    private readonly catalog: GraphCatalogService,
    private readonly registry: EntityServiceRegistry,
    private readonly scopeGuard: ScopeGuard,
    // ToolFieldFormatterService is deliberately the LAST constructor parameter
    // so existing positional call sites keep working.
    private readonly formatter: ToolFieldFormatterService,
  ) {}

  build(ctx: UserContext, recorder: ToolCallRecord[], readIds?: Set<string>): DynamicStructuredTool {
    return new DynamicStructuredTool({
      name: "read_entity",
      description: "Fetches one record by id, optionally pulling related records across described relationships.",
      schema: inputSchema,
      func: async (input) => JSON.stringify(await this.invoke(input, ctx, recorder, readIds)),
    });
  }

  async invoke(
    input: z.infer<typeof inputSchema>,
    ctx: UserContext,
    recorder: ToolCallRecord[],
    readIds?: Set<string>,
  ): Promise<unknown> {
    const localMaterialised: Array<{ relName: string; count: number }> = [];
    // Set when this call is the first on an undescribed type and the caller opted into describe-on-first-use.
    let firstUseSchema: string | undefined;
    // Linked records the include returned, across all relationships — feeds
    // ToolCallRecord.walkedEdge for the graph node's traversal detector.
    let linkedRecords = 0;
    const result = await this.factory.capture(
      { tool: "read_entity", input },
      async () => {
        const entity = this.factory.resolveEntity(input.type, ctx);
        if ("error" in entity) return entity;
        const gate = describeGate(ctx, recorder, entity.type);
        if (gate === "first-use") firstUseSchema = renderEntitySchema(entity, this.factory.resolveService(entity.type));
        if (gate === "refuse") {
          return {
            error: `You must call describe_entity({ type: "${input.type}" }) before reading a ${input.type} record. The schema is included below — either call describe_entity({ type: "${input.type}" }) to record the contract and retry this read, or proceed using the listed fields and relationships. Never stop on this error.`,
            schema: renderEntitySchema(entity, this.factory.resolveService(entity.type)),
          };
        }

        // A repeat read of a record already fetched in full earlier in this
        // pass costs nothing further — checked before the (async) scope guard
        // and the record fetch itself (spec § "3b. read_entity dedup"). Scope
        // is one llm.call pass: the graph node clears readIds before every
        // retry pass, since a retry's message history no longer contains it.
        const dedupKey = `${input.type}:${input.id}`;
        if (readIds?.has(dedupKey)) {
          return {
            alreadyRead: true,
            note: "This record was already returned in full earlier in this conversation — reuse it. Do not call read_entity for it again.",
          };
        }

        const validRels = new Set(entity.relationships.map((r) => r.name));
        for (const name of input.include ?? []) {
          if (!validRels.has(name)) {
            return { error: `Relationship "${name}" is not available on ${entity.type}.` };
          }
        }

        const svc = this.factory.resolveService(entity.type);
        if (!svc) return { error: `Service not available for "${entity.type}".` };

        // An out-of-scope id must be indistinguishable from a non-existent
        // one, and must never cause the record to be read at all.
        if (ctx.scopeId && ctx.scopeType) {
          const inScope = await this.scopeGuard.isInScope({ type: entity.type, id: input.id, ctx });
          // Byte-identical to the missing-record message below: a different
          // string would tell the caller "this exists, in another scope".
          if (!inScope) return { error: `No ${entity.type} with id ${input.id}.` };
        }

        const record: any = await svc.findRecordById({ id: input.id });
        if (!record) return { error: `No ${entity.type} with id ${input.id}.` };

        const related: Record<string, any> = {};
        if (input.include?.length) {
          for (const name of input.include) {
            const rel = entity.relationships.find((r) => r.name === name)!;
            // A source whose edges do not live in the app database (an
            // ExternalEntitySource implementing findRelatedIds) supplies its own
            // related ids, already typed, for a polymorphic include — and for a
            // typed one only when it declares relatedIdsForEveryRelationship.
            // The same rule traverse applies.
            if (answersRelatedIds(svc, rel)) {
              let items: Array<{ id: string; type: string; summary: string }>;
              try {
                const pairs = await svc.findRelatedIds({
                  id: input.id,
                  cypherLabel: rel.cypherLabel,
                  limit: INCLUDE_LIMIT,
                  relationship: { name: rel.name, direction: rel.polymorphic ? "both" : rel.cypherDirection },
                });
                items = await this.readTypedPairs(
                  pairs.slice(0, INCLUDE_LIMIT).map((p) => ({ id: p.id, type: p.type ?? rel.targetType })),
                  ctx,
                );
              } catch (e) {
                if (!isExternalSourceUnavailableError(e)) throw e;
                related[name] = externalSourceUnavailableResult(e);
                continue;
              }
              linkedRecords += items.length;
              related[name] = items;
              continue;
            }
            const targetSvc = this.factory.resolveService(rel.targetType);
            if (!targetSvc) {
              related[name] = { error: `Service for ${rel.targetType} not available.` };
              continue;
            }
            // Use edge-based lookup so this works for relationships that are
            // reverse-only on the catalog (not declared on the target descriptor).
            const targetDirection: "in" | "out" = rel.cypherDirection === "out" ? "in" : "out";
            let records: any[];
            try {
              records = await this.filterInScope(
                rel.targetType,
                await targetSvc.findRelatedRecordsByEdge({
                  cypherLabel: rel.cypherLabel,
                  cypherDirection: targetDirection,
                  relatedLabel: entity.labelName,
                  relatedId: input.id,
                  limit: INCLUDE_LIMIT,
                }),
                ctx,
              );
            } catch (e) {
              // An external target that did not answer fails this relationship
              // only: the record itself was read, and the other includes stand.
              if (!isExternalSourceUnavailableError(e)) throw e;
              related[name] = externalSourceUnavailableResult(e);
              continue;
            }
            linkedRecords += records.length;
            const targetEntity = this.factory.resolveEntity(rel.targetType, ctx);
            const summariser =
              "error" in targetEntity
                ? (d: any) => String(d.id)
                : (targetEntity.summary ?? ((d: any) => String(d.name ?? d.id)));
            related[name] = records.map((r) => ({
              id: r.id,
              type: rel.targetType,
              summary: summariser(r),
            }));
          }
        }

        const { fields: baseFields } = this.formatter.build({
          entity,
          record,
          stage: "detail",
          // Read per call: the registry sets it after building the tools.
          preserveMentions: ctx.preserveMentions === true,
          mentionRunHash: ctx.mentionRunHash,
          userModuleIds: ctx.userModuleIds,
        });

        // Detail fields (chat.detailFields): values the type's service supplies on a
        // single-record read only. Assigned onto baseFields so the bridge path and the
        // plain path both carry them. A failing hook never fails the read.
        if (entity.detailFields?.length && isDetailFieldsSource(svc)) {
          try {
            const values = await svc.readDetailFields({ record });
            for (const f of entity.detailFields) {
              const value = values?.[f.name];
              if (value === undefined || value === null || value === "") continue;
              baseFields[f.name] = value;
            }
          } catch (e) {
            this.logger.warn(
              `read_entity detail fields failed for ${entity.type} ${input.id}: ${(e as Error).message}`,
            );
          }
        }

        // AI-written fields in the output, computed after the detail fields land so
        // a generated detail field is marked too.
        const generated = generatedFieldsIn(entity, baseFields);
        const generatedMarker = generated.length ? { generated } : {};

        // Bridge fanout: if this entity is a bridge, replace the bare payload with
        // the materialised one. The existing `include` block (if any) stacks on top
        // as a sibling `related` map — it carries summary refs, while the bridge
        // fanout fills full records at the top level. They do not collide.
        if (entity.bridge) {
          const materialised = await materialiseBridge({
            bridge: entity,
            record: { id: record.id, fields: baseFields },
            ctx,
            deps: {
              catalog: this.catalog,
              registry: this.registry,
              scopeGuard: this.scopeGuard,
              formatter: this.formatter,
            },
            onMaterialised: (relName, count) => localMaterialised.push({ relName, count }),
          });
          // Armed only on a successful read (spec § "3b. read_entity dedup").
          readIds?.add(dedupKey);
          return input.include?.length
            ? { ...materialised, ...generatedMarker, related }
            : { ...materialised, ...generatedMarker };
        }

        // Armed only on a successful read (spec § "3b. read_entity dedup").
        readIds?.add(dedupKey);
        return {
          id: record.id,
          type: entity.type,
          fields: baseFields,
          ...generatedMarker,
          ...(input.include?.length ? { related } : {}),
        };
      },
      recorder,
    );

    // Attach materialised summary to the recorder entry that capture() just pushed.
    if (localMaterialised.length && recorder.length) {
      recorder[recorder.length - 1].materialised = localMaterialised;
    }
    if (linkedRecords > 0 && recorder.length) {
      recorder[recorder.length - 1].walkedEdge = true;
    }
    return withFirstUseSchema(result, firstUseSchema);
  }

  /**
   * Read typed (id, type) pairs through each type's own service, grouped by
   * type, then scope-filter per type — mirrors traverse's polymorphic read.
   * A type that is unknown or module-gated, or a record that is missing or out
   * of scope, is dropped silently.
   */
  private async readTypedPairs(
    pairs: Array<{ id: string; type: string }>,
    ctx: UserContext,
  ): Promise<Array<{ id: string; type: string; summary: string }>> {
    const idsByType = new Map<string, string[]>();
    const seenIds = new Set<string>();
    for (const pair of pairs) {
      if (seenIds.has(pair.id)) continue;
      seenIds.add(pair.id);
      idsByType.set(pair.type, [...(idsByType.get(pair.type) ?? []), pair.id]);
    }

    const items: Array<{ id: string; type: string; summary: string }> = [];
    for (const [type, ids] of idsByType) {
      const targetEntity = this.factory.resolveEntity(type, ctx);
      if ("error" in targetEntity) continue;
      const targetSvc = this.factory.resolveService(type);
      if (!targetSvc) continue;
      // One read for every id of this type: the service may answer them in one call.
      const records: any[] = (await targetSvc.findRecordsByIds({ ids })).map((found) => found.record);
      const summariser = targetEntity.summary ?? ((d: any) => String(d.name ?? d.id));
      for (const record of await this.filterInScope(type, records, ctx)) {
        items.push({ id: record.id, type, summary: summariser(record) });
      }
    }
    return items;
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

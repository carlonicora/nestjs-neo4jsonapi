import { Injectable } from "@nestjs/common";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { isFieldWritable, isRelationshipWritable } from "../services/writable.rules";
import { ToolFactory, ToolCallRecord, UserContext } from "./tool.factory";
import { allowedFilterOperators, serviceFilterCapabilities } from "../services/filter-operators";
import { EntityDescription, renderCompactDescriptions } from "../services/compact-description";
import type { CatalogEntity, CatalogField } from "../interfaces/graph.catalog.interface";
import type { ExternalFilterCapability } from "../../../common/interfaces/external.entity.source.interface";

/**
 * Size limit, in approximate tokens (characters / 4), of the compact catalog
 * an agent puts in its system prompt (the responder lookup and the operator).
 * A user whose readable types render within it gets every description up
 * front and no describe-first gate on those types; above it the agent
 * describes on demand and keeps the gate. A library constant, not a setting.
 * Measured on the operator up to a 41,000-token catalog (96 types) with no
 * loss of answer quality; the largest app catalog today is about 34,000.
 */
export const UPFRONT_CATALOG_MAX_TOKENS = 45_000;

const inputSchema = z.object({
  type: z.string().describe("Entity type name from the graph map."),
});

export { inputSchema as describeEntityInputSchema };

/**
 * Input of the model-facing tool: one type, or several described together in
 * one call. The MCP tool keeps the single-type {@link describeEntityInputSchema}.
 */
const toolInputSchema = z.object({
  type: z.string().optional().describe("Entity type name from the graph map. Use this for one type."),
  types: z
    .array(z.string())
    .optional()
    .describe("Several entity type names from the graph map, described together in one call."),
});

/** What `describe_entity` returns for several types: one text covering all of them. */
export interface DescribeEntitiesResult {
  types: string[];
  /** `renderCompactDescriptions(descriptions, { standalone: true })`. */
  schema: string;
  /** Per requested type that is unknown or not readable: the factory's error text. */
  errors?: Record<string, string>;
}

/**
 * The filter operators a field accepts. When the service declares capabilities
 * they win: exactly the operators listed for the field (none when it is not
 * listed). Otherwise those of its type, and none for a non-filterable field.
 */
function filterOperators(field: CatalogField, capabilities: ExternalFilterCapability[] | undefined): string[] {
  if (!capabilities && !field.filterable) return [];
  return allowedFilterOperators(field, capabilities);
}

/**
 * The structured description of one catalog type: what the model may filter,
 * sort, read and write on it. `capabilities` are the filter capabilities of the
 * type's service (`serviceFilterCapabilities`), `undefined` when it declares none.
 * Shared by `describe_entity` and the describe-first refusals of the read tools,
 * so both show the same contract.
 */
export function describeCatalogEntity(
  entity: CatalogEntity,
  capabilities: ExternalFilterCapability[] | undefined,
): EntityDescription {
  // The write tools refuse anything not marked writable here, so the model
  // must be TOLD which fields and relationships it may set — without this
  // it fills system-generated fields and read-only traversals, and the
  // refusal only lands after the user has approved the action. Omitted
  // entirely for a read-only type: a host that opts nothing in sees the
  // response it has always seen.
  const writable = entity.writable === true;
  // The link marks below are given only on relationships the type lists as
  // writable. A to-one relationship is marked `single` only when the type uses
  // one of the new options (linksOnly or single), so an app that sets none of
  // them sees exactly the description it has always seen.
  const listed = new Set(entity.writableRelationships ?? []);
  const singles = entity.singleRelationships ?? [];
  const marksToOne = entity.linksOnly === true || singles.length > 0;
  // A service whose records live outside the app database may support
  // fewer filters than the field types allow; advertise only those.
  // When it declares capabilities, a field is filterable only if it has operators.
  return {
    type: entity.type,
    description: entity.description,
    ...(entity.linksOnly ? { linksOnly: true as const } : {}),
    fields: entity.fields.map((f) => {
      const operators = filterOperators(f, capabilities);
      const values = capabilities?.find((c) => c.field === f.name)?.values;
      return {
        name: f.name,
        type: f.type,
        description: f.description,
        filterable: capabilities ? operators.length > 0 : f.filterable,
        sortable: f.sortable,
        operators,
        ...(values?.length ? { values: [...values] } : {}),
        ...(f.kind ? { kind: f.kind } : {}),
        // A richtext field is READ as markdown (the tool layer renders the
        // stored BlockNote document), so it must be WRITTEN as markdown too —
        // the write tools convert it back. Without saying so the model has no
        // way to know the two directions match.
        ...(f.kind?.type === "richtext" ? { format: "markdown" as const } : {}),
        ...(entity.list ? { stage: entity.list.includes(f.name) ? ("list" as const) : ("detail" as const) } : {}),
        ...(writable ? { writable: isFieldWritable(entity, f.name) } : {}),
      };
    }),
    relationships: entity.relationships.map((r) => {
      // A page link the bound writer can add: linkable, never unlinkable,
      // whether or not the type itself is writable.
      if (r.createOnly) {
        return {
          name: r.name,
          targetType: r.targetType,
          cardinality: r.cardinality,
          description: r.description,
          writable: true,
          createOnly: true as const,
        };
      }
      const isListed = listed.has(r.name);
      const single = isListed && (singles.includes(r.name) || (r.cardinality === "one" && marksToOne));
      return {
        name: r.name,
        targetType: r.targetType,
        cardinality: r.cardinality,
        description: r.description,
        ...(writable ? { writable: isRelationshipWritable(entity, r) } : {}),
        ...(single ? { single: true as const } : {}),
        ...(isListed && r.edgeFields?.length ? { edgeFields: r.edgeFields.map((field) => ({ ...field })) } : {}),
      };
    }),
    // Detail fields are filled by the type's service on read_entity only: they
    // cannot be filtered, sorted, searched or listed, so they stay out of `fields`.
    ...(entity.detailFields?.length
      ? {
          detailFields: entity.detailFields.map((f) => ({
            name: f.name,
            type: f.type,
            description: f.description,
            availableOn: "read_entity" as const,
          })),
        }
      : {}),
    ...(entity.bridge ? { bridge: { materialiseTo: [...entity.bridge.materialiseTo] } } : {}),
  };
}

/**
 * The compact, standalone schema text of one catalog type, exactly as
 * `describe_entity` returns it. `service` is the type's registered service
 * (its filter capabilities decide the operators). Carried by the describe-first
 * refusals of read_entity, search_entities and traverse.
 */
export function renderEntitySchema(entity: CatalogEntity, service: unknown): string {
  return renderCompactDescriptions([describeCatalogEntity(entity, serviceFilterCapabilities(service))], {
    standalone: true,
  });
}

/** What `describe_entity` returns for a known type: the compact, self-contained text form. */
export interface DescribeEntityResult {
  type: string;
  /** `renderCompactDescriptions([description], { standalone: true })`. */
  schema: string;
}

/**
 * What the MCP `describe_entity` tool returns for a known type: the structured
 * description of {@link DescribeEntityTool.buildDescription} (fields with their
 * filter operators, relationships with their cardinality, detail fields, bridge)
 * plus the same compact `schema` text the operator tool returns. An MCP client
 * reads the fields as data; a model can read the text.
 */
export interface McpDescribeEntityResult extends EntityDescription {
  /** `renderCompactDescriptions([description], { standalone: true })`. */
  schema: string;
}

/**
 * The `describe_entity` tool: the fields, relationships, filter operators and
 * writable parts of one entity type, returned as `{ type, schema }` where
 * `schema` is the compact text of {@link renderCompactDescriptions} rendered
 * standalone (it defines every shared part it refers to). An unknown or
 * inaccessible type returns the factory's `{ error, suggestion? }` object.
 *
 * {@link DescribeEntityTool.buildDescription} returns the structured form, for
 * callers that render several types together.
 */
@Injectable()
export class DescribeEntityTool {
  constructor(private readonly factory: ToolFactory) {}

  build(ctx: UserContext, recorder: ToolCallRecord[]): DynamicStructuredTool {
    return new DynamicStructuredTool({
      name: "describe_entity",
      description: "Returns the described fields and relationships for an entity type.",
      schema: toolInputSchema,
      func: async (input) => {
        const names = [...new Set([...(input.type ? [input.type] : []), ...(input.types ?? [])])];
        if (names.length === 1) return JSON.stringify(await this.invoke({ type: names[0] }, ctx, recorder));
        return JSON.stringify(await this.invokeMany(names, ctx, recorder));
      },
    });
  }

  /**
   * Several types in one call: one compact text covering every readable type
   * asked for, and the error of each one that is not. Recorded as a single
   * describe_entity call whose input lists the types that were described, so
   * the describe-first gate of the read tools sees each of them.
   */
  async invokeMany(
    names: string[],
    ctx: UserContext,
    recorder: ToolCallRecord[],
  ): Promise<DescribeEntitiesResult | { error: string }> {
    if (!names.length) return { error: "Give the type to describe in type, or several in types." };
    const descriptions: EntityDescription[] = [];
    const errors: Record<string, string> = {};
    for (const name of names) {
      const description = this.buildDescription(name, ctx);
      if ("error" in description) errors[name] = description.error;
      else descriptions.push(description);
    }
    const types = descriptions.map((d) => d.type);
    return this.factory.capture(
      { tool: "describe_entity", input: { types } },
      async () => ({
        types,
        schema: descriptions.length ? renderCompactDescriptions(descriptions, { standalone: true }) : "",
        ...(Object.keys(errors).length ? { errors } : {}),
      }),
      recorder,
    );
  }

  /** The structured description of `type` for this user, or the factory's error object. */
  buildDescription(type: string, ctx: UserContext): EntityDescription | { error: string; suggestion?: string } {
    const entity = this.factory.resolveEntity(type, ctx);
    if ("error" in entity) return entity;
    return describeCatalogEntity(entity, serviceFilterCapabilities(this.factory.resolveService(entity.type)));
  }

  /**
   * The compact catalog of every type this user can read, for a caller that
   * gives the model all descriptions up front (the responder lookup). Types are
   * sorted by name and rendered together with `{ standalone: false }`, so the
   * text depends only on `ctx.userModuleIds` and is byte-identical across
   * calls for the same modules. `types` lists the rendered types (the
   * pre-described set of {@link UserContext.preDescribedTypes});
   * `approxTokens` is `Math.ceil(text.length / 4)`.
   */
  renderCatalog(ctx: UserContext): { text: string; types: string[]; approxTokens: number } {
    const descriptions: EntityDescription[] = [];
    for (const type of [...this.factory.accessibleTypes(ctx)].sort()) {
      const description = this.buildDescription(type, ctx);
      if (!("error" in description)) descriptions.push(description);
    }
    const text = descriptions.length ? renderCompactDescriptions(descriptions, { standalone: false }) : "";
    return { text, types: descriptions.map((d) => d.type), approxTokens: Math.ceil(text.length / 4) };
  }

  /**
   * The map of every type this user can read, for a caller whose full catalog
   * ({@link renderCatalog}) is over its size limit: one line per type with its
   * description, then one line per relationship with its target type and
   * cardinality. No fields. Types and relationships are sorted by name, so the
   * text depends only on `ctx.userModuleIds`. `approxTokens` is
   * `Math.ceil(text.length / 4)`.
   */
  renderMap(ctx: UserContext): { text: string; types: string[]; approxTokens: number } {
    const descriptions: EntityDescription[] = [];
    for (const type of [...this.factory.accessibleTypes(ctx)].sort()) {
      const description = this.buildDescription(type, ctx);
      if (!("error" in description)) descriptions.push(description);
    }
    if (!descriptions.length) return { text: "", types: [], approxTokens: 0 };
    const typeLines = descriptions.map((d) => {
      const bridge = d.bridge ? " (bridge, materialiseTo: " + d.bridge.materialiseTo.join(", ") + ")" : "";
      return "- " + d.type + ": " + d.description + bridge;
    });
    const relationshipLines = descriptions.flatMap((d) =>
      [...d.relationships]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((r) => "- " + d.type + "." + r.name + " -> " + r.targetType + " (" + r.cardinality + ")"),
    );
    const text = [
      "Types:",
      ...typeLines,
      "",
      "Relationships (type.relationship -> target type):",
      ...relationshipLines,
    ].join("\n");
    return { text, types: descriptions.map((d) => d.type), approxTokens: Math.ceil(text.length / 4) };
  }

  /**
   * The MCP form of `describe_entity`: the structured description of `type`
   * plus its compact `schema` text (the exact text {@link invoke} returns).
   * Recorded through the factory like {@link invoke}, so the describe-first
   * gate of the read tools sees it. An unknown or inaccessible type returns
   * the factory's `{ error, suggestion? }` object.
   */
  async invokeForMcp(
    input: z.infer<typeof inputSchema>,
    ctx: UserContext,
    recorder: ToolCallRecord[],
  ): Promise<McpDescribeEntityResult | { error: string; suggestion?: string }> {
    return this.factory.capture(
      { tool: "describe_entity", input },
      async () => {
        const description = this.buildDescription(input.type, ctx);
        if ("error" in description) return description;
        return {
          ...description,
          schema: renderCompactDescriptions([description], { standalone: true }),
        };
      },
      recorder,
    );
  }

  async invoke(
    input: z.infer<typeof inputSchema>,
    ctx: UserContext,
    recorder: ToolCallRecord[],
  ): Promise<DescribeEntityResult | { error: string; suggestion?: string }> {
    return this.factory.capture(
      { tool: "describe_entity", input },
      async () => {
        const description = this.buildDescription(input.type, ctx);
        if ("error" in description) return description;
        return {
          type: description.type,
          schema: renderCompactDescriptions([description], { standalone: true }),
        };
      },
      recorder,
    );
  }
}

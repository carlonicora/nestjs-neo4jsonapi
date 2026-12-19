import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { CatalogEntity, CatalogRelationship } from "../../agents/graph/interfaces/graph.catalog.interface";
import { GraphCatalogService } from "../../agents/graph/services/graph.catalog.service";
import { ScopeGuard } from "../../agents/graph/services/scope.guard";
import {
  buildLinkPatch,
  currentLinkLabels,
  readCurrentLinks,
  singleLinkRefusal,
  validateTypedLink,
} from "../../agents/graph/services/link.patch";
import {
  isSingleLink,
  linksOnlyRefusal,
  relationshipRejectionMessage,
} from "../../agents/graph/services/writable.rules";
import { convertRichtextFields, RICHTEXT_HINT } from "../../agents/graph/services/richtext.write";
import { EntityServiceRegistry } from "../../common/registries/entity.service.registry";
import { BlockNoteService } from "../../core/blocknote/services/blocknote.service";
import type { JsonApiDTOData } from "../../core/neo4j/abstracts/abstract.service";
import { RbacPermissionService } from "../../foundations/rbac/services/rbac-permission.service";
import type { McpToolDefinition, McpToolResult, McpUserContext } from "../interfaces/mcp.tool.interface";
import { mcpError, mcpFlatError } from "./mcp.errors";

/** Params of add_relationship / remove_relationship. `edgeFields` is add-only. */
interface McpLinkParams {
  type: string;
  id: string;
  relationship: string;
  relatedType: string;
  relatedIds: string[];
  edgeFields?: Record<string, unknown>[];
}

type EntityService = NonNullable<ReturnType<EntityServiceRegistry["get"]>>;

const UPDATE_SEMANTICS =
  "Partial update: only the attributes you provide are changed; omitted attributes and all relationships are left untouched. Use add_relationship/remove_relationship to change relationships.";

/**
 * MCP write executors (C4): create/update entities and add/remove to-many
 * relationship items for any JSON:API type registered in EntityServiceRegistry.
 *
 * Every write is gated by the catalog (type visible to the user's modules and
 * declared `chat.writable`) and RBAC (`create`/`update` permission on the entity's module), dispatched through
 * the framework's `AbstractService.*FromDTO` path (never hand-built JSON:API
 * beyond the `JsonApiDTOData` framework type). Audit is NOT performed here:
 * `AbstractService.create/put` audits internally when the concrete entity
 * service injects AuditService, so MCP writes audit exactly like HTTP writes.
 */
@Injectable()
export class McpEntityWriteService {
  constructor(
    private readonly registry: EntityServiceRegistry,
    private readonly catalog: GraphCatalogService,
    private readonly rbac: RbacPermissionService,
    /**
     * Optional in the TYPE signature only, so unit tests can construct the three
     * collaborators they exercise. Nest has no notion of `?` and still resolves
     * it from BlockNoteModule (imported by McpModule) — a missing provider fails
     * loudly at boot rather than silently storing markdown in a rich-text field.
     */
    private readonly blockNote?: BlockNoteService,
    /**
     * Optional in the TYPE signature only, like `blockNote`. Nest resolves it
     * from GraphModule (exported through AgentsModule). It keeps a link-rule
     * link inside the source record's scope root (e.g. its campaign).
     */
    private readonly scopeGuard?: ScopeGuard,
  ) {}

  /**
   * Whether the user's catalog holds at least one type the write tools can act
   * on: a type visible to `ctx.userModuleIds` whose descriptor declares
   * `chat.writable` (boolean or object form). McpGenericToolsService lists the
   * four generic write tools only when this returns true, so a server with no
   * writable type exposes no write tool that would only answer `not_writable`.
   *
   * @param ctx - The authenticated MCP user context.
   * @returns `true` when one visible type is `chat.writable`, else `false`.
   */
  hasWritableTypes(ctx: McpUserContext): boolean {
    return this.catalog
      .getAccessibleTypes(ctx.userModuleIds)
      .some((type) => this.catalog.getEntityDetail(type, ctx.userModuleIds)?.writable === true);
  }

  /**
   * The four write McpToolDefinitions (all `readOnly: false`) with hand-written
   * JSON Schemas matching the C4 method params. Consumed by McpGenericToolsService.
   */
  buildTools(ctx: McpUserContext): McpToolDefinition[] {
    const typeProperty = {
      type: "string",
      description: 'JSON:API entity type (plural, e.g. "orders"). Call describe_entity first for the field list.',
    };
    const idProperty = { type: "string", description: "The id of the target record." };
    return [
      {
        name: "create_entity",
        description:
          "Create a new record of the given JSON:API entity type. " +
          "Call describe_entity first to learn the valid attributes and relationships. " +
          RICHTEXT_HINT,
        inputSchema: {
          type: "object",
          properties: {
            type: typeProperty,
            attributes: {
              type: "object",
              description: "Attribute values keyed by field name (see describe_entity).",
            },
            relationships: {
              type: "object",
              description: "Optional JSON:API relationships keyed by relationship name.",
              additionalProperties: {
                type: "object",
                properties: {
                  data: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { type: { type: "string" }, id: { type: "string" } },
                      required: ["type", "id"],
                    },
                  },
                },
                required: ["data"],
              },
            },
          },
          required: ["type", "attributes"],
        },
        readOnly: false,
        execute: (input, ctx) =>
          this.createEntity(
            input as {
              type: string;
              attributes: Record<string, unknown>;
              relationships?: Record<string, { data: Array<{ type: string; id: string }> }>;
            },
            ctx,
          ),
      },
      {
        name: "update_entity",
        description: `Update an existing record. ${UPDATE_SEMANTICS} ${RICHTEXT_HINT}`,
        inputSchema: {
          type: "object",
          properties: {
            type: typeProperty,
            id: idProperty,
            attributes: {
              type: "object",
              description: `The attribute values to change. ${UPDATE_SEMANTICS}`,
            },
          },
          required: ["type", "id", "attributes"],
        },
        readOnly: false,
        execute: (input, ctx) =>
          this.updateEntity(input as { type: string; id: string; attributes: Record<string, unknown> }, ctx),
      },
      {
        name: "add_relationship",
        description:
          "Add one or more related records to a to-many relationship of an existing record. " +
          "Call describe_entity first for the relationship names.",
        inputSchema: {
          type: "object",
          properties: {
            type: typeProperty,
            id: idProperty,
            relationship: { type: "string", description: "Relationship name on the entity (see describe_entity)." },
            relatedType: { type: "string", description: "JSON:API type of the related records." },
            relatedIds: { type: "array", items: { type: "string" }, minItems: 1 },
            ...(this.hasLinkRuleEdgeFields(ctx)
              ? {
                  edgeFields: {
                    type: "array",
                    items: { type: "object" },
                    description:
                      "Values stored on each new link, for a relationship with edge fields (see describe_entity): one object per id in relatedIds, in the same order, keyed by edge-field name.",
                  },
                }
              : {}),
          },
          required: ["type", "id", "relationship", "relatedType", "relatedIds"],
        },
        readOnly: false,
        execute: (input, ctx) => this.addRelationship(input as unknown as McpLinkParams, ctx),
      },
      {
        name: "remove_relationship",
        description: "Remove one or more related records from a to-many relationship of an existing record.",
        inputSchema: {
          type: "object",
          properties: {
            type: typeProperty,
            id: idProperty,
            relationship: { type: "string", description: "Relationship name on the entity (see describe_entity)." },
            relatedType: { type: "string", description: "JSON:API type of the related records." },
            relatedIds: { type: "array", items: { type: "string" }, minItems: 1 },
          },
          required: ["type", "id", "relationship", "relatedType", "relatedIds"],
        },
        readOnly: false,
        execute: (input, ctx) =>
          this.removeRelationship(
            input as { type: string; id: string; relationship: string; relatedType: string; relatedIds: string[] },
            ctx,
          ),
      },
    ];
  }

  /** Create a new entity of the given type. RBAC action: `create`. */
  async createEntity(
    params: {
      type: string;
      attributes: Record<string, unknown>;
      relationships?: Record<string, { data: Array<{ type: string; id: string }> }>;
    },
    ctx: McpUserContext,
  ): Promise<McpToolResult> {
    const gate = await this.gate(params.type, "create", ctx);
    if ("error" in gate) return gate.error;
    const { entity, service } = gate;
    const invalid = this.unknownAttributes(entity, params.attributes);
    if (invalid) return invalid;
    const single = this.singleLinkOverflow(entity, params.relationships);
    if (single) return single;
    try {
      // A rich-text field is read as markdown (the tool layer renders the stored
      // BlockNote document for the model), so the model writes markdown back.
      // Storing it verbatim leaves a record the frontend cannot render, so it is
      // converted to a BlockNote document here, after validation.
      const attributes = await convertRichtextFields(this.blockNote, entity, params.attributes);
      const data: JsonApiDTOData = {
        id: randomUUID(),
        type: params.type,
        attributes,
        ...(params.relationships ? { relationships: params.relationships } : {}),
      };
      const result = await service.createFromDTO({ data: await service.restrictWrites(data) });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      return mcpError(e);
    }
  }

  /**
   * Update an existing entity. RBAC action: `update`.
   *
   * PATCH semantics via `patchFromDTO` — only the provided attributes change.
   * Deliberately NOT `putFromDTO`: the framework's PUT maps every descriptor
   * relationship and treats the ones absent from the DTO as "delete all
   * edges". The HTTP path is safe because the frontend model always sends the
   * complete relationship set on PUT, but an MCP caller sends attributes only —
   * a PUT here would silently strip every mutable relationship off the record.
   */
  async updateEntity(
    params: { type: string; id: string; attributes: Record<string, unknown> },
    ctx: McpUserContext,
  ): Promise<McpToolResult> {
    const gate = await this.gate(params.type, "update", ctx);
    if ("error" in gate) return gate.error;
    const { entity, service } = gate;
    const invalid = this.unknownAttributes(entity, params.attributes);
    if (invalid) return invalid;
    try {
      const before = await service.findRecordById({ id: params.id });
      if (!before) return mcpFlatError("not_found", `No ${params.type} record with id ${params.id}.`);
      // Markdown in a rich-text field becomes a BlockNote document; see createEntity.
      const attributes = await convertRichtextFields(this.blockNote, entity, params.attributes);
      const data: JsonApiDTOData = { id: params.id, type: params.type, attributes };
      const result = await service.patchFromDTO({ data: await service.restrictWrites(data) });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      return mcpError(e);
    }
  }

  /**
   * Add items to a to-many relationship. RBAC action: `update`.
   *
   * On a links-only type, and for a relationship listed as single on any type,
   * the assistant's link rules apply and the write is one `patchFromDTO`; see
   * {@link writeTypedLink}. Every other link keeps the add helper.
   */
  async addRelationship(params: McpLinkParams, ctx: McpUserContext): Promise<McpToolResult> {
    const gate = await this.gate(params.type, "update", ctx, "links");
    if ("error" in gate) return gate.error;
    const { entity, service } = gate;
    const relationship = entity.relationships.find((candidate) => candidate.name === params.relationship);
    if (this.followsLinkRules(entity, relationship)) {
      return this.writeTypedLink({ entity, service, relationship, params, mode: "link", ctx });
    }
    try {
      const data = params.relatedIds.map((id) => ({ type: params.relatedType, id }));
      // Restricted edge meta the user may not update never reaches the write.
      const restricted = await service.restrictWrites({
        id: params.id,
        type: params.type,
        relationships: { [params.relationship]: { data } },
      });
      const result = await service.addToRelationshipFromDTO({
        id: params.id,
        relationship: params.relationship,
        data: restricted.relationships?.[params.relationship]?.data as typeof data,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      return mcpError(e);
    }
  }

  /**
   * Remove items from a to-many relationship. RBAC action: `update`. Same split
   * as {@link addRelationship}; a single link is never removed.
   */
  async removeRelationship(params: McpLinkParams, ctx: McpUserContext): Promise<McpToolResult> {
    const gate = await this.gate(params.type, "update", ctx, "links");
    if ("error" in gate) return gate.error;
    const { entity, service } = gate;
    const relationship = entity.relationships.find((candidate) => candidate.name === params.relationship);
    if (this.followsLinkRules(entity, relationship)) {
      return this.writeTypedLink({ entity, service, relationship, params, mode: "unlink", ctx });
    }
    try {
      const data = params.relatedIds.map((id) => ({ type: params.relatedType, id }));
      const result = await service.removeFromRelationshipFromDTO({
        id: params.id,
        relationship: params.relationship,
        data,
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      return mcpError(e);
    }
  }

  /** A links-only type, or a relationship the type lists as single. */
  private followsLinkRules(entity: CatalogEntity, relationship: CatalogRelationship | undefined): boolean {
    if (entity.linksOnly) return true;
    return !!relationship && (entity.singleRelationships ?? []).includes(relationship.name);
  }

  /**
   * A typed link or unlink under the assistant's rules: listed relationships
   * only, the typed refusals, single links replacing on add and refused on
   * remove, required edge fields. The write is ONE `patchFromDTO` with the
   * relationship's full new list — the manual editors' path, so the host
   * service's save follow-ups run. MCP never writes page links.
   */
  private async writeTypedLink(params: {
    entity: CatalogEntity;
    service: EntityService;
    relationship: CatalogRelationship | undefined;
    params: McpLinkParams;
    mode: "link" | "unlink";
    ctx: McpUserContext;
  }): Promise<McpToolResult> {
    const { entity, service, relationship, mode, ctx } = params;
    const input = params.params;
    if (!relationship) {
      return mcpFlatError(
        "not_writable",
        `Relationship "${input.relationship}" is not available on ${entity.type}. Valid relationships: [${entity.relationships
          .map((candidate) => candidate.name)
          .join(", ")}].`,
      );
    }
    if (relationship.polymorphic) {
      return mcpFlatError(
        "not_writable",
        `Relationship "${relationship.name}" on ${entity.type} is read-only and cannot be written.`,
      );
    }
    const rejection = relationshipRejectionMessage(entity, relationship);
    if (rejection) return mcpFlatError("not_writable", rejection);
    if (input.relatedType !== relationship.targetType) {
      return mcpFlatError(
        "not_writable",
        `Relationship "${relationship.name}" on ${entity.type} links ${relationship.targetType} records.`,
      );
    }

    const targetIds = Array.isArray(input.relatedIds) ? input.relatedIds.map((id) => String(id)) : [];
    if (!targetIds.length) return mcpFlatError("validation_failed", "relatedIds must contain at least one id.");
    const single = isSingleLink(entity, relationship);
    if (single && (mode === "unlink" || targetIds.length !== 1)) {
      return mcpFlatError("single_link", singleLinkRefusal(entity, relationship, mode));
    }

    try {
      const found = await service.findRecordById({ id: input.id });
      if (!found) return mcpFlatError("not_found", `No ${entity.type} record with id ${input.id}.`);
      const record = found as unknown as Record<string, unknown>;
      const current = readCurrentLinks(record, relationship);
      const edgeFields = mode === "link" ? (input.edgeFields ?? undefined) : undefined;
      const refusal = validateTypedLink({
        entity,
        relationship,
        id: input.id,
        mode,
        current,
        targetIds,
        edgeFields,
        labels: currentLinkLabels(record, relationship),
      });
      if (refusal) return mcpFlatError("not_writable", refusal);
      if (mode === "link") {
        const missing = await this.missingTargets({
          entity,
          id: input.id,
          targetType: relationship.targetType,
          targetIds,
          ctx,
        });
        if (missing) return missing;
      }

      const result = await service.patchFromDTO({
        data: await service.restrictWrites(
          buildLinkPatch({ entity, relationship, id: input.id, mode, current, targetIds, edgeFields, single }),
        ),
      });
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (e) {
      return mcpError(e);
    }
  }

  /**
   * Refuses, before anything is written, a link whose target record cannot be
   * read (missing, or outside the caller's company) or sits under another scope
   * root than the source record (e.g. another campaign), as the assistant does.
   * MCP has no run scope, so the source record's own root is the scope.
   */
  private async missingTargets(params: {
    entity: CatalogEntity;
    id: string;
    targetType: string;
    targetIds: string[];
    ctx: McpUserContext;
  }): Promise<McpToolResult | null> {
    const { entity, targetType, targetIds, ctx } = params;
    const targetService = this.registry.get(targetType);
    if (!targetService) return mcpFlatError("unknown_type", `No service registered for ${targetType}.`);
    for (const targetId of targetIds) {
      if (!(await targetService.findRecordById({ id: targetId }))) {
        return mcpFlatError("not_found", `No ${targetType} record with id ${targetId}.`);
      }
    }

    const rootType = entity.scope?.rootType;
    if (!this.scopeGuard || !rootType) return null;
    const rootId = await this.scopeGuard.findRootId({
      type: entity.type,
      id: params.id,
      userModuleIds: ctx.userModuleIds,
    });
    if (!rootId) return null;
    const scoped = { ...ctx, scopeId: rootId, scopeType: rootType };
    for (const targetId of targetIds) {
      if (!(await this.scopeGuard.isInScope({ type: targetType, id: targetId, ctx: scoped }))) {
        return mcpFlatError(
          "not_found",
          `No ${targetType} record with id ${targetId} in the same ${rootType} record as ${entity.type} ${params.id}.`,
        );
      }
    }
    return null;
  }

  /**
   * A create may leave a single link empty, but never give it two records. Each
   * key of `relationships` is a JSON:API key, matched to the catalog by `dtoKey`.
   */
  private singleLinkOverflow(
    entity: CatalogEntity,
    relationships: Record<string, { data: unknown }> | undefined,
  ): McpToolResult | null {
    for (const [key, value] of Object.entries(relationships ?? {})) {
      const relationship = entity.relationships.find((candidate) => (candidate.dtoKey ?? candidate.name) === key);
      const data = value?.data;
      const count = Array.isArray(data) ? data.length : data ? 1 : 0;
      if (relationship && count > 1 && isSingleLink(entity, relationship)) {
        return mcpFlatError("single_link", singleLinkRefusal(entity, relationship, "link"));
      }
    }
    return null;
  }

  /**
   * Whether add_relationship needs `edgeFields`: a visible writable type has a
   * relationship with edge fields that follows the link rules. Otherwise the
   * schema stays as it was.
   */
  private hasLinkRuleEdgeFields(ctx: McpUserContext): boolean {
    return this.catalog.getAccessibleTypes(ctx.userModuleIds).some((type) => {
      const entity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
      if (entity?.writable !== true) return false;
      return entity.relationships.some(
        (relationship) => !!relationship.edgeFields?.length && this.followsLinkRules(entity, relationship),
      );
    });
  }

  /**
   * Shared gate: catalog visibility (unknown_type), write opt-in (not_writable),
   * links-only (links_only, for a record write), RBAC (forbidden), and service
   * registration (unknown_type).
   *
   * Only types whose descriptor declares `chat.writable` are writable, exactly as
   * for the operator write tools (`EntityWriteTools.resolveWritable`). A type
   * without it is rejected before RBAC and before the service is resolved, so no
   * service method is ever called for it.
   */
  private async gate(
    type: string,
    action: "create" | "update",
    ctx: McpUserContext,
    purpose: "record" | "links" = "record",
  ): Promise<{ entity: CatalogEntity; service: EntityService } | { error: McpToolResult }> {
    const entity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
    if (!entity) {
      return {
        error: mcpFlatError(
          "unknown_type",
          `Unknown or inaccessible entity type: ${type}. Call describe_entity first.`,
        ),
      };
    }
    if (entity.writable !== true) {
      return { error: mcpFlatError("not_writable", `Entity type ${type} is read-only.`) };
    }
    if (purpose === "record" && entity.linksOnly) {
      return { error: mcpFlatError("links_only", linksOnlyRefusal(type)) };
    }
    if (!(await this.rbac.can({ userId: ctx.userId, moduleId: entity.moduleId, action }))) {
      return { error: mcpFlatError("forbidden", `You lack ${action} permission on ${type}.`) };
    }
    const service = this.registry.get(type);
    if (!service) {
      return { error: mcpFlatError("unknown_type", `No service registered for ${type}.`) };
    }
    return { entity, service };
  }

  /**
   * Rejects attribute keys that are not in the entity's catalog field list.
   * Catalog fields are a CatalogField[] array — keys are the `name` property.
   */
  private unknownAttributes(entity: CatalogEntity, attributes: Record<string, unknown>): McpToolResult | null {
    const known = new Set(entity.fields.map((f) => f.name));
    const unknown = Object.keys(attributes).filter((k) => !known.has(k));
    if (unknown.length) {
      return mcpFlatError(
        "validation_failed",
        `Unknown attributes: ${unknown.join(", ")}. Call describe_entity("${entity.type}") for the field list.`,
      );
    }
    return null;
  }
}

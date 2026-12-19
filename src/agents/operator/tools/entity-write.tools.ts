import { DynamicStructuredTool } from "@langchain/core/tools";
import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { BlockNoteService } from "../../../core/blocknote/services/blocknote.service";
import type { JsonApiDTOData } from "../../../core/neo4j/abstracts/abstract.service";
import { RbacAction, RbacPermissionService } from "../../../foundations/rbac/services/rbac-permission.service";
import { CatalogEntity, CatalogRelationship } from "../../graph/interfaces/graph.catalog.interface";
import {
  OPERATOR_RELATED_LINK_WRITER,
  OperatorRelatedLinkWriter,
} from "../../graph/interfaces/related-link-writer.interface";
import { GraphCatalogService } from "../../graph/services/graph.catalog.service";
import {
  buildLinkPatch,
  CurrentLink,
  currentLinkLabels,
  DUPLICATE_TARGET_REFUSAL,
  matchesFieldType,
  readCurrentLinks,
  SELF_LINK_REFUSAL,
  singleLinkRefusal,
  validateEdgeFields,
  validateTypedLink,
} from "../../graph/services/link.patch";
import { runHashOf } from "../../graph/services/mention-links";
import {
  convertRichtextFields,
  OPERATOR_RICHTEXT_LINKS_HINT,
  RICHTEXT_HINT,
  toStoredRichtext,
} from "../../graph/services/richtext.write";
import { ScopeGuard } from "../../graph/services/scope.guard";
import {
  isFieldWritable,
  isRelationshipWritable,
  isSingleLink,
  linksOnlyRefusal,
  relationshipRejectionMessage,
  scopeKeyOf,
  writableFieldNames,
} from "../../graph/services/writable.rules";
import { ToolCallRecord, ToolFactory, UserContext } from "../../graph/tools/tool.factory";
import {
  OperatorActionProposal,
  OperatorApprovalEdits,
  OperatorEditableFieldKind,
  OperatorRetrievalContext,
  OperatorToolDefinition,
  ProposalRef,
} from "../interfaces/operator.tool.interface";
import { MentionLinkResolver } from "../services/mention-link.resolver";

/**
 * Label used whenever a referenced record cannot be resolved to a name — it does
 * not exist, or it sits outside the run's scope. NEVER fall back to the id: the
 * approval card must not leak ids, nor names from another scope.
 */
const NOT_FOUND_LABEL = "(not found)";

/** Payload of `create_entity`. */
export interface CreateEntityInput {
  type: string;
  fields: Record<string, unknown>;
  relationships?: Record<string, string>;
  /**
   * Run-local slug naming the record, so a rich-text field written in the same
   * run can link to it as `mention://<type>/new:<ref>` before or after it exists.
   */
  ref?: string;
}

/** The form a `create_entity` ref must take. */
const REF_PATTERN = /^[a-z0-9-]{1,40}$/;

/** Payload of `update_entity`. */
export interface UpdateEntityInput {
  type: string;
  id: string;
  fields: Record<string, unknown>;
}

/** Payload of `delete_entity`. */
export interface DeleteEntityInput {
  type: string;
  id: string;
}

/**
 * Payload of `link_entities` and `unlink_entities`. `targetTypes` and
 * `edgeFields` are link-only: unlink takes `{ type, id, relationship, targetIds }`.
 */
export interface LinkEntitiesInput {
  type: string;
  id: string;
  relationship: string;
  targetIds: string[];
  /** Page links (`related`): the type of each target, parallel to `targetIds`. */
  targetTypes?: string[];
  /** Values stored on each new link's edge, parallel to `targetIds`. */
  edgeFields?: Record<string, unknown>[];
}

/** Which tool a type list feeds: create/update/delete, link_entities or unlink_entities. */
type WriteToolKind = "record" | "link" | "unlink";

/** The `id` of a link names the source: the record whose page lists the link. */
const LINK_ID_DESCRIPTION = "The record the user talks about; the link is listed on its page.";

const PAGE_UNLINK_REFUSAL = "Page links can only be created by the assistant.";

// A record's description can name a record ("happens at @X") that is not, or is
// no longer, its link. The model trusted the text and refused real link changes.
const LINKS_NOT_TEXT_RULE =
  "A record's current links are only what read_entity returns under related when called with include set to that relationship; " +
  "a record named in its description or other text is not a link. Never answer that a link already exists, or is missing, " +
  "from the text: read the relationship first, or call this tool and let it refuse.";

/** Shape every write method returns instead of throwing, matching the read tools. */
type WriteError = { error: string };

const isError = (value: unknown): value is WriteError =>
  typeof value === "object" && value !== null && "error" in value;

/** The AbstractService the registry hands back, without naming its module here. */
type EntityService = NonNullable<ReturnType<EntityServiceRegistry["get"]>>;

/** What a checked call carries into the write, so nothing is resolved twice. */
interface PreparedWrite {
  entity: CatalogEntity;
  service: EntityService;
}

interface PreparedCreate extends PreparedWrite {
  fields: Record<string, unknown>;
  /**
   * The model-supplied relationships, keyed by CATALOG NAME and already stripped of
   * the scope relationship. `createRelationships` turns them into a JSON:API
   * `relationships` object and re-adds the scope from the run itself.
   */
  relationships: Record<string, unknown>;
  ref?: string;
}

interface PreparedUpdate extends PreparedWrite {
  id: string;
  fields: Record<string, unknown>;
}

interface PreparedDelete extends PreparedWrite {
  id: string;
}

/** A typed link: written as one `patchFromDTO` carrying the relationship's full new list. */
interface PreparedTypedLink extends PreparedWrite {
  kind: "typed";
  id: string;
  relationship: CatalogRelationship;
  targetIds: string[];
  /** The related records the relationship holds now, with their edge values. */
  current: CurrentLink[];
  edgeFields?: Record<string, unknown>[];
}

/** A page link (`related`): written by the host's writer, once per target. */
interface PreparedPageLink {
  kind: "page";
  entity: CatalogEntity;
  id: string;
  relationship: CatalogRelationship;
  targets: { type: string; id: string }[];
  writer: OperatorRelatedLinkWriter;
}

type PreparedLink = PreparedTypedLink | PreparedPageLink;

/**
 * Generic, catalog-driven create/update/delete/link/unlink tools for the operator.
 *
 * Three invariants make these safe enough to expose to an LLM:
 *
 * 1. **Opt-in and permitted.** Only descriptors that declare `chat.writable` are
 *    touchable, and only when the caller's modules grant access. When nothing is
 *    writable the tools are not built at all, so a host application that never
 *    opts in sees exactly the tool set it had before. `chat.writable` may narrow
 *    further to an allow-list of fields and relationships, which `describe_entity`
 *    reports and every check here enforces. Each write also needs the user's
 *    grant for its action on the type's module, in the run's company
 *    (`RbacPermissionService.can`): create, update or delete, and update for a
 *    link or unlink. A refusal reads `You lack <action> permission on <type>.`;
 *    with no permission service every write is refused.
 * 2. **Scoped.** Every id in every payload is checked through `ScopeGuard`, and
 *    `create` overwrites the scope relationship with the run's OWN scope id — the
 *    model cannot name a different one. The scope relationship itself can never be
 *    re-pointed, so a record cannot be moved between scope roots.
 * 3. **Service-only, through the same DTO path the controllers use.** Writes go
 *    through `EntityServiceRegistry.get(type)`, i.e. the AbstractService, never the
 *    repository — and always via its `*FromDTO` helpers with a `JsonApiDTOData`,
 *    exactly as an HTTP controller does. That is what makes a host application's
 *    OVERRIDE of `createFromDTO` / `patchFromDTO` fire (ownership checks,
 *    knowledge-graph and summariser scheduling, cache invalidation) and what lets
 *    `mapDTOToParams` fill `contextKey` relationships from CLS. Calling the plain
 *    `create` / `patch` would skip every one of those: the record is written, the
 *    app's read query for its type then finds nothing (a required owner edge is
 *    missing) and the tool reports `not found` for a record that exists. No Cypher
 *    is written here.
 */
@Injectable()
export class EntityWriteTools {
  private readonly logger = new Logger(EntityWriteTools.name);

  constructor(
    private readonly catalog: GraphCatalogService,
    private readonly registry: EntityServiceRegistry,
    private readonly scopeGuard: ScopeGuard,
    /**
     * Optional in the TYPE signature only, so unit tests can construct the three
     * collaborators they exercise. Nest has no notion of `?` and still resolves it
     * from GraphModule — a missing provider fails loudly at boot rather than
     * silently dropping the per-turn tool-call audit trail.
     */
    private readonly factory?: ToolFactory,
    /**
     * Optional in the TYPE signature for the same reason as `factory`, and
     * resolved from GraphModule (which re-exports BlockNoteModule) exactly the
     * same way. Without it a rich-text field would pass through as the model's
     * raw markdown; see `convertRichtextFields`.
     */
    private readonly blockNote?: BlockNoteService,
    /**
     * Optional in the TYPE signature for the same reason as `factory`; Nest
     * resolves it from OperatorModule. Turns the `mention://` links in rich-text
     * fields into checked mentions before a write and on the approval card, and
     * settles pending links once a referenced record is created. Without it the
     * converted documents are saved as they are.
     */
    private readonly resolver?: MentionLinkResolver,
    /**
     * The host's page-link writer. Unbound, the polymorphic `related` stays
     * read-only and the link schema has no `targetTypes`.
     */
    @Optional()
    @Inject(OPERATOR_RELATED_LINK_WRITER)
    private readonly relatedLinkWriter?: OperatorRelatedLinkWriter,
    /**
     * Optional in the TYPE signature only, so unit tests can construct the class
     * without it. Nest resolves it from the global RbacPermissionModule. Without
     * it every write is refused (fail closed).
     */
    @Inject(RbacPermissionService)
    private readonly permissions?: RbacPermissionService,
  ) {}

  /**
   * Builds the write tools for one operator turn.
   *
   * Returns `[]` when the caller can write nothing. This is what keeps hosts that
   * declare no `chat.writable` descriptor on exactly the behaviour they had before
   * these tools existed. Each tool has its own type list: create/update/delete
   * skip links-only types, link_entities adds the types a bound page-link writer
   * opens, unlink_entities lists every writable type. A tool whose list is empty
   * is not offered.
   */
  buildDefinitions(ctx: OperatorRetrievalContext, recorder: ToolCallRecord[]): OperatorToolDefinition[] {
    const recordTypes = this.typesFor("record", ctx);
    const linkTypes = this.typesFor("link", ctx);
    const unlinkTypes = this.typesFor("unlink", ctx);
    if (!recordTypes.length && !linkTypes.length && !unlinkTypes.length) return [];

    const typeField = (types: string[]) =>
      z.string().describe(`The entity type to write. Only these types may be written: ${types.join(", ")}.`);
    const relationshipField = z
      .string()
      .describe(
        "Relationship name as reported by describe_entity. " +
          "Only relationships describe_entity marks writable may be set.",
      );
    const targetIdsField = z.array(z.string()).describe("Ids of the related records.");

    const createSchema = z.object({
      type: typeField(recordTypes),
      fields: z
        .record(z.string(), z.any())
        .describe(
          "Field values keyed by field name. Call describe_entity first to learn the valid field names. " +
            "Only fields describe_entity marks writable may be set.",
        ),
      relationships: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Related record ids keyed by relationship name, for relationships declared on this type. " +
            "Only relationships describe_entity marks writable may be set.",
        ),
      ref: z
        .string()
        .regex(REF_PATTERN)
        .optional()
        .describe(
          "Short lowercase slug naming this record, so a rich-text field written in this run can link to it before or after it exists. Use each slug once per run.",
        ),
    });

    const updateSchema = z.object({
      type: typeField(recordTypes),
      id: z.string().describe("Id of the record to update."),
      fields: z
        .record(z.string(), z.any())
        .describe(
          "Only the field values that change. Others are left untouched. " +
            "Only fields describe_entity marks writable may be set.",
        ),
    });

    const deleteSchema = z.object({
      type: typeField(recordTypes),
      id: z.string().describe("Id of the record to delete."),
    });

    const edgeFieldsDescription = this.edgeFieldsDescription(linkTypes, ctx);
    const linkSchema = z.object({
      type: typeField(linkTypes),
      id: z.string().describe(LINK_ID_DESCRIPTION),
      relationship: relationshipField,
      targetIds: targetIdsField,
      ...(this.relatedLinkWriter
        ? {
            targetTypes: z
              .array(z.string())
              .optional()
              .describe(
                'Required for relationship "related": the entity type of each record in targetIds, in the same order.',
              ),
          }
        : {}),
      ...(edgeFieldsDescription
        ? { edgeFields: z.array(z.record(z.string(), z.any())).optional().describe(edgeFieldsDescription) }
        : {}),
    });

    const unlinkSchema = z.object({
      type: typeField(unlinkTypes),
      id: z.string().describe("Id of the record whose relationship changes."),
      relationship: relationshipField,
      targetIds: targetIdsField,
    });

    const definitions: OperatorToolDefinition[] = [];
    if (recordTypes.length) {
      const types = recordTypes.join(", ");
      definitions.push(
        {
          tool: new DynamicStructuredTool({
            name: "create_entity",
            description:
              `Creates one new record. Writable types: ${types}. ` +
              "Only fields describe_entity marks writable may be set, and only relationships describe_entity marks writable. " +
              RICHTEXT_HINT +
              " " +
              OPERATOR_RICHTEXT_LINKS_HINT +
              " This action requires user approval before it runs.",
            schema: createSchema,
            func: async (input: z.infer<typeof createSchema>) =>
              JSON.stringify(await this.createEntity(input as CreateEntityInput, ctx, recorder)),
          }),
          destructive: true,
          summarise: (args) => this.summariseCreate(args),
          present: (args) => this.presentCreate(args, ctx, recorder),
          validate: async (args) =>
            this.rejection(await this.prepareCreate(args as unknown as CreateEntityInput, ctx, recorder)),
          applyEdits: (args, edits) => this.applyCreateEdits(args, edits),
        },
        {
          tool: new DynamicStructuredTool({
            name: "update_entity",
            description:
              `Updates the given fields of one existing record, leaving every other field untouched. Writable types: ${types}. ` +
              "Only fields describe_entity marks writable may be set. " +
              RICHTEXT_HINT +
              " " +
              OPERATOR_RICHTEXT_LINKS_HINT +
              " This action requires user approval before it runs.",
            schema: updateSchema,
            func: async (input: z.infer<typeof updateSchema>) =>
              JSON.stringify(await this.updateEntity(input as UpdateEntityInput, ctx, recorder)),
          }),
          destructive: true,
          summarise: (args) => this.summariseUpdate(args, ctx),
          present: (args) => this.presentUpdate(args, ctx, recorder),
          validate: async (args) => this.rejection(await this.prepareUpdate(args as unknown as UpdateEntityInput, ctx)),
        },
        {
          tool: new DynamicStructuredTool({
            name: "delete_entity",
            description: `Permanently deletes one existing record. Writable types: ${types}. This action requires user approval before it runs.`,
            schema: deleteSchema,
            func: async (input: z.infer<typeof deleteSchema>) =>
              JSON.stringify(await this.deleteEntity(input as DeleteEntityInput, ctx, recorder)),
          }),
          destructive: true,
          summarise: (args) => this.summariseDelete(args, ctx),
          present: (args) => this.presentDelete(args, ctx),
          validate: async (args) => this.rejection(await this.prepareDelete(args as unknown as DeleteEntityInput, ctx)),
        },
      );
    }
    if (linkTypes.length) {
      definitions.push({
        tool: new DynamicStructuredTool({
          name: "link_entities",
          description:
            `Adds related records to one relationship of an existing record. Writable types: ${linkTypes.join(", ")}. ` +
            "Only relationships describe_entity marks writable may be set. " +
            LINKS_NOT_TEXT_RULE +
            " " +
            "This action requires user approval before it runs.",
          schema: linkSchema,
          func: async (input: z.infer<typeof linkSchema>) =>
            JSON.stringify(await this.linkEntities(input as LinkEntitiesInput, ctx, recorder)),
        }),
        destructive: true,
        summarise: (args) => this.summariseLink(args, "Link", ctx),
        present: (args) => this.presentLink(args, ctx, "link"),
        validate: async (args) =>
          this.rejection(await this.prepareLink(args as unknown as LinkEntitiesInput, ctx, "link")),
        applyEdits: (args, edits) => this.applyLinkEdits(args, edits),
      });
    }
    if (unlinkTypes.length) {
      definitions.push({
        tool: new DynamicStructuredTool({
          name: "unlink_entities",
          description:
            `Removes related records from one relationship of an existing record. Writable types: ${unlinkTypes.join(", ")}. ` +
            "Only relationships describe_entity marks writable may be set. " +
            LINKS_NOT_TEXT_RULE +
            " " +
            "This action requires user approval before it runs.",
          schema: unlinkSchema,
          func: async (input: z.infer<typeof unlinkSchema>) =>
            JSON.stringify(await this.unlinkEntities(input as LinkEntitiesInput, ctx, recorder)),
        }),
        destructive: true,
        summarise: (args) => this.summariseLink(args, "Unlink", ctx),
        present: (args) => this.presentLink(args, ctx, "unlink"),
        validate: async (args) =>
          this.rejection(await this.prepareLink(args as unknown as LinkEntitiesInput, ctx, "unlink")),
      });
    }
    return definitions;
  }

  async createEntity(input: CreateEntityInput, ctx: UserContext, recorder: ToolCallRecord[]): Promise<unknown> {
    return this.capture("create_entity", input as unknown as Record<string, unknown>, recorder, async () => {
      const prepared = await this.prepareCreate(input, ctx, recorder);
      if (isError(prepared)) return prepared;

      const { entity, service, fields, relationships, ref } = prepared;
      const id = randomUUID();
      const runHash = this.runHashOf(ctx);
      return this.dispatch(async () => {
        // The model writes markdown into a rich-text field, because that is what
        // the read side rendered for it. Storing it verbatim leaves a record the
        // frontend cannot render at all, so it becomes a BlockNote document here
        // — after validation (which checks the markdown is a string) and after
        // the approval card, which shows the model's own text.
        const converted = await convertRichtextFields(this.blockNote, entity, fields);
        // Links are checked on the document, never on the markdown: approval-card
        // edits arrive as documents already.
        const attributes = await this.resolveLinks({
          entity,
          fields: converted,
          self: { type: entity.type, id, ref },
          recorder,
          ctx,
        });
        const data: JsonApiDTOData = {
          type: entity.type,
          id,
          attributes,
          relationships: this.createRelationships({ entity, relationships, ctx }),
        };
        await service.createFromDTO({ data: await service.restrictWrites(data) });
        if (ref && runHash) await this.fixUpPending({ ref, target: { type: entity.type, id }, recorder, runHash, ctx });
        return { id, type: entity.type, created: true };
      });
    });
  }

  async updateEntity(input: UpdateEntityInput, ctx: UserContext, recorder: ToolCallRecord[]): Promise<unknown> {
    return this.capture("update_entity", input as unknown as Record<string, unknown>, recorder, async () => {
      const prepared = await this.prepareUpdate(input, ctx);
      if (isError(prepared)) return prepared;

      const { entity, service, fields, id } = prepared;
      return this.dispatch(async () => {
        // Markdown in a rich-text field becomes a BlockNote document; see createEntity.
        const converted = await convertRichtextFields(this.blockNote, entity, fields);
        const attributes = await this.resolveLinks({
          entity,
          fields: converted,
          self: { type: entity.type, id },
          recorder,
          ctx,
        });
        // patch, not put: only the named fields change. put would map every
        // descriptor relationship and treat the ones absent from the payload as
        // "delete all edges", silently stripping the record's relationships.
        await service.patchFromDTO({ data: await service.restrictWrites({ type: entity.type, id, attributes }) });
        return { id, type: entity.type, updated: true };
      });
    });
  }

  async deleteEntity(input: DeleteEntityInput, ctx: UserContext, recorder: ToolCallRecord[]): Promise<unknown> {
    return this.capture("delete_entity", input as unknown as Record<string, unknown>, recorder, async () => {
      const prepared = await this.prepareDelete(input, ctx);
      if (isError(prepared)) return prepared;

      const { entity, service, id } = prepared;
      return this.dispatch(async () => {
        await service.delete({ id });
        return { id, type: entity.type, deleted: true };
      });
    });
  }

  async linkEntities(input: LinkEntitiesInput, ctx: UserContext, recorder: ToolCallRecord[]): Promise<unknown> {
    return this.capture("link_entities", input as unknown as Record<string, unknown>, recorder, () =>
      this.applyLink(input, ctx, "link"),
    );
  }

  async unlinkEntities(input: LinkEntitiesInput, ctx: UserContext, recorder: ToolCallRecord[]): Promise<unknown> {
    return this.capture("unlink_entities", input as unknown as Record<string, unknown>, recorder, () =>
      this.applyLink(input, ctx, "unlink"),
    );
  }

  // ---------------------------------------------------------------------------
  // Preparation
  //
  // Every check a write performs lives here, once per tool, so the `validate`
  // hook — which runs BEFORE the user is asked to approve anything — rejects
  // exactly the calls the execution path rejects, with exactly the same message.
  // A prepared result carries the payload the write then uses, so a check never
  // has to be repeated at write time.
  //
  // Tool args reach `validate` straight from the model, unvalidated by the zod
  // schema, so every accessor here is defensive about shape.
  // ---------------------------------------------------------------------------

  private async prepareCreate(
    input: CreateEntityInput,
    ctx: UserContext,
    recorder: ToolCallRecord[],
  ): Promise<PreparedCreate | WriteError> {
    const entity = this.resolveWritable(input?.type, ctx);
    if (isError(entity)) return entity;
    if (entity.linksOnly) return { error: linksOnlyRefusal(entity.type) };
    const refused = await this.refuseWithout("create", entity, ctx);
    if (refused) return refused;

    const ref = input?.ref;
    if (ref !== undefined && ref !== null) {
      if (typeof ref !== "string" || !REF_PATTERN.test(ref)) {
        return {
          error: `ref "${String(ref)}" is not valid. A ref is a lowercase slug of a-z0-9- characters, 1 to 40 long.`,
        };
      }
      // A ref names one record per run: a second create with it would make every
      // `new:<ref>` link ambiguous. A create that failed holds no ref.
      if (recorder.some((record) => !record.error && record.written?.ref === ref)) {
        return { error: `ref "${ref}" already names a record created in this run. Use a new ref.` };
      }
    }

    const fields = this.toValueMap(input?.fields);
    const fieldError = this.validateFields(entity, fields);
    if (fieldError) return { error: fieldError };

    // The run's scope is authoritative: whatever the model supplied for the scope
    // relationship is discarded here and replaced at write time.
    const scopeKey = scopeKeyOf(entity);
    const relationships = this.toValueMap(input?.relationships);
    if (scopeKey) delete relationships[scopeKey];

    const relationshipError = await this.validateRelationships(entity, relationships, ctx);
    if (relationshipError) return { error: relationshipError };

    const service = this.registry.get(entity.type);
    if (!service) return { error: `Service not available for "${entity.type}".` };

    return { entity, service, fields, relationships, ref: typeof ref === "string" ? ref : undefined };
  }

  private async prepareUpdate(input: UpdateEntityInput, ctx: UserContext): Promise<PreparedUpdate | WriteError> {
    const entity = this.resolveWritable(input?.type, ctx);
    if (isError(entity)) return entity;
    if (entity.linksOnly) return { error: linksOnlyRefusal(entity.type) };
    const refused = await this.refuseWithout("update", entity, ctx);
    if (refused) return refused;

    const id = this.toId(input?.id);
    const outOfScope = await this.requireInScope(entity.type, [id], ctx);
    if (outOfScope) return outOfScope;

    const fields = this.toValueMap(input?.fields);
    const fieldError = this.validateFields(entity, fields);
    if (fieldError) return { error: fieldError };

    const service = this.registry.get(entity.type);
    if (!service) return { error: `Service not available for "${entity.type}".` };

    return { entity, service, id, fields };
  }

  private async prepareDelete(input: DeleteEntityInput, ctx: UserContext): Promise<PreparedDelete | WriteError> {
    const entity = this.resolveWritable(input?.type, ctx);
    if (isError(entity)) return entity;
    if (entity.linksOnly) return { error: linksOnlyRefusal(entity.type) };
    const refused = await this.refuseWithout("delete", entity, ctx);
    if (refused) return refused;

    const id = this.toId(input?.id);
    const outOfScope = await this.requireInScope(entity.type, [id], ctx);
    if (outOfScope) return outOfScope;

    const service = this.registry.get(entity.type);
    if (!service) return { error: `Service not available for "${entity.type}".` };

    return { entity, service, id };
  }

  private async prepareLink(
    input: LinkEntitiesInput,
    ctx: UserContext,
    mode: "link" | "unlink",
  ): Promise<PreparedLink | WriteError> {
    const entity = this.catalog.getEntityDetail(input?.type, ctx.userModuleIds);
    if (!entity) return { error: `Entity type "${input?.type}" is not available.` };

    const relationship = entity.relationships.find((candidate) => candidate.name === input?.relationship);
    // A page link may be added on any type the writer opens, writable or not.
    const page = !!relationship && this.isPageLink(relationship);
    if (page && mode === "unlink") return { error: PAGE_UNLINK_REFUSAL };
    if (!page) {
      const writable = this.resolveWritable(input?.type, ctx, mode);
      if (isError(writable)) return writable;
    }

    if (!relationship) {
      return {
        error: `Relationship "${input?.relationship}" is not available on ${entity.type}. Valid relationships: [${entity.relationships
          .map((candidate) => candidate.name)
          .join(", ")}].`,
      };
    }
    // A link or unlink changes the source record: page links and typed links alike need update.
    const refused = await this.refuseWithout("update", entity, ctx);
    if (refused) return refused;
    const rejection = this.rejectUnwritableRelationship(entity, relationship);
    if (rejection) return { error: rejection };

    const targetIds = Array.isArray(input?.targetIds) ? input.targetIds.map((id) => String(id)) : [];
    if (!targetIds.length) return { error: "targetIds must contain at least one id." };

    const id = this.toId(input?.id);
    return page
      ? this.preparePageLink({ entity, relationship, id, targetIds, input, ctx })
      : this.prepareTypedLink({ entity, relationship, id, targetIds, input, ctx, mode });
  }

  /**
   * A typed link: every refusal of spec Design 6 for typed links runs here,
   * against the relationship's current records read through the service — the
   * same read the write then builds its full new list from.
   */
  private async prepareTypedLink(params: {
    entity: CatalogEntity;
    relationship: CatalogRelationship;
    id: string;
    targetIds: string[];
    input: LinkEntitiesInput;
    ctx: UserContext;
    mode: "link" | "unlink";
  }): Promise<PreparedTypedLink | WriteError> {
    const { entity, relationship, id, targetIds, input, ctx, mode } = params;

    const outOfScope =
      (await this.requireInScope(entity.type, [id], ctx)) ??
      (await this.requireInScope(relationship.targetType, targetIds, ctx));
    if (outOfScope) return outOfScope;

    const service = this.registry.get(entity.type);
    if (!service) return { error: `Service not available for "${entity.type}".` };

    const record = await this.readRecord(service, id);
    if (!record) return { error: `A ${entity.type} record with id "${id}" was not found.` };
    const current = readCurrentLinks(record, relationship);

    // Only the records a refusal could name are resolved: a target already in the
    // relationship (link) or missing from it (unlink).
    const linked = new Set(current.map((link) => link.id));
    const labels = currentLinkLabels(record, relationship);
    for (const targetId of targetIds) {
      if (labels[targetId] || linked.has(targetId) !== (mode === "link")) continue;
      labels[targetId] = (await this.resolveRef({ type: relationship.targetType, id: targetId, ctx })).label;
    }

    const edgeFields = mode === "link" ? this.toEdgeFields(input?.edgeFields) : undefined;
    const refusal = validateTypedLink({ entity, relationship, id, mode, current, targetIds, edgeFields, labels });
    if (refusal) return { error: refusal };

    return { kind: "typed", entity, service, id, relationship, targetIds, current, edgeFields };
  }

  /**
   * A page link (`related`): the source and every target must be a type the
   * writer opens whose descriptor declares `chat.related`, each target is
   * scope-checked on its OWN type, and the writer's own check runs last.
   */
  private async preparePageLink(params: {
    entity: CatalogEntity;
    relationship: CatalogRelationship;
    id: string;
    targetIds: string[];
    input: LinkEntitiesInput;
    ctx: UserContext;
  }): Promise<PreparedPageLink | WriteError> {
    const { entity, relationship, id, targetIds, input, ctx } = params;
    const writer = this.relatedLinkWriter!;

    const rawTypes: unknown = input?.targetTypes;
    if (rawTypes === undefined || rawTypes === null) {
      return { error: `targetTypes is required for relationship "${relationship.name}".` };
    }
    if (!Array.isArray(rawTypes) || rawTypes.length !== targetIds.length) {
      return { error: "targetTypes must have one entry per id in targetIds." };
    }
    const targetTypes = rawTypes.map((type) => String(type));

    if (!this.isPageLinkable(entity.type, ctx)) return { error: this.pageTypeRefusal(entity.type, relationship) };
    const outOfScope = await this.requireInScope(entity.type, [id], ctx);
    if (outOfScope) return outOfScope;

    if (new Set(targetIds).size !== targetIds.length) return { error: DUPLICATE_TARGET_REFUSAL };
    if (targetIds.includes(id)) return { error: SELF_LINK_REFUSAL };

    for (const type of targetTypes) {
      if (!this.isPageLinkable(type, ctx)) return { error: this.pageTypeRefusal(type, relationship) };
    }
    for (let index = 0; index < targetIds.length; index++) {
      const targetOutOfScope = await this.requireInScope(targetTypes[index], [targetIds[index]], ctx);
      if (targetOutOfScope) return targetOutOfScope;
    }

    const edgeRefusal = validateEdgeFields(relationship, targetIds, this.toEdgeFields(input?.edgeFields));
    if (edgeRefusal) return { error: edgeRefusal };

    const targets = targetIds.map((targetId, index) => ({ type: targetTypes[index], id: targetId }));
    const refusal = await writer.check({ source: { type: entity.type, id }, targets });
    if (refusal) return { error: refusal };

    return { kind: "page", entity, id, relationship, targets, writer };
  }

  /** The `validate` hook's answer: the rejection message, or `null` when the call may proceed. */
  private rejection(prepared: unknown): string | null {
    return isError(prepared) ? prepared.error : null;
  }

  // ---------------------------------------------------------------------------
  // Guards
  // ---------------------------------------------------------------------------

  private resolveWritable(type: string, ctx: UserContext, tool: WriteToolKind = "record"): CatalogEntity | WriteError {
    const entity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
    if (!entity) return { error: `Entity type "${type}" is not available.` };
    if (!entity.writable) {
      return { error: `Entity type "${type}" is read-only. Writable types: ${this.typesFor(tool, ctx).join(", ")}.` };
    }
    return entity;
  }

  /** A page link: the polymorphic `related`, opened by a bound writer. */
  private isPageLink(relationship: CatalogRelationship): boolean {
    return !!relationship.polymorphic && !!relationship.createOnly && !!this.relatedLinkWriter;
  }

  /** Whether a page link may join this type: the writer lists it and its `related` is create-only. */
  private isPageLinkable(type: string, ctx: UserContext): boolean {
    if (!this.relatedLinkWriter?.types.includes(type)) return false;
    const entity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
    return !!entity?.relationships.some((relationship) => this.isPageLink(relationship));
  }

  private pageTypeRefusal(type: string, relationship: CatalogRelationship): string {
    return `Records of type "${type}" cannot be linked through "${relationship.name}".`;
  }

  /**
   * Reject any field the catalog does not declare, any field the descriptor does
   * not open to the assistant, and any type mismatch. The writable list is what
   * keeps the model out of the fields the system generates itself (a tldr, a
   * summary, an ai status): they are described — the model can read them — but
   * writing them would overwrite generated content with a guess.
   */
  private validateFields(entity: CatalogEntity, fields: Record<string, unknown>): string | null {
    const byName = new Map(entity.fields.map((field) => [field.name, field]));
    for (const [name, value] of Object.entries(fields)) {
      const definition = byName.get(name);
      if (!definition) {
        return `Field "${name}" is not available on ${entity.type}. Valid fields: [${entity.fields
          .map((field) => field.name)
          .join(", ")}].`;
      }
      if (!isFieldWritable(entity, name)) {
        return `Field "${name}" on ${entity.type} is not writable. Writable fields: [${writableFieldNames(entity).join(
          ", ",
        )}].`;
      }
      if (!this.matchesType(definition.type, value)) {
        return `Field "${name}" on ${entity.type} expects ${definition.type}.`;
      }
    }
    return null;
  }

  /**
   * Reject unknown or reverse-only relationship keys, and any target id that is
   * outside the run's scope. The scope relationship never reaches this method —
   * callers strip it first.
   */
  private async validateRelationships(
    entity: CatalogEntity,
    relationships: Record<string, unknown>,
    ctx: UserContext,
  ): Promise<string | null> {
    const byName = new Map(entity.relationships.map((relationship) => [relationship.name, relationship]));
    for (const [name, value] of Object.entries(relationships)) {
      const relationship = byName.get(name);
      if (!relationship) {
        return `Relationship "${name}" is not available on ${entity.type}. Valid relationships: [${entity.relationships
          .map((candidate) => candidate.name)
          .join(", ")}].`;
      }
      // A page link is never set on create: it has no single target type.
      if (relationship.polymorphic) {
        return `Relationship "${relationship.name}" on ${entity.type} is read-only and cannot be written.`;
      }
      const rejection = this.rejectUnwritableRelationship(entity, relationship);
      if (rejection) return rejection;

      const ids = (Array.isArray(value) ? value : [value]).map((id) => String(id));
      if (ids.length > 1 && isSingleLink(entity, relationship)) return singleLinkRefusal(entity, relationship, "link");
      const outOfScope = await this.requireInScope(relationship.targetType, ids, ctx);
      if (outOfScope) return outOfScope.error;
    }
    return null;
  }

  /**
   * The message for a relationship the generic write path must never touch. The
   * reasons themselves live in `writable.rules` — the same predicate
   * `describe_entity` uses to tell the model what it may write, so what the model
   * is told and what is enforced here cannot drift.
   */
  private rejectUnwritableRelationship(entity: CatalogEntity, relationship: CatalogRelationship): string | null {
    // A create-only `related` is writable only while a writer is bound to write it.
    if (relationship.polymorphic && !this.isPageLink(relationship)) {
      return `Relationship "${relationship.name}" on ${entity.type} is read-only and cannot be written.`;
    }
    return relationshipRejectionMessage(entity, relationship);
  }

  /**
   * `null` when the user's grant allows `action` on the type's module in the run's
   * company, otherwise the refusal to return. No permission service refuses.
   */
  private async refuseWithout(action: RbacAction, entity: CatalogEntity, ctx: UserContext): Promise<WriteError | null> {
    const allowed = this.permissions
      ? await this.permissions.can({
          userId: ctx.userId,
          moduleId: entity.moduleId,
          action,
          companyId: ctx.companyId,
        })
      : false;
    return allowed ? null : { error: `You lack ${action} permission on ${entity.type}.` };
  }

  /** `null` when every id is inside the run's scope, otherwise the error to return. */
  private async requireInScope(type: string, ids: string[], ctx: UserContext): Promise<WriteError | null> {
    for (const id of ids) {
      const inScope = await this.scopeGuard.isInScope({ type, id, ctx });
      if (!inScope) {
        this.logger.warn(`entity-write: ${type} record "${id}" is not found in the current scope.`);
        return { error: `A ${type} record with id "${id}" was not found.` };
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * The JSON:API `relationships` object a create sends, built from three sources:
   *
   * 1. what the model supplied, keyed by the descriptor's `dtoKey` (NOT the catalog
   *    name — `mapDTOToParams` looks relationships up by `dtoKey`, so a payload
   *    keyed by name is dropped without a word whenever the two differ);
   * 2. the run's OWN scope root, which overwrites anything the model named — the
   *    model's value was already stripped while preparing;
   * 3. the owner, from the run's user. The host application's clients send this on
   *    every create, and its read query for the type requires the edge: without it
   *    the record is written and then cannot be read back.
   */
  private createRelationships(params: {
    entity: CatalogEntity;
    relationships: Record<string, unknown>;
    ctx: UserContext;
  }): NonNullable<JsonApiDTOData["relationships"]> {
    const { entity, relationships, ctx } = params;
    const byName = new Map(entity.relationships.map((relationship) => [relationship.name, relationship]));
    const data: NonNullable<JsonApiDTOData["relationships"]> = {};

    for (const [name, value] of Object.entries(relationships)) {
      const relationship = byName.get(name);
      if (!relationship) continue;
      const ids = this.toIdList(value);
      if (!ids.length) continue;
      data[relationship.dtoKey] =
        relationship.cardinality === "one"
          ? { data: { type: relationship.targetType, id: ids[0] } }
          : { data: ids.map((targetId) => ({ type: relationship.targetType, id: targetId })) };
    }

    const hop = entity.scope?.path[0];
    if (hop && ctx.scopeId) data[hop.dtoKey] = { data: { type: hop.targetType, id: ctx.scopeId } };

    if (entity.owner && ctx.userId) {
      data[entity.owner.dtoKey] = { data: { type: entity.owner.type, id: ctx.userId } };
    }

    return data;
  }

  /** A payload map from raw tool args: anything that is not a plain object is empty. */
  private toValueMap(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
  }

  /** An id from raw tool args; a missing one becomes `""`, which no scope check passes. */
  private toId(value: unknown): string {
    return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  }

  /**
   * The types one tool may act on, among those the caller's modules reach:
   * - `record` (create/update/delete): writable and not links-only;
   * - `link`: writable, plus every type a bound writer opens to page links;
   * - `unlink`: writable.
   */
  private typesFor(tool: WriteToolKind, ctx: UserContext): string[] {
    return this.catalog
      .getAllChatEnabledEntities()
      .filter((entity) => ctx.userModuleIds.includes(entity.moduleId))
      .filter((entity) => {
        if (tool === "record") return entity.writable && !entity.linksOnly;
        if (tool === "unlink") return entity.writable;
        return entity.writable || entity.relationships.some((relationship) => this.isPageLink(relationship));
      })
      .map((entity) => entity.type);
  }

  /**
   * The `edgeFields` description, naming every relationship with edge fields the
   * caller may link; `undefined` when there is none, and the schema then has no
   * `edgeFields` at all.
   */
  private edgeFieldsDescription(linkTypes: string[], ctx: UserContext): string | undefined {
    const described: string[] = [];
    const entities = this.catalog
      .getAllChatEnabledEntities()
      .filter((entity) => ctx.userModuleIds.includes(entity.moduleId) && linkTypes.includes(entity.type));
    for (const entity of entities) {
      if (!entity.writable) continue;
      for (const relationship of entity.relationships) {
        if (!relationship.edgeFields?.length || !isRelationshipWritable(entity, relationship)) continue;
        const fields = relationship.edgeFields
          .map((field) => `${field.name}: ${field.type}${field.required ? ", required" : ""}`)
          .join("; ");
        described.push(`${relationship.name} on ${entity.type} (${fields})`);
      }
    }
    if (!described.length) return undefined;
    return (
      "Values stored on each new link, one object per id in targetIds, in the same order, keyed by edge-field name. " +
      `Only for relationships with edge fields: ${described.join(", ")}.`
    );
  }

  /** Edge values from raw tool args; anything malformed is passed on for the edge-field check to refuse. */
  private toEdgeFields(value: unknown): Record<string, unknown>[] | undefined {
    return value === undefined || value === null ? undefined : (value as Record<string, unknown>[]);
  }

  /** The record a link changes, read through its service; `null` when it cannot be read. */
  private async readRecord(service: EntityService, id: string): Promise<Record<string, unknown> | null> {
    try {
      const record = await service.findRecordById({ id });
      return record ? (record as unknown as Record<string, unknown>) : null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`entity-write: could not read record "${id}": ${message}`);
      return null;
    }
  }

  private matchesType(type: string, value: unknown): boolean {
    // An explicit null clears a field; the repository handles it per type.
    return matchesFieldType(type, value);
  }

  /** First 8 hex chars of sha1(threadId), or `undefined` outside a thread. */
  private runHashOf(ctx: UserContext): string | undefined {
    const threadId = (ctx as OperatorRetrievalContext).threadId;
    return threadId ? runHashOf(threadId) : undefined;
  }

  /**
   * Checks every `mention://` link in the (already converted) rich-text fields
   * through the resolver. Returns a NEW map; without a resolver the fields pass
   * through unchanged.
   */
  private async resolveLinks(params: {
    entity: CatalogEntity;
    fields: Record<string, unknown>;
    self: { type: string; id?: string; ref?: string };
    recorder: ToolCallRecord[];
    ctx: UserContext;
  }): Promise<Record<string, unknown>> {
    const { entity, fields, self, recorder, ctx } = params;
    if (!this.resolver) return fields;
    return this.resolver.resolveFields({
      entity,
      fields,
      self,
      refs: this.resolver.refsOf(recorder),
      runHash: this.runHashOf(ctx),
      ctx,
    });
  }

  /**
   * Points the pending `new:<ref>` links written earlier in the run at the record
   * just created. The record exists whatever happens here, so a failure is logged
   * and never turns the create into an error; the end-of-run settle retries it.
   */
  private async fixUpPending(params: {
    ref: string;
    target: { type: string; id: string };
    recorder: ToolCallRecord[];
    runHash: string;
    ctx: UserContext;
  }): Promise<void> {
    if (!this.resolver) return;
    const { ref, target, recorder, runHash, ctx } = params;
    try {
      await this.resolver.fixUpPending({ ref, target, records: recorder, runHash, ctx });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`entity-write: could not settle pending links to ref "${ref}": ${message}`);
    }
  }

  private async applyLink(input: LinkEntitiesInput, ctx: UserContext, mode: "link" | "unlink"): Promise<unknown> {
    const prepared = await this.prepareLink(input, ctx, mode);
    if (isError(prepared)) return prepared;
    if (prepared.kind === "page") return this.applyPageLink(prepared, ctx);

    const { entity, service, id, relationship, targetIds, current, edgeFields } = prepared;
    const single = isSingleLink(entity, relationship);
    // A single link replaces its record: say which, or the model reports both as linked.
    const replacedIds =
      single && mode === "link" ? current.map((link) => link.id).filter((linkId) => !targetIds.includes(linkId)) : [];
    return this.dispatch(async () => {
      // One patch with the relationship's full new list: the path the manual
      // editors use, so every follow-up the host service runs on save also runs.
      // Never the add/remove helpers, which skip those follow-ups.
      await service.patchFromDTO({
        data: await service.restrictWrites(
          buildLinkPatch({
            entity,
            relationship,
            id,
            mode,
            current,
            targetIds,
            edgeFields,
            single,
          }),
        ),
      });

      return {
        id,
        type: entity.type,
        relationship: relationship.name,
        targetIds,
        [mode + "ed"]: true,
        ...(replacedIds.length ? { replacedIds, replacedNote: "These records are no longer linked." } : {}),
      };
    });
  }

  /**
   * Page links go through the host's writer, one target at a time, in order. The
   * first failure stops the run; the error names what was and was not linked.
   * The linked ones stay.
   */
  private async applyPageLink(prepared: PreparedPageLink, ctx: UserContext): Promise<unknown> {
    const { entity, id, relationship, targets, writer } = prepared;
    const source = { type: entity.type, id };
    for (let index = 0; index < targets.length; index++) {
      try {
        await writer.link({ source, target: targets[index] });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`entity-write: page link rejected: ${message}`);
        const names = async (list: { type: string; id: string }[]) => {
          const labels: string[] = [];
          for (const target of list) labels.push((await this.resolveRef({ ...target, ctx })).label);
          return labels.length ? labels.join(", ") : "none";
        };
        return {
          error: `Linked: ${await names(targets.slice(0, index))}. Not linked: ${await names(targets.slice(index))}. ${message}`,
        };
      }
    }
    return {
      id,
      type: entity.type,
      relationship: relationship.name,
      targetIds: targets.map((target) => target.id),
      linked: true,
    };
  }

  /**
   * Runs a write and converts a thrown framework error into the `{ error }` shape
   * every tool method returns, matching the read tools' contract: the operator
   * turns a returned error into a ToolMessage the model can recover from, whereas
   * a thrown one aborts the tool node.
   */
  private async dispatch(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      return await fn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`entity-write: write rejected: ${message}`);
      return { error: message };
    }
  }

  private capture(
    tool: string,
    input: Record<string, unknown>,
    recorder: ToolCallRecord[],
    fn: () => Promise<unknown>,
  ): Promise<unknown> {
    return this.factory ? this.factory.capture({ tool, input }, fn, recorder) : fn();
  }

  // ---------------------------------------------------------------------------
  // Name resolution
  //
  // The approval card shows NAMES, never ids. Every referenced record is resolved
  // here, through the scope guard first: an id the run may not see resolves to
  // "(not found)" so a cross-scope name can never leak.
  // ---------------------------------------------------------------------------

  private async resolveRef(params: { type: string; id: string; ctx: UserContext }): Promise<ProposalRef> {
    const { type, id, ctx } = params;
    const unresolved: ProposalRef = { id, type, label: NOT_FOUND_LABEL };
    try {
      if (!(await this.scopeGuard.isInScope({ type, id, ctx }))) return unresolved;

      const record = await this.registry.get(type)?.findRecordById({ id });
      if (!record) return unresolved;

      const catalogEntity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
      const candidate =
        catalogEntity?.summary?.(record) ??
        (record as Record<string, unknown>).name ??
        (record as Record<string, unknown>).title ??
        NOT_FOUND_LABEL;
      const label = typeof candidate === "string" && candidate ? candidate : NOT_FOUND_LABEL;
      return { id, type, label };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`entity-write: could not resolve the name of a ${type} record: ${message}`);
      return unresolved;
    }
  }

  /** Resolve the record the tool call targets, from `args.type` / `args.id`. */
  private async resolveTargetRef(args: Record<string, unknown>, ctx: UserContext): Promise<ProposalRef> {
    const type = this.argType(args);
    const id = typeof args.id === "string" ? args.id : "";
    if (!id) return { id: "", type, label: NOT_FOUND_LABEL };
    return this.resolveRef({ type, id, ctx });
  }

  /** Relationship payloads are `Record<string, string>` by schema; arrays are accepted defensively. */
  private toIdList(value: unknown): string[] {
    if (value === null || value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map((id) => String(id)).filter((id) => id.length > 0);
  }

  /** `"Marcus"` when resolved, bare `(not found)` when not — an id is never rendered. */
  private quote(label: string): string {
    return label === NOT_FOUND_LABEL ? NOT_FOUND_LABEL : `"${label}"`;
  }

  // ---------------------------------------------------------------------------
  // Approval-card summaries
  //
  // These are rendered to the user before the action runs. Referenced records
  // are named, never identified: no id ever reaches this text.
  // ---------------------------------------------------------------------------

  private summariseCreate(args: Record<string, unknown>): string {
    const type = this.argType(args);
    const label = this.summariseLabel(args.fields);
    return label ? `Create a new ${type} record named "${label}".` : `Create a new ${type} record.`;
  }

  private async summariseUpdate(args: Record<string, unknown>, ctx: UserContext): Promise<string> {
    const type = this.argType(args);
    const fields = args.fields && typeof args.fields === "object" ? Object.keys(args.fields as object) : [];
    const changed = fields.length ? ` (${fields.join(", ")})` : "";
    const target = await this.resolveTargetRef(args, ctx);
    return `Update the ${type} record ${this.quote(target.label)}${changed}.`;
  }

  private async summariseDelete(args: Record<string, unknown>, ctx: UserContext): Promise<string> {
    const target = await this.resolveTargetRef(args, ctx);
    return `Delete the ${this.argType(args)} record ${this.quote(target.label)}.`;
  }

  private async summariseLink(
    args: Record<string, unknown>,
    verb: "Link" | "Unlink",
    ctx: UserContext,
  ): Promise<string> {
    const relationship = typeof args.relationship === "string" && args.relationship ? args.relationship : "related";
    const preposition = verb === "Link" ? "to" : "from";
    const target = await this.resolveTargetRef(args, ctx);
    const targets = await this.resolveLinkTargets(args, ctx);
    const named = targets.length ? targets.map((ref) => this.quote(ref.label)).join(", ") : "no records";
    return `${verb} ${named} ${preposition} the "${relationship}" relationship of the ${this.argType(
      args,
    )} record ${this.quote(target.label)}.`;
  }

  private argType(args: Record<string, unknown>): string {
    return typeof args.type === "string" && args.type ? args.type : "record";
  }

  private summariseLabel(fields: unknown): string | undefined {
    if (!fields || typeof fields !== "object") return undefined;
    const candidate = (fields as Record<string, unknown>).name ?? (fields as Record<string, unknown>).title;
    return typeof candidate === "string" && candidate ? candidate : undefined;
  }

  // ---------------------------------------------------------------------------
  // Approval-card proposals
  //
  // The structured, name-resolved rendering the card reads instead of toolArgs.
  // ---------------------------------------------------------------------------

  private async presentCreate(
    args: Record<string, unknown>,
    ctx: UserContext,
    recorder: ToolCallRecord[],
  ): Promise<OperatorActionProposal> {
    const type = this.argType(args);
    const entity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
    const scopeKey = entity ? scopeKeyOf(entity) : undefined;
    const byName = new Map((entity?.relationships ?? []).map((relationship) => [relationship.name, relationship]));

    const raw = args.relationships && typeof args.relationships === "object" ? (args.relationships as object) : {};
    const relationships: Record<string, ProposalRef[]> = {};
    for (const [name, value] of Object.entries(raw)) {
      // The run's own scope is not a user choice — it is never shown.
      if (scopeKey && name === scopeKey) continue;
      const targetType = byName.get(name)?.targetType ?? name;
      const refs: ProposalRef[] = [];
      for (const id of this.toIdList(value)) refs.push(await this.resolveRef({ type: targetType, id, ctx }));
      if (refs.length) relationships[name] = refs;
    }

    const presented = await this.presentEditableAttributes(args, entity);
    // No id yet — it is minted when the create runs — so the card resolves
    // against the ref alone.
    const ref = typeof args.ref === "string" ? args.ref : undefined;
    const attributes = entity
      ? await this.resolveLinks({ entity, fields: presented.attributes, self: { type, ref }, recorder, ctx })
      : presented.attributes;
    const { editable } = presented;
    return {
      type,
      attributes,
      ...(Object.keys(relationships).length ? { relationships } : {}),
      editable,
    };
  }

  /**
   * The create proposal's attributes plus the fields the user may edit on the
   * approval card: every string value of a field the catalog lets this caller
   * write. A richtext field is presented as a serialised BlockNote document (the
   * card edits it in a BlockNote editor); without the converter, or when the
   * conversion fails, the raw string stays and the field is still richtext. The
   * tool args are never touched.
   */
  private async presentEditableAttributes(
    args: Record<string, unknown>,
    entity: CatalogEntity | null | undefined,
  ): Promise<{ attributes: Record<string, unknown>; editable: Record<string, OperatorEditableFieldKind> }> {
    const attributes = this.presentAttributes(args);
    const editable: Record<string, OperatorEditableFieldKind> = {};
    if (!entity) return { attributes, editable };

    const byName = new Map(entity.fields.map((field) => [field.name, field]));
    for (const [name, value] of Object.entries(attributes)) {
      const field = byName.get(name);
      if (!field || typeof value !== "string" || !isFieldWritable(entity, name)) continue;
      if (field.kind?.type !== "richtext") {
        editable[name] = "text";
        continue;
      }
      editable[name] = "richtext";
      if (!this.blockNote) continue;
      try {
        attributes[name] = await toStoredRichtext(this.blockNote, value);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`create proposal: could not convert richtext field "${name}" to a document: ${message}`);
      }
    }
    return { attributes, editable };
  }

  /**
   * create_entity: the approval-card edits replace the matching `fields` values.
   * Returns new args; type and relationships are carried over unchanged.
   */
  private applyCreateEdits(args: Record<string, unknown>, edits: OperatorApprovalEdits): Record<string, unknown> {
    return { ...args, fields: { ...this.toValueMap(args.fields), ...edits } };
  }

  /**
   * The update card is read-only, but shows what will be saved: rich-text
   * values as documents with their links already checked.
   */
  private async presentUpdate(
    args: Record<string, unknown>,
    ctx: UserContext,
    recorder: ToolCallRecord[],
  ): Promise<OperatorActionProposal> {
    const type = this.argType(args);
    const entity = this.catalog.getEntityDetail(type, ctx.userModuleIds);
    let attributes = this.presentAttributes(args);
    if (entity) {
      attributes = await this.presentRichtext(entity, attributes, "update");
      const id = typeof args.id === "string" ? args.id : undefined;
      attributes = await this.resolveLinks({ entity, fields: attributes, self: { type, id }, recorder, ctx });
    }
    return {
      type,
      target: await this.resolveTargetRef(args, ctx),
      attributes,
    };
  }

  /**
   * Converts each rich-text attribute to a serialised BlockNote document for a
   * card. Without the converter, or when a conversion fails, the raw string stays.
   */
  private async presentRichtext(
    entity: CatalogEntity,
    attributes: Record<string, unknown>,
    proposal: "create" | "update",
  ): Promise<Record<string, unknown>> {
    if (!this.blockNote) return attributes;
    const converted = { ...attributes };
    const byName = new Map(entity.fields.map((field) => [field.name, field]));
    for (const [name, value] of Object.entries(converted)) {
      if (byName.get(name)?.kind?.type !== "richtext") continue;
      try {
        converted[name] = await toStoredRichtext(this.blockNote, value);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`${proposal} proposal: could not convert richtext field "${name}" to a document: ${message}`);
      }
    }
    return converted;
  }

  private async presentDelete(args: Record<string, unknown>, ctx: UserContext): Promise<OperatorActionProposal> {
    return {
      type: this.argType(args),
      target: await this.resolveTargetRef(args, ctx),
    };
  }

  private async presentLink(
    args: Record<string, unknown>,
    ctx: UserContext,
    mode: "link" | "unlink",
  ): Promise<OperatorActionProposal> {
    const proposal: OperatorActionProposal = {
      type: this.argType(args),
      target: await this.resolveTargetRef(args, ctx),
      relationship: typeof args.relationship === "string" ? args.relationship : "",
      targets: await this.resolveLinkTargets(args, ctx),
    };
    if (mode === "unlink") return proposal;

    const entity = this.catalog.getEntityDetail(proposal.type, ctx.userModuleIds);
    const relationship = entity?.relationships.find((candidate) => candidate.name === proposal.relationship);
    if (!entity || !relationship || relationship.polymorphic) return proposal;

    if (isSingleLink(entity, relationship)) {
      const replaces = await this.resolveReplaces({ entity, relationship, id: proposal.target!.id, ctx });
      if (replaces.length) proposal.replaces = replaces;
    }

    const edges = this.presentEdgeFields(args, relationship);
    if (Object.keys(edges.editable).length) {
      proposal.attributes = edges.attributes;
      proposal.editable = edges.editable;
    }
    return proposal;
  }

  /** The record(s) a single link holds now, which linking replaces. Empty when unreadable. */
  private async resolveReplaces(params: {
    entity: CatalogEntity;
    relationship: CatalogRelationship;
    id: string;
    ctx: UserContext;
  }): Promise<ProposalRef[]> {
    const { entity, relationship, id, ctx } = params;
    if (!id) return [];
    try {
      if (!(await this.scopeGuard.isInScope({ type: entity.type, id, ctx }))) return [];
      const service = this.registry.get(entity.type);
      if (!service) return [];
      const record = await this.readRecord(service, id);
      const refs: ProposalRef[] = [];
      for (const link of readCurrentLinks(record, relationship)) {
        refs.push(await this.resolveRef({ type: relationship.targetType, id: link.id, ctx }));
      }
      return refs;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`link proposal: could not read the record a single link replaces: ${message}`);
      return [];
    }
  }

  /**
   * Each new target's edge values keyed `edge:<targetId>:<field>`. String fields
   * are editable text (the card sends edits back under the same key); other
   * fields show read-only, as non-string values do on create cards.
   */
  private presentEdgeFields(
    args: Record<string, unknown>,
    relationship: CatalogRelationship,
  ): { attributes: Record<string, unknown>; editable: Record<string, OperatorEditableFieldKind> } {
    const attributes: Record<string, unknown> = {};
    const editable: Record<string, OperatorEditableFieldKind> = {};
    const fields = relationship.edgeFields ?? [];
    const values = Array.isArray(args.edgeFields) ? args.edgeFields : [];
    this.toIdList(args.targetIds).forEach((targetId, index) => {
      const entry = this.toValueMap(values[index]);
      for (const field of fields) {
        const key = `edge:${targetId}:${field.name}`;
        const value = entry[field.name];
        if (field.type !== "string") {
          if (value !== undefined && value !== null) attributes[key] = value;
          continue;
        }
        attributes[key] = typeof value === "string" ? value : "";
        editable[key] = "text";
      }
    });
    return { attributes, editable };
  }

  /**
   * link_entities: the approval-card edits keyed `edge:<targetId>:<field>` replace
   * that target's edge value. Returns new args; an unparsable key, or one naming
   * an id not in targetIds, is ignored.
   */
  private applyLinkEdits(args: Record<string, unknown>, edits: OperatorApprovalEdits): Record<string, unknown> {
    const targetIds = this.toIdList(args.targetIds);
    const original = Array.isArray(args.edgeFields) ? args.edgeFields : undefined;
    const edgeFields = original
      ? original.map((entry) => this.toValueMap(entry))
      : targetIds.map(() => ({}) as Record<string, unknown>);
    let edited = false;
    for (const [key, value] of Object.entries(edits)) {
      const match = /^edge:([^:]+):(.+)$/.exec(key);
      if (!match) continue;
      const index = targetIds.indexOf(match[1]);
      if (index < 0 || index >= edgeFields.length) continue;
      edgeFields[index][match[2]] = value;
      edited = true;
    }
    return edited || original ? { ...args, edgeFields } : { ...args };
  }

  private async resolveLinkTargets(args: Record<string, unknown>, ctx: UserContext): Promise<ProposalRef[]> {
    const entity = this.catalog.getEntityDetail(this.argType(args), ctx.userModuleIds);
    const name = typeof args.relationship === "string" ? args.relationship : "";
    const relationship = entity?.relationships.find((candidate) => candidate.name === name);
    const targetType = relationship?.targetType ?? (name || "record");
    // A page link's targets carry their own types.
    const targetTypes = relationship?.polymorphic && Array.isArray(args.targetTypes) ? args.targetTypes : undefined;

    const refs: ProposalRef[] = [];
    const ids = this.toIdList(args.targetIds);
    for (let index = 0; index < ids.length; index++) {
      const type = targetTypes?.[index] !== undefined ? String(targetTypes[index]) : targetType;
      refs.push(await this.resolveRef({ type, id: ids[index], ctx }));
    }
    return refs;
  }

  private presentAttributes(args: Record<string, unknown>): Record<string, unknown> {
    return args.fields && typeof args.fields === "object" ? ({ ...args.fields } as Record<string, unknown>) : {};
  }
}

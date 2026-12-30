import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { isExternalEntitySource } from "../../../common/interfaces/external.entity.source.interface";
import { ClsService } from "nestjs-cls";
import { stripRestrictedWrites } from "../../../common/helpers/strip-restricted-writes";
import { DataModelInterface } from "../../../common/interfaces/datamodel.interface";
import { EntityDescriptor, FieldDef, RelationshipDef } from "../../../common/interfaces/entity.schema.interface";
import { AuditService } from "../../../foundations/audit/services/audit.service";
import { JsonApiPaginator } from "../../jsonapi/serialisers/jsonapi.paginator";
import { JsonApiService } from "../../jsonapi/services/jsonapi.service";
import { buildListFilterCondition } from "../helpers/build-list-filter";
import { buildListSortExpressions } from "../helpers/build-list-sort";
import type { CodeOrderBy } from "../helpers/build-order-by";
import { parseJsonApiSort } from "../helpers/parse-jsonapi-sort";
import { ExtraWhereCondition, FilterCriterion, SortCriterion } from "../types/filter.criterion";
import type { ListFilterDefinitions, ListSortRule, ListSortRules } from "../types/list.query";
import { AbstractRepository, AggregateParams, AggregateRow } from "./abstract.repository";
import { TransactionStatement } from "../services/neo4j.service";
import { JsonApiListDocument, JsonApiSingleDocument } from "../../jsonapi/interfaces/jsonapi.document.interface";

/**
 * JSON:API relationship item with optional per-item meta for edge properties
 */
export interface JsonApiDTORelationshipItem {
  id: string;
  type: string;
  /** Per-item meta for edge properties on MANY relationships */
  meta?: Record<string, any>;
}

/**
 * JSON:API DTO data structure for create/update operations
 */
export interface JsonApiDTOData {
  id: string;
  type: string;
  attributes?: Record<string, any>;
  relationships?: Record<
    string,
    {
      data: JsonApiDTORelationshipItem[] | JsonApiDTORelationshipItem | null;
      /** Relationship-level meta (e.g., edgeOnly flag for edge-only updates) */
      meta?: Record<string, any>;
    }
  >;
}

/**
 * Abstract base service for Neo4j entities
 *
 * This class provides generic CRUD operations with JSON:API response formatting.
 * Works in conjunction with AbstractRepository and EntityDescriptor.
 *
 * @template T - The entity type (e.g., Glossary, Article, Topic)
 * @template R - The relationships record type for autocomplete support
 *
 * Usage pattern:
 * ```typescript
 * @Injectable()
 * export class GlossaryService extends AbstractService<Glossary, typeof GlossaryDescriptor.relationships> {
 *   constructor(
 *     jsonApiService: JsonApiService,
 *     glossaryRepository: GlossaryRepository,
 *     clsService: ClsService,
 *   ) {
 *     super(jsonApiService, glossaryRepository, clsService, GlossaryModel);
 *   }
 *
 *   // Generic methods (find, findById, create, put, patch, delete, findByRelated) are inherited
 *   // Domain-specific methods can be added here
 * }
 * ```
 */
export abstract class AbstractService<
  T extends { id: string; company?: { id: string } },
  R extends Record<string, RelationshipDef> = Record<string, RelationshipDef>,
> {
  /** Entity descriptor with field and relationship definitions */
  protected abstract readonly descriptor: EntityDescriptor<T, R>;

  /** The filters `find` and `findByRelated` accept in `filter[<name>]` when called with `listFilters: true`. */
  protected readonly listFilters?: ListFilterDefinitions;

  /**
   * Sort names `find` and `findByRelated` accept besides the descriptor's `sortable` fields. Once
   * declared, records without a value come last in both directions, for the own fields too.
   */
  protected readonly listSorts?: ListSortRules;

  constructor(
    protected readonly jsonApiService: JsonApiService,
    protected readonly repository: AbstractRepository<T, R>,
    protected readonly clsService: ClsService,
    protected readonly model: DataModelInterface<T>,
    protected readonly auditService?: AuditService,
  ) {}

  /**
   * Find entities with optional search term, ordering, and pagination
   * Total count is automatically computed by Neo4jService when {CURSOR} is detected
   *
   * @param params.orderBy - Legacy single-field order; ignored when `sort` is present, 400 when it names a
   *   restricted field the reader may not read.
   * @param params.sort - JSON:API `sort` (`-name,createdAt`), validated by {@link parseListSort}; 400 when a
   *   field is not sortable. It becomes the repository's `orderByFields`.
   * @param params.listFilters - Apply the query's `filter[...]` keys through the declared {@link listFilters};
   *   400 for anything they do not accept. Without it, or with nothing declared, `filter` is ignored.
   */
  async find(params: {
    query: any;
    term?: string;
    fetchAll?: boolean;
    orderBy?: string;
    sort?: string;
    listFilters?: boolean;
  }): Promise<JsonApiListDocument> {
    const orderByFields = await this.parseListSort(params.sort);
    if (!orderByFields) await this.assertOrderByReadable(params.orderBy);
    const extraWhere = params.listFilters ? this.declaredFilterCondition(params.query) : undefined;
    const paginator = new JsonApiPaginator(params.query);

    const data = await this.repository.find({
      fetchAll: params.fetchAll,
      term: params.term,
      orderBy: orderByFields ? undefined : params.orderBy,
      orderByFields,
      ...this.declaredSortExpressions(orderByFields),
      ...(extraWhere ? { extraWhere } : {}),
      cursor: paginator.generateCursor(),
    });

    return this.jsonApiService.buildList(this.model, data, paginator);
  }

  /**
   * Find typed records directly (bypasses JSON:API serialisation).
   * For internal callers that need raw objects — e.g. the chatbot tool layer.
   */
  async findRecords(params: {
    filters?: FilterCriterion[];
    orderByFields?: SortCriterion[];
    limit?: number;
    term?: string;
    fetchAll?: boolean;
    /** Caller-written, parameterised condition AND-ed with `filters` before the limit; see repository `find`. */
    extraWhere?: ExtraWhereCondition;
  }): Promise<T[]> {
    return this.repository.find({
      filters: params.filters,
      orderByFields: params.orderByFields,
      term: params.term,
      fetchAll: params.fetchAll,
      cursor: params.limit != null ? { take: params.limit } : undefined,
      extraWhere: params.extraWhere,
    });
  }

  /**
   * Find typed records across a relationship. Delegates to repository.findByRelated.
   */
  async findRelatedRecords(params: {
    relationship: keyof R & string;
    id: string | string[];
    filters?: FilterCriterion[];
    orderByFields?: SortCriterion[];
    limit?: number;
    term?: string;
  }): Promise<T[]> {
    return this.repository.findByRelated({
      relationship: params.relationship,
      id: params.id,
      term: params.term,
      filters: params.filters,
      orderByFields: params.orderByFields,
      cursor: params.limit != null ? { take: params.limit } : undefined,
    });
  }

  /**
   * Find typed records connected to a related node via an arbitrary Cypher
   * edge, when the relationship is not declared in this entity's descriptor
   * (e.g., reverse-only relationships materialised on the catalog). Used by
   * the chatbot traverse/read-entity tools. Direction is from THIS node's
   * perspective.
   */
  async findRelatedRecordsByEdge(params: {
    cypherLabel: string;
    cypherDirection: "out" | "in";
    relatedLabel: string;
    relatedId: string | string[];
    filters?: FilterCriterion[];
    orderByFields?: SortCriterion[];
    limit?: number;
  }): Promise<T[]> {
    return this.repository.findByRelatedEdge({
      cypherLabel: params.cypherLabel,
      cypherDirection: params.cypherDirection,
      relatedLabel: params.relatedLabel,
      relatedId: params.relatedId,
      filters: params.filters,
      orderByFields: params.orderByFields,
      cursor: params.limit != null ? { take: params.limit } : undefined,
    });
  }

  /**
   * Count, sum, average, min or max over the records the reader can read (company and record rules
   * apply). Delegates to repository.aggregate. Used by the count_records tool.
   */
  async aggregateRecords(params: AggregateParams): Promise<AggregateRow[]> {
    return this.repository.aggregate(params);
  }

  /**
   * Find entity by ID
   */
  async findById(params: { id: string }): Promise<JsonApiSingleDocument> {
    return this.jsonApiService.buildSingle(this.model, await this.repository.findById({ id: params.id }));
  }

  /**
   * Find a typed record by id (bypasses JSON:API serialisation).
   * Used by internal agents that need raw objects.
   * Returns null when not found — does NOT throw like the public findById() does.
   */
  async findRecordById(params: { id: string }): Promise<T | null> {
    try {
      return await this.repository.findById({ id: params.id });
    } catch {
      return null;
    }
  }

  /**
   * The ids, of those given, whose record the current user may read (see `AbstractRepository.findReadableIds`).
   * A service whose records live outside the app database (`ExternalEntitySource`) has nothing to ask
   * there: its records are global reference data, readable by everyone who can reach the type.
   */
  async findReadableIds(params: { ids: string[] }): Promise<string[]> {
    if (isExternalEntitySource(this)) return params.ids;
    return this.repository.findReadableIds(params);
  }

  /**
   * Typed records for several ids (bypasses JSON:API serialisation), for the graph tools that
   * read related records. Each entry pairs the id that was asked for with its record:
   * `record.id` can differ when a service answers a retired id with its replacement. An id with
   * no record is left out, and the order follows `ids`.
   *
   * The default reads `findRecordById` once per id, one after the other, so it applies the same
   * access rules and returns the same records. A service whose store reads many ids in one call
   * overrides it.
   */
  async findRecordsByIds(params: { ids: string[] }): Promise<Array<{ id: string; record: T }>> {
    const found: Array<{ id: string; record: T }> = [];
    for (const id of params.ids) {
      const record = await this.findRecordById({ id });
      if (record) found.push({ id, record });
    }
    return found;
  }

  /**
   * Create a new entity
   * Override this method to map DTO fields to repository create params
   *
   * @param params - Repository create params derived from the DTO
   * @param included - Optional JSON:API "included" sidepost resources. Subclass overrides
   *   may use this to create related entities in the same transaction.
   *   The abstract implementation ignores it.
   */
  async create(params: { id: string; [key: string]: any }, _included?: unknown[]): Promise<JsonApiSingleDocument> {
    await this.repository.create(params);

    if (this.auditService) {
      await this.auditService.logCreate({
        entityType: this.model.labelName,
        entityId: params.id,
      });
    }

    return this.findById({ id: params.id });
  }

  /**
   * Update an existing entity (full update)
   * Override this method to map DTO fields to repository put params
   *
   * @param params - Repository put params derived from the DTO
   * @param included - Optional JSON:API "included" sidepost resources. Subclass overrides
   *   may use this to update related entities in the same transaction.
   *   The abstract implementation ignores it.
   */
  async put(params: { id: string; [key: string]: any }, _included?: unknown[]): Promise<JsonApiSingleDocument> {
    const before = this.auditService ? await this.repository.findById({ id: params.id }) : null;

    await this.repository.put(params);

    if (this.auditService && before) {
      await this.auditService.logUpdate({
        entityType: this.model.labelName,
        entityId: params.id,
        before,
        after: params,
        descriptor: this.descriptor,
      });
    }

    return this.findById({ id: params.id });
  }

  /**
   * Partial update - only updates fields that are explicitly passed
   * Override this method to map DTO fields to repository patch params
   */
  async patch(params: { id: string; [key: string]: any }): Promise<JsonApiSingleDocument> {
    const before = this.auditService ? await this.repository.findById({ id: params.id }) : null;

    await this.repository.patch(params);

    if (this.auditService && before) {
      await this.auditService.logUpdate({
        entityType: this.model.labelName,
        entityId: params.id,
        before,
        after: params,
        descriptor: this.descriptor,
      });
    }

    return this.findById({ id: params.id });
  }

  /**
   * Statements to run in the same transaction as the delete of entity `id`, before it (for
   * example the cleanup of nodes the entity owns that its repository's delete does not reach).
   * Called by {@link delete} after the existence and ownership checks pass. Override it to add
   * them; the default adds none, and the repository delete then runs as a single write.
   *
   * @param params.id - The entity being deleted
   * @returns Parameterised statements, run in order before the delete
   */
  protected async buildDeleteCompanionStatements(_params: { id: string }): Promise<TransactionStatement[]> {
    return [];
  }

  /**
   * Delete an entity
   * Validates ownership before deletion, then deletes it together with the statements from
   * {@link buildDeleteCompanionStatements} (one transaction).
   */
  async delete(params: { id: string }): Promise<void> {
    const entity = await this.repository.findById({ id: params.id });
    if (!entity) throw new NotFoundException();

    const userId = this.clsService.get("userId");
    const companyId = this.clsService.get("companyId");

    // The company-ownership comparison only makes sense for company-scoped entities.
    // A descriptor with `isCompanyScoped: false` never hydrates `entity.company` —
    // AbstractRepository only MATCHes the BELONGS_TO edge when `isCompanyScoped` is
    // true — so `(companyId ?? "") !== undefined` would be true for every such entity
    // and reject EVERY delete. Skip the comparison there; authentication is still
    // required in both branches.
    const ownsEntity = this.descriptor.isCompanyScoped ? (companyId ?? "") === entity.company?.id : true;

    if (!userId || !ownsEntity) {
      throw new ForbiddenException();
    }

    const companionStatements = await this.buildDeleteCompanionStatements({ id: params.id });
    await this.repository.delete(
      companionStatements.length > 0 ? { id: params.id, companionStatements } : { id: params.id },
    );

    if (this.auditService) {
      await this.auditService.logDelete({
        entityType: this.model.labelName,
        entityId: params.id,
        snapshot: entity,
        descriptor: this.descriptor,
      });
    }
  }

  /**
   * The DTO without the attributes and relationship meta keys marked `restrictedTo` a module
   * the CLS user may not Update (see {@link stripRestrictedWrites}). Every external write
   * entry point (CRUD and relationship handlers, MCP, operator tools) calls it before
   * `createFromDTO` / `putFromDTO` / `patchFromDTO` / `addToRelationshipFromDTO`; a service
   * that fills a restricted value itself is not affected.
   */
  async restrictWrites(data: JsonApiDTOData): Promise<JsonApiDTOData> {
    return stripRestrictedWrites({
      descriptor: this.descriptor,
      data,
      resolver: this.jsonApiService.fieldAccessResolver,
    });
  }

  /**
   * Map JSON:API DTO data to repository params
   * Extracts attributes and relationships based on descriptor definitions
   */
  protected mapDTOToParams(
    data: JsonApiDTOData,
    operation: "create" | "put" = "create",
  ): { id: string; [key: string]: any } {
    const params: { id: string; [key: string]: any } = { id: data.id };

    // Map all fields from descriptor - use DTO value, default, or null
    for (const fieldName of this.descriptor.fieldNames) {
      // Immutable fields are server-managed and never written via the generic PUT
      // path. Skip them so the stored value is preserved (and a client-supplied
      // value is ignored) instead of being nulled out by full replacement.
      const fieldDef = (this.descriptor.fields as Record<string, FieldDef | undefined>)[fieldName];
      if (operation === "put" && fieldDef?.immutable) {
        continue;
      }
      // A restricted field (`restrictedTo`) absent from a full update keeps its stored value:
      // the entry point stripped it for a user who may not update it. Left out like immutable.
      if (operation === "put" && fieldDef?.restrictedTo && !(data.attributes && fieldName in data.attributes)) {
        continue;
      }
      if (data.attributes && fieldName in data.attributes) {
        params[fieldName] = data.attributes[fieldName];
      } else if (fieldName in this.descriptor.fieldDefaults) {
        params[fieldName] = this.descriptor.fieldDefaults[fieldName];
      } else {
        params[fieldName] = null;
      }
    }

    // Map relationships
    for (const [relationshipKey, relationshipDef] of Object.entries(this.descriptor.relationships)) {
      // Skip immutable relationships during PUT - they are set only on creation
      if (operation === "put" && relationshipDef.immutable) {
        continue;
      }

      if (relationshipDef.contextKey) {
        // Value comes from CLS context (e.g., userId for author)
        params[relationshipKey] = this.clsService.get(relationshipDef.contextKey);
      } else {
        // Value comes from DTO relationships
        const dtoKey = relationshipDef.dtoKey || relationshipKey;
        const relationshipEntry = data.relationships?.[dtoKey];
        const relationshipData = relationshipEntry?.data;

        if (relationshipData) {
          if (Array.isArray(relationshipData)) {
            // MANY relationship
            params[relationshipKey] = relationshipData.map((item) => item.id);

            // Build edge properties map for MANY relationships with fields
            if (relationshipDef.fields && relationshipDef.fields.length > 0) {
              const edgePropsMap: Record<string, Record<string, any>> = {};
              for (const item of relationshipData) {
                edgePropsMap[item.id] = {};
                for (const field of relationshipDef.fields) {
                  if (item.meta && field.name in item.meta) {
                    edgePropsMap[item.id][field.name] = item.meta[field.name];
                  } else if (operation === "put" && field.restrictedTo) {
                    // Absent restricted edge key on a full update: left out, the stored value is kept.
                    continue;
                  } else if (field.default !== undefined) {
                    edgePropsMap[item.id][field.name] = field.default;
                  } else if (field.required) {
                    throw new BadRequestException(
                      `Missing required edge property '${field.name}' for relationship item '${item.id}'`,
                    );
                  }
                }
              }
              params[`${relationshipKey}EdgeProps`] = edgePropsMap;
            }
          } else {
            // SINGLE relationship
            params[relationshipKey] = relationshipData.id;

            // Map relationship property fields from item-level meta (new) or relationship-level meta (legacy)
            if (relationshipDef.fields && relationshipDef.fields.length > 0) {
              const itemMeta = relationshipData.meta;
              const relMeta = relationshipEntry?.meta;
              const sourceMeta = itemMeta || relMeta; // Prefer item-level, fallback to rel-level for backwards compat

              for (const field of relationshipDef.fields) {
                if (sourceMeta && field.name in sourceMeta) {
                  params[field.name] = sourceMeta[field.name];
                } else if (operation === "put" && field.restrictedTo) {
                  // Absent restricted edge key on a full update: left out, the stored value is kept.
                  continue;
                } else if (field.default !== undefined) {
                  params[field.name] = field.default;
                }
              }
            }
          }
        } else {
          // No data provided - use empty array for 'many', undefined for 'one'
          params[relationshipKey] = relationshipDef.cardinality === "many" ? [] : undefined;
        }
      }
    }

    return params;
  }

  /**
   * Create a new entity from JSON:API DTO
   * Automatically maps attributes and relationships based on descriptor
   *
   * @param params.data - The JSON:API primary data object
   * @param params.included - Optional JSON:API "included" sidepost resources forwarded
   *   verbatim to {@link create}. Subclass overrides of `create` may consume them;
   *   the abstract path silently ignores them.
   */
  async createFromDTO(params: { data: JsonApiDTOData; included?: unknown[] }): Promise<JsonApiSingleDocument> {
    const repoParams = this.mapDTOToParams(params.data);
    return this.create(repoParams, params.included);
  }

  /**
   * Update an existing entity from JSON:API DTO (full update)
   * Automatically maps attributes and relationships based on descriptor
   *
   * @param params.data - The JSON:API primary data object
   * @param params.included - Optional JSON:API "included" sidepost resources forwarded
   *   verbatim to {@link put}. Subclass overrides of `put` may consume them;
   *   the abstract path silently ignores them.
   */
  async putFromDTO(params: { data: JsonApiDTOData; included?: unknown[] }): Promise<JsonApiSingleDocument> {
    const repoParams = this.mapDTOToParams(params.data, "put");
    return this.put(repoParams, params.included);
  }

  /**
   * Partial update from JSON:API DTO
   * Only updates fields that are explicitly present in the DTO
   */
  async patchFromDTO(params: { data: JsonApiDTOData }): Promise<JsonApiSingleDocument> {
    const repoParams = this.mapDTOToPatchParams(params.data);
    return this.patch(repoParams);
  }

  /**
   * Map JSON:API DTO data to patch params (only includes fields present in DTO)
   * Supports edge-only updates via meta.edgeOnly flag for MANY relationships
   */
  /**
   * True for the company BELONGS_TO edge of a company-scoped entity. The framework
   * attaches that edge on create and the repository never rewrites it on PUT; a
   * client request must not re-point it on PATCH either (that would move the record
   * into another tenant).
   */
  protected isManagedCompanyRelationship(def: RelationshipDef): boolean {
    return (
      this.descriptor.isCompanyScoped === true &&
      def.relationship === "BELONGS_TO" &&
      def.model?.labelName === "Company"
    );
  }

  protected mapDTOToPatchParams(data: JsonApiDTOData): { id: string; [key: string]: any } {
    const params: { id: string; [key: string]: any } = { id: data.id };

    // Only include attributes that are explicitly provided (regular fields only).
    // Immutable fields are never written from a client request — same rule as PUT
    // (mapDTOToParams): the client-supplied value is ignored, the stored one kept.
    if (data.attributes) {
      const fields = this.descriptor.fields as Record<string, FieldDef | undefined>;
      for (const [key, value] of Object.entries(data.attributes)) {
        if (this.descriptor.fieldNames.includes(key) && !fields[key]?.immutable) {
          params[key] = value;
        }
      }
    }

    // Only include relationships that are explicitly provided.
    // Never client-writable on PATCH (ignored, as on PUT):
    // - `contextKey` relationships (owner/author/company taken from the request context)
    // - `immutable` relationships (set only on creation)
    // - `readOnly` relationships (serialisation-only)
    // - the company BELONGS_TO edge of a company-scoped entity (managed by the framework)
    if (data.relationships) {
      for (const [dtoKey, relationshipValue] of Object.entries(data.relationships)) {
        // Find the relationship definition that matches this DTO key
        const [relationshipKey, relationshipDef] =
          Object.entries(this.descriptor.relationships).find(
            ([key, def]) =>
              (def.dtoKey || key) === dtoKey &&
              !def.contextKey &&
              !def.immutable &&
              !def.readOnly &&
              !this.isManagedCompanyRelationship(def),
          ) || [];

        if (relationshipKey && relationshipDef && relationshipValue?.data !== undefined) {
          const relationshipData = relationshipValue.data;
          const isEdgeOnly = relationshipValue?.meta?.edgeOnly === true;

          if (Array.isArray(relationshipData)) {
            // MANY relationship
            if (isEdgeOnly && relationshipDef.fields && relationshipDef.fields.length > 0) {
              // Edge-only update: only update edge properties, don't modify linked items
              const edgePropsMap: Record<string, Record<string, any>> = {};
              for (const item of relationshipData) {
                if (item.meta) {
                  edgePropsMap[item.id] = {};
                  for (const field of relationshipDef.fields) {
                    if (field.name in item.meta) {
                      edgePropsMap[item.id][field.name] = item.meta[field.name];
                    }
                  }
                }
              }
              params[`${relationshipKey}EdgePropsUpdate`] = edgePropsMap;
            } else {
              // Normal update: replace linked items and set edge properties
              params[relationshipKey] = relationshipData.map((item) => item.id);

              // Build edge properties map for MANY relationships with fields
              if (relationshipDef.fields && relationshipDef.fields.length > 0) {
                const edgePropsMap: Record<string, Record<string, any>> = {};
                for (const item of relationshipData) {
                  edgePropsMap[item.id] = {};
                  for (const field of relationshipDef.fields) {
                    if (item.meta && field.name in item.meta) {
                      edgePropsMap[item.id][field.name] = item.meta[field.name];
                    }
                  }
                }
                params[`${relationshipKey}EdgeProps`] = edgePropsMap;
              }
            }
          } else if (relationshipData) {
            // SINGLE relationship
            params[relationshipKey] = relationshipData.id;

            // Map relationship property fields from item-level meta (new) or relationship-level meta (legacy)
            if (relationshipDef.fields && relationshipDef.fields.length > 0) {
              const itemMeta = relationshipData.meta;
              const relMeta = relationshipValue?.meta;
              const sourceMeta = itemMeta || relMeta;

              for (const field of relationshipDef.fields) {
                if (sourceMeta && field.name in sourceMeta) {
                  params[field.name] = sourceMeta[field.name];
                }
              }
            }
          } else {
            params[relationshipKey] = relationshipDef.cardinality === "many" ? [] : undefined;
          }
        }
      }
    }

    return params;
  }

  /**
   * Find entities by a related entity
   * Total count is automatically computed by Neo4jService when {CURSOR} is detected
   *
   * @example
   * ```typescript
   * // Find all glossaries by a specific author
   * await service.findByRelated({ relationship: 'author', id: 'author-123', query: req.query });
   *
   * // Find all glossaries related to specific topics
   * await service.findByRelated({ relationship: 'topic', id: ['topic-1', 'topic-2'], query: req.query });
   * ```
   */
  async findByRelated(params: {
    relationship: keyof R & string;
    id: string | string[];
    query: any;
    term?: string;
    fetchAll?: boolean;
    /** Legacy single-field order; ignored when `sort` is present, 400 for a restricted field the reader may not read. */
    orderBy?: string;
    /** JSON:API `sort`, validated by {@link parseListSort} (400 when a field is not sortable); wins over `orderBy`. */
    sort?: string;
    filters?: FilterCriterion[];
    /** Caller-written, parameterised WHERE condition, passed unchanged to the repository; `clause` must never contain request input. */
    extraWhere?: ExtraWhereCondition;
    /** Apply the query's `filter[...]` keys through the declared {@link listFilters}, AND-ed with `extraWhere`; see {@link find}. */
    listFilters?: boolean;
  }): Promise<JsonApiListDocument> {
    const orderByFields = await this.parseListSort(params.sort, { relationship: params.relationship });
    if (!orderByFields) await this.assertOrderByReadable(params.orderBy);
    const filterWhere = params.listFilters ? this.declaredFilterCondition(params.query) : undefined;
    const paginator = new JsonApiPaginator(params.query);

    const data = await this.repository.findByRelated({
      relationship: params.relationship,
      id: params.id,
      fetchAll: params.fetchAll,
      term: params.term,
      orderBy: orderByFields ? undefined : params.orderBy,
      orderByFields,
      ...this.declaredSortExpressions(orderByFields),
      filters: params.filters,
      extraWhere: this.joinConditions(params.extraWhere, filterWhere),
      cursor: paginator.generateCursor(),
      // Offline sync: `?updatedSince=<ISO>` returns only records changed after it.
      updatedSince: this.readUpdatedSince(params.query),
    });

    return this.jsonApiService.buildList(this.model, data, paginator);
  }

  /** The condition for the query's `filter[...]` keys; `undefined` when none is set or none is declared. */
  protected declaredFilterCondition(query: unknown): ExtraWhereCondition | undefined {
    if (!this.listFilters) return undefined;
    return buildListFilterCondition({
      definitions: this.listFilters,
      query,
      nodeAlias: this.descriptor.model.nodeName,
      fieldTypes: this.descriptorFieldTypes(() => true),
    });
  }

  /** The repository's `sortExpressions` for a requested sort; nothing without a sort or declared {@link listSorts}. */
  protected declaredSortExpressions(orderByFields: SortCriterion[] | undefined): {
    sortExpressions?: Record<string, CodeOrderBy>;
  } {
    if (!orderByFields || !this.listSorts) return {};
    return {
      sortExpressions: buildListSortExpressions({
        nodeAlias: this.descriptor.model.nodeName,
        rules: this.listSorts,
        sortableFields: this.descriptorFieldTypes((field) => field.sortable === true),
      }),
    };
  }

  /** Field name → descriptor type, for the fields `include` accepts. */
  private descriptorFieldTypes(include: (field: FieldDef) => boolean): Record<string, string> {
    const fields = Object.entries(this.descriptor.fields as Record<string, FieldDef>);
    return Object.fromEntries(fields.filter(([, field]) => include(field)).map(([name, field]) => [name, field.type]));
  }

  /** Both conditions, each in parentheses; the only one given, unchanged, when the other is missing. */
  protected joinConditions(first?: ExtraWhereCondition, second?: ExtraWhereCondition): ExtraWhereCondition | undefined {
    if (!first || !second) return first ?? second;
    return { clause: `(${first.clause}) AND (${second.clause})`, params: { ...first.params, ...second.params } };
  }

  /**
   * The request's `sort` validated against this service's descriptor; `undefined` when absent.
   * Accepts descriptor fields marked `sortable: true`, `createdAt` / `updatedAt`, and the names in
   * `allow`; anything else throws `BadRequestException("Invalid sort")`.
   *
   * It cannot ask who is reading, so a `restrictedTo` field is refused to everybody unless `allow`
   * names it, and so is a {@link listSorts} rule that reads one or that has a `relatedBy`, even when
   * `allow` names it. {@link parseListSort} accepts them for the right reader and list.
   *
   * @param sort - The raw JSON:API `sort` request value.
   * @param allow - Extra code-held field names this list accepts (e.g. a rank computed in the query).
   */
  protected parseSort(sort?: string, allow?: readonly string[]): SortCriterion[] | undefined {
    // Field names are the string keys of T, as in mapDTOToParams below.
    const fields = this.descriptor.fields as Record<string, FieldDef | undefined>;
    const open = Object.fromEntries(Object.entries(fields).filter(([, field]) => !field?.restrictedTo));
    const criteria = parseJsonApiSort({ sort, descriptor: { fields: open }, allow });
    for (const { field } of criteria ?? []) {
      const rule = this.listSorts?.[field];
      if (rule && (this.ruleRelationship(rule) || this.sortModuleId(field))) throw this.invalidSort();
    }
    return criteria;
  }

  /**
   * The `sort` of a list that applies the declarations; `undefined` when absent. Accepts the
   * descriptor's `sortable` fields, `createdAt` / `updatedAt` and the names of {@link listSorts}; a
   * `restrictedTo` field, or a rule that reads one, only when the reader may read its module.
   * Anything else throws `BadRequestException("Invalid sort")`.
   *
   * @param sort - The raw JSON:API `sort` request value.
   * @param options.relationship - The relationship `findByRelated` reads by; a rule whose
   *   `relatedBy` is another one, or any such rule without it, is refused.
   */
  protected async parseListSort(
    sort?: string,
    options?: { relationship?: string },
  ): Promise<SortCriterion[] | undefined> {
    const fields = this.descriptor.fields as Record<string, FieldDef | undefined>;
    const criteria = parseJsonApiSort({ sort, descriptor: { fields }, allow: Object.keys(this.listSorts ?? {}) });
    for (const { field } of criteria ?? []) {
      const rule = this.listSorts?.[field];
      const relatedBy = rule && this.ruleRelationship(rule);
      if (relatedBy && relatedBy !== options?.relationship) throw this.invalidSort();
      await this.assertSortReadable(this.sortModuleId(field));
    }
    return criteria;
  }

  /** 400 when the legacy `orderBy` names a `restrictedTo` field the reader may not read. */
  private async assertOrderByReadable(orderBy?: string): Promise<void> {
    // The name as `buildLegacyOrderByClause` reads it, which refuses every other shape.
    const name = orderBy?.trim().split(/\s+/)[0];
    if (!name) return;
    await this.assertSortReadable((this.descriptor.fields as Record<string, FieldDef | undefined>)[name]?.restrictedTo);
  }

  private async assertSortReadable(moduleId: string | undefined): Promise<void> {
    if (!moduleId) return;
    if (!(await this.jsonApiService.fieldAccessResolver.allows({ moduleId, action: "read" }))) throw this.invalidSort();
  }

  /** The module that guards the field a sort name reads: the rule's own field, else the field of that name. */
  private sortModuleId(name: string): string | undefined {
    const rule = this.listSorts?.[name];
    const field = !rule ? name : "field" in rule ? rule.field : undefined;
    if (field === undefined) return undefined;
    return (this.descriptor.fields as Record<string, FieldDef | undefined>)[field]?.restrictedTo;
  }

  /** The relationship a rule is bound to (`relatedBy`), if any. */
  private ruleRelationship(rule: ListSortRule): string | undefined {
    return rule.kind === "edge" ? rule.relatedBy : undefined;
  }

  private invalidSort(): BadRequestException {
    return new BadRequestException("Invalid sort");
  }

  /**
   * `query.updatedSince` as an ISO datetime string; 400 when it is present but not a datetime.
   * Protected so a service's own list (one that does not go through findByRelated) reads it the
   * same way and hands it to its repository as an `updatedAt` "gt" filter.
   */
  protected readUpdatedSince(query: any): string | undefined {
    const value = query?.updatedSince;
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      throw new BadRequestException("updatedSince must be an ISO datetime");
    }
    return value;
  }

  /**
   * Add items to a to-many relationship from JSON:API DTO
   *
   * @example
   * ```typescript
   * // Add photographs to a contact sheet with edge properties
   * await service.addToRelationshipFromDTO({
   *   id: 'contact-sheet-123',
   *   relationship: 'photograph',
   *   data: [
   *     { id: 'photo-1', type: 'photographs', meta: { position: 1, selected: true } },
   *     { id: 'photo-2', type: 'photographs', meta: { position: 2 } }
   *   ]
   * });
   * ```
   */
  async addToRelationshipFromDTO(params: {
    id: string;
    relationship: keyof R & string;
    data: JsonApiDTORelationshipItem | JsonApiDTORelationshipItem[];
  }): Promise<JsonApiSingleDocument> {
    const relationshipDef = this.descriptor.relationships[params.relationship];

    if (!relationshipDef) {
      throw new BadRequestException(`Unknown relationship: ${params.relationship}`);
    }

    // Normalize data to array
    const dataArray = Array.isArray(params.data) ? params.data : [params.data];

    // Build items with edge properties
    const items = dataArray.map((item) => {
      const edgeProps: Record<string, any> = {};

      // Extract edge properties from meta if relationship has fields
      if (relationshipDef.fields && relationshipDef.fields.length > 0 && item.meta) {
        for (const field of relationshipDef.fields) {
          if (field.name in item.meta) {
            edgeProps[field.name] = item.meta[field.name];
          } else if (field.restrictedTo) {
            // Absent restricted edge key: left out, an existing edge keeps its stored value.
            continue;
          } else if (field.default !== undefined) {
            edgeProps[field.name] = field.default;
          } else if (field.required) {
            throw new BadRequestException(
              `Missing required edge property '${field.name}' for relationship item '${item.id}'`,
            );
          }
        }
      }

      return { id: item.id, edgeProps };
    });

    await this.repository.addToRelationship({
      id: params.id,
      relationship: params.relationship,
      items,
    });

    return this.findById({ id: params.id });
  }

  /**
   * Remove items from a to-many relationship
   *
   * @example
   * ```typescript
   * // Remove photographs from a contact sheet
   * await service.removeFromRelationshipFromDTO({
   *   id: 'contact-sheet-123',
   *   relationship: 'photograph',
   *   data: [
   *     { id: 'photo-1', type: 'photographs' },
   *     { id: 'photo-2', type: 'photographs' }
   *   ]
   * });
   * ```
   */
  async removeFromRelationshipFromDTO(params: {
    id: string;
    relationship: keyof R & string;
    data: { id: string; type: string }[];
  }): Promise<JsonApiSingleDocument> {
    const relationshipDef = this.descriptor.relationships[params.relationship];

    if (!relationshipDef) {
      throw new BadRequestException(`Unknown relationship: ${params.relationship}`);
    }

    await this.repository.removeFromRelationship({
      id: params.id,
      relationship: params.relationship,
      itemIds: params.data.map((item) => item.id),
    });

    return this.findById({ id: params.id });
  }
}

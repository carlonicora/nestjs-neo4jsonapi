import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import {
  CypherType,
  EntityDescriptor,
  FieldDef,
  RelationshipDef,
} from "../../../common/interfaces/entity.schema.interface";
import { entityDescriptorRegistry } from "../../../common/registries/entity-descriptor.registry";
import { relatedNodeRule, RelatedNodeRule } from "../../../common/registries/entity-tenancy.registry";
import { modelRegistry } from "../../../common/registries/registry";
import { JsonApiCursorInterface } from "../../jsonapi/interfaces/jsonapi.cursor.interface";
import type { RbacRecordAction } from "../../../foundations/rbac/access/rbac-access.constants";
import { RBAC_LINKED_MARKER } from "../../../foundations/rbac/access/rbac-access.constants";
import { RbacCacheInvalidator } from "../../../foundations/rbac/access/rbac-cache.invalidator";
import { SecurityService } from "../../security/services/security.service";
import { buildDescriptorMatch } from "../helpers/build-default-match";
import { buildFilterClauses } from "../helpers/build-filter-clauses";
import { buildFulltextTerm } from "../helpers/build-fulltext-term";
import { mergeQueryParams, RESERVED_QUERY_PARAM_KEYS } from "../helpers/merge-query-params";
import {
  buildLegacyOrderByClause,
  buildListOrderByClause,
  buildOrderByClause,
  codeOrderBy,
  CodeOrderBy,
} from "../helpers/build-order-by";
import { updateRelationshipQuery } from "../queries/update.relationship";
import { Neo4jService, Neo4jWriteTransaction, QueryType, TransactionStatement } from "../services/neo4j.service";
import { ExtraWhereCondition, FilterCriterion, SortCriterion } from "../types/filter.criterion";

/** Keys every include item map writes beside its segments (`node`, `hasParent`, `discTarget`); EntityFactory reads them. */
const INCLUDE_ITEM_RESERVED_KEYS: ReadonlySet<string> = new Set(["node", "hasParent", "discTarget"]);

/** One resolved segment of a relationship's nested `include` tree (see `buildIncludeTree`). */
export type IncludeBranch = {
  relationship: string;
  direction: "in" | "out";
  labelName: string;
  /** To-many hop: a list comprehension; to-one: `head([...])`. */
  many: boolean;
  externalSource: boolean;
  children: Map<string, IncludeBranch>;
};

/** The aggregate functions `aggregate` runs. The Cypher function always comes from {@link AGGREGATE_FUNCTIONS}. */
export type AggregateOperation = "count" | "sum" | "avg" | "min" | "max";

/** Code lookup table of the Cypher aggregate functions: the operation name never reaches the query text. */
const AGGREGATE_FUNCTIONS: Readonly<Record<AggregateOperation, string>> = {
  count: "count",
  sum: "sum",
  avg: "avg",
  min: "min",
  max: "max",
};

const AGGREGATE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** An aggregate value as a number: a date or datetime (min / max) becomes epoch milliseconds. */
function aggregateValue(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

/** Fields every node carries whether or not the descriptor lists them. */
const AGGREGATE_BASE_FIELDS: ReadonlySet<string> = new Set(["id", "createdAt", "updatedAt"]);

/**
 * Parameters of `AbstractRepository.aggregate`.
 *
 * - `link`: one edge to a related record, as a filter (`relatedId` set) or as the split (`groupBy: { link: true }`).
 *   The labels and edge type are code (the catalog), never request input.
 * - `groupBy`: an own field of the descriptor, or the linked record.
 * - `currencyField`: an own field the rows are also grouped by (money totalled per currency).
 */
export interface AggregateParams {
  operation: AggregateOperation;
  field?: string;
  filters?: FilterCriterion[];
  extraWhere?: ExtraWhereCondition;
  link?: { cypherLabel: string; cypherDirection: "out" | "in"; relatedLabel: string; relatedId?: string };
  groupBy?: { field: string } | { link: true };
  currencyField?: string;
}

/**
 * One row of `AbstractRepository.aggregate`.
 *
 * Without a split `key` and `label` are null. With a link split: `key` null and `hidden` false is the
 * "None" group (records with no link); `hidden` true is the "Not shown" group (records linked only to
 * records the reader cannot read); otherwise `key` is the related id and `label` is
 * `coalesce(related.name, related.code, related.id)`. `value` of a min / max on a date or datetime
 * field is epoch milliseconds.
 */
export type AggregateRow = {
  key: string | null;
  label: string | null;
  hidden: boolean;
  currency: string | null;
  value: number | null;
  count: number;
};

/**
 * Abstract base repository for Neo4j entities
 *
 * This class provides generic CRUD operations using the schema-first EntityDescriptor pattern.
 * Fields and relationships are defined once in the descriptor, and everything else is derived.
 *
 * @template T - The entity type (e.g., Glossary, Article, Topic)
 * @template R - The relationships record type for autocomplete support
 *
 * Usage pattern:
 * ```typescript
 * export class GlossaryRepository extends AbstractRepository<Glossary, typeof GlossaryDescriptor.relationships> {
 *   protected readonly descriptor = GlossaryDescriptor;
 *
 *   constructor(
 *     neo4j: Neo4jService,
 *     securityService: SecurityService,
 *   ) {
 *     super(neo4j, securityService);
 *   }
 *
 *   // Generic methods (find, findById, create, put, patch, delete, findByRelated) are inherited
 *   // Domain-specific methods can be added here
 * }
 * ```
 */
export abstract class AbstractRepository<
  T,
  R extends Record<string, RelationshipDef> = Record<string, RelationshipDef>,
> implements OnModuleInit {
  protected abstract readonly descriptor: EntityDescriptor<T, R>;

  /**
   * Clears the cached lists of the path labels a committed write can move records into or out of
   * (spec §5.10). Property-injected so subclasses keep their constructors; absent outside Nest.
   */
  @Optional()
  @Inject(RbacCacheInvalidator)
  protected readonly rbacCacheInvalidator?: RbacCacheInvalidator;

  constructor(
    protected readonly neo4j: Neo4jService,
    protected readonly securityService: SecurityService,
    protected readonly clsService: ClsService,
  ) {}

  async onModuleInit() {
    // A projection is another view of a label its owner descriptor defines: it creates no schema.
    if (this.descriptor.isProjection) return;
    const { constraints, indexes, model } = this.descriptor;
    const { nodeName, labelName } = model;

    // Create constraints
    for (const constraint of constraints) {
      await this.neo4j.writeOne({
        query: `CREATE CONSTRAINT ${nodeName}_${constraint.property} IF NOT EXISTS FOR (${nodeName}:${labelName}) REQUIRE ${nodeName}.${constraint.property} IS UNIQUE`,
      });
    }

    // Create indexes
    if (indexes) {
      for (const index of indexes) {
        if (index.type === "FULLTEXT") {
          // Check if index exists and matches expected configuration
          const result = await this.neo4j.read(
            `
            SHOW INDEXES
            YIELD name, type, entityType, labelsOrTypes, properties
            WHERE name = $indexName AND type = 'FULLTEXT' AND entityType = 'NODE'
            RETURN labelsOrTypes AS labels, properties
          `,
            { indexName: index.name },
          );

          const match = result.records[0];
          const labels = match?.get("labels") ?? [];
          const properties = match?.get("properties") ?? [];

          const arraysEqual = (a: string[], b: string[]) => a.length === b.length && a.every((val) => b.includes(val));

          if (!match || !arraysEqual(labels, [labelName]) || !arraysEqual(properties, index.properties)) {
            if (match) {
              // CREATE ... IF NOT EXISTS is a no-op on an existing index of the same name, so drop the mismatched one first.
              await this.neo4j.writeOne({
                query: `DROP INDEX \`${index.name}\` IF EXISTS`,
                queryParams: {},
              });
            }

            await this.neo4j.writeOne({
              query: `
                CREATE FULLTEXT INDEX \`${index.name}\` IF NOT EXISTS
                FOR (n:${[labelName].map((l) => `\`${l}\``).join(" | ")})
                ON EACH [${index.properties.map((p) => `n.\`${p}\``).join(", ")}]
              `,
              queryParams: {},
            });
          }
        }
      }
    }
  }

  /** Whether this repository reads the records of `label` themselves, not a projection of them. */
  owns(label: string): boolean {
    return !!this.descriptor && !this.descriptor.isProjection && this.descriptor.model.labelName === label;
  }

  /**
   * The request aliases initQuery() actually bound and a query may carry in a `WITH`: `company`
   * and `currentUser` when CLS holds them, none when the Neo4jService does not bind request
   * context (`bindRequestContext: false`). A Neo4jService without the flag counts as binding.
   */
  protected boundRequestAliases(): string[] {
    if (this.neo4j.bindsRequestContext === false) return [];
    return [
      ...(this.clsService.get("companyId") ? ["company"] : []),
      ...(this.clsService.get("userId") ? ["currentUser"] : []),
    ];
  }

  /**
   * Refuses every generic write on a projection (`isProjection: true`): its fields are columns a
   * custom query returns, not stored properties, so writing them would put junk on the owner's
   * nodes. Called first by create / put / patch / delete / addToRelationship /
   * removeFromRelationship / withRecordAccess, before any read or write. Reads are not affected.
   */
  protected assertWritable(): void {
    if (!this.descriptor.isProjection) return;
    const { type, labelName } = this.descriptor.model;
    const owner = entityDescriptorRegistry.getByLabel(labelName).find((candidate) => !candidate.isProjection);
    throw new Error(
      `${type} is a projection of ${labelName} (owned by ${owner?.model.type ?? "no registered descriptor"}) and takes no writes: write ${labelName} through its owner's repository.`,
    );
  }

  /**
   * Refuses an entity that needs the `company` alias (company-scoped, or tenancy "self" / { via })
   * when initQuery() does not bind it: an unbound `company` in a MATCH matches every node (tenant
   * leak) and in a CREATE creates an orphan node.
   */
  private assertCompanyBindable(): void {
    if (this.neo4j.bindsRequestContext !== false) return;
    const { isCompanyScoped, tenancy } = this.descriptor;
    if (isCompanyScoped || tenancy === "self" || (tenancy && typeof tenancy === "object")) {
      throw new Error(
        `${this.descriptor.model.type}: needs the request's company, but this app's Neo4j config sets bindRequestContext: false.`,
      );
    }
  }

  /**
   * Builds the default MATCH query for the entity: the company / tenancy predicate and the record
   * path rule for `action` (default "read", spec §5.5). `blockCompanyAndUser` carries no request
   * alias in the `WITH` and keeps the rule. `skipRule` replaces the rule with the
   * `/*rbac:exempt <reason>*\/` marker for a read that must see every record of the company
   * whatever the caller may read (e.g. document numbering); the company / tenancy match stays.
   */
  protected buildDefaultMatch(options?: {
    searchField?: string;
    blockCompanyAndUser?: boolean;
    action?: RbacRecordAction;
    skipRule?: { reason: string };
  }): string {
    return this.buildDefaultMatchInternal({ ...options, existenceCheck: this.existenceCheckActive });
  }

  /**
   * True only while `buildExistenceMatch` runs. `buildDefaultMatch` reads it, so an existence probe
   * still goes through a subclass override of `buildDefaultMatch` (e.g. a filter that hides some
   * records from every read) while `existenceCheck` stays out of the signature apps can call.
   */
  private existenceCheckActive = false;

  /**
   * The match of an existence probe (`_validateForbidden`, the write checks): no request aliases,
   * the path rule skipped and the existence marker emitted, built through `buildDefaultMatch` so a
   * subclass override still applies.
   */
  private buildExistenceMatch(params: { searchField: string }): string {
    this.existenceCheckActive = true;
    try {
      return this.buildDefaultMatch({ searchField: params.searchField, blockCompanyAndUser: true });
    } finally {
      this.existenceCheckActive = false;
    }
  }

  /**
   * An existence probe (`_validateForbidden`, the write checks) bound to the caller's company, the
   * way `initQuery()` binds it: a record of another company is not found (404, as a missing one),
   * so the answer never tells the caller that an id exists in another company. Only a record the
   * caller's company holds but the caller may not reach answers 403. With no company in the
   * context (an automated job) or a Neo4jService that does not bind request context, the probe
   * looks in every company, as `buildDefaultMatch` does for the same context.
   */
  protected buildCompanyExistenceProbe(params: { searchField: string }): { query: string; companyId: string | null } {
    const companyId: string | null =
      this.neo4j.bindsRequestContext === false ? null : (this.clsService.get("companyId") ?? null);
    return {
      query: `
        ${companyId ? `MATCH (company:Company {id: $companyId})` : ``}
        ${this.buildExistenceMatch({ searchField: params.searchField })}
      `,
      companyId,
    };
  }

  /**
   * `buildDefaultMatch` plus `existenceCheck`, set only through `buildExistenceMatch`: the rule is
   * skipped and the existence marker emitted.
   */
  private buildDefaultMatchInternal(options?: {
    searchField?: string;
    blockCompanyAndUser?: boolean;
    action?: RbacRecordAction;
    existenceCheck?: boolean;
    skipRule?: { reason: string };
  }): string {
    this.assertCompanyBindable();
    return buildDescriptorMatch({
      descriptor: this.descriptor,
      alias: this.descriptor.model.nodeName,
      searchField: options?.searchField,
      action: options?.action,
      existenceCheck: options?.existenceCheck,
      ...(options?.skipRule ? { skipRule: options.skipRule } : {}),
      aliases: options?.blockCompanyAndUser ? [] : this.boundRequestAliases(),
      securityService: this.securityService,
    });
  }

  /**
   * Builds the user access validation snippet
   */
  protected buildUserHasAccess(): string {
    const { nodeName } = this.descriptor.model;
    return `WITH ${nodeName}`;
  }

  /**
   * The access check of a read, always ending on a `WITH`, so the clause that follows (a filter's
   * `WHERE`, an `ORDER BY`) has one to attach to. An automated job has no check: without the
   * `WITH *` its filter would be a second `WHERE` right after the one of the match before it. It
   * carries every variable and removes no row, and a read made by a user is built as before.
   */
  protected buildAccessCheck(): string {
    const check = this.securityService.userHasAccess({ validator: () => this.buildUserHasAccess() });
    return check?.trim() ? check : `WITH *`;
  }

  /**
   * Builds the RETURN statement including all relationships from descriptor
   * For relationships with fields (edge properties):
   * - SINGLE relationships: uses aliased columns for edge properties
   * - MANY relationships: aggregates edge props FIRST, then UNWINDs nodes for inclusion
   *
   * This ensures readOne() gets complete edge props collections even with multiple related entities.
   *
   * A `many` relationship declaring `readAs: "list"` is not matched here: it is read as list
   * columns (see `buildListColumns()`) appended to the RETURN after every other column, so they
   * are evaluated after any WITH / UNWIND this statement emits and never multiply rows. Without
   * such a relationship the statement is unchanged.
   */
  protected buildReturnStatement(): string {
    const { nodeName, labelName } = this.descriptor.model;
    const { relationships, isCompanyScoped } = this.descriptor;

    // Linked records are not filtered (spec §3): the dev/test guard ignores every pattern after this marker.
    let query = `${RBAC_LINKED_MARKER}\n`;
    const returnParts = [nodeName];
    const emittedIncludeAliases = new Set<string>();
    const collectParts: string[] = []; // For MANY relationships with edge fields
    const manyRelationshipsWithFields: Array<{ name: string; relatedNodeName: string }> = [];
    const listParts: string[] = []; // `readAs: "list"` relationships, appended to the RETURN

    // Match company relationship only for company-scoped entities
    if (isCompanyScoped) {
      query += `MATCH (${nodeName}:${labelName})-[:BELONGS_TO]->(${nodeName}_company:Company)\n`;
      returnParts.push(`${nodeName}_company`);
    }

    // Build relationship matches from descriptor
    for (const [name, rel] of Object.entries(relationships)) {
      // Skip company relationship for company-scoped entities - already handled above
      if (isCompanyScoped && name === "company" && rel.relationship === "BELONGS_TO") {
        continue;
      }
      const relatedNodeName = `${nodeName}_${name}`;
      const relAlias = `${nodeName}_${name}_relationship`;

      // Opted-in list read: no MATCH, list columns appended to the RETURN below.
      if (rel.readAs === "list" && rel.cardinality === "many") {
        listParts.push(...this.buildListColumns(name, rel));
        continue;
      }
      // Use OPTIONAL MATCH for: many cardinality OR optional single relationships (required: false)
      const isOptional = rel.cardinality === "many" || rel.required === false;
      const matchType = isOptional ? "OPTIONAL MATCH" : "MATCH";

      // Use named relationship pattern when fields exist to capture edge properties
      const hasFields = rel.fields && rel.fields.length > 0;
      const relPattern = hasFields ? `[${relAlias}:${rel.relationship}]` : `[:${rel.relationship}]`;

      // Multi-label polymorphic relationship: targets span several distinct Neo4j
      // labels (e.g. AssistantMessage.references → Order | Account | Person).
      // The descriptor's `rel.model` is a placeholder here; constraining on its
      // label would make the MATCH unable to hit any real edge. Instead we drop
      // the label, then filter via a WHERE that intersects labels(target) with
      // the registered candidate labels. The `discriminatorRelationship`
      // case stays on the existing single-label path.
      const isMultiLabelPoly = !!(rel.polymorphic && !rel.polymorphic.discriminatorRelationship);
      const labelConstraint = isMultiLabelPoly ? "" : `:${rel.model.labelName}`;

      if (rel.direction === "in") {
        // (related)-[:REL]->(this)
        query += `${matchType} (${nodeName})<-${relPattern}-(${relatedNodeName}${labelConstraint})\n`;
      } else {
        // (this)-[:REL]->(related)
        query += `${matchType} (${nodeName})-${relPattern}->(${relatedNodeName}${labelConstraint})\n`;
      }

      // Multi-label polymorphic: filter the optional match's target to the
      // registered candidate labels. `IS NULL OR ...` preserves the outer
      // OPTIONAL MATCH semantics when no edge exists.
      if (isMultiLabelPoly) {
        query += `WHERE ${relatedNodeName} IS NULL OR any(l IN labels(${relatedNodeName}) WHERE l IN $polyLabels_${name})\n`;
      }

      // Add polymorphic discriminator existence check
      if (rel.polymorphic?.discriminatorRelationship) {
        const discRel = rel.polymorphic.discriminatorRelationship;
        const discDir = rel.polymorphic.discriminatorDirection ?? "out";
        const hasParentAlias = `${relatedNodeName}_hasParent`;
        if (discDir === "out") {
          returnParts.push(`EXISTS((${relatedNodeName})-[:${discRel}]->()) AS ${hasParentAlias}`);
        } else {
          returnParts.push(`EXISTS((${relatedNodeName})<-[:${discRel}]-()) AS ${hasParentAlias}`);
        }

        // Optionally fetch the discriminator target (parent) for inclusion
        if (rel.polymorphic.includeDiscriminatorTarget) {
          const discTargetNodeName = `${relatedNodeName}_discTarget`;
          if (discDir === "out") {
            query += `OPTIONAL MATCH (${relatedNodeName})-[:${discRel}]->(${discTargetNodeName}:${rel.model.labelName})\n`;
          } else {
            query += `OPTIONAL MATCH (${relatedNodeName})<-[:${discRel}]-(${discTargetNodeName}:${rel.model.labelName})\n`;
          }
          returnParts.push(this.projectRelatedNode(discTargetNodeName, rel.externalSource));
        }
      }

      // Add edge properties handling
      if (hasFields) {
        if (rel.cardinality === "one") {
          // SINGLE relationship: aliased columns for edge properties (existing behavior)
          returnParts.push(this.projectRelatedNode(relatedNodeName, rel.externalSource));
          for (const field of rel.fields!) {
            returnParts.push(`${relAlias}.${field.name} AS ${nodeName}_${name}_relationship_${field.name}`);
          }
        } else {
          // MANY relationship with fields: aggregate nodes and edge props together
          // Don't add to returnParts yet - will UNWIND after aggregation
          manyRelationshipsWithFields.push({ name, relatedNodeName });
          const collected = rel.externalSource ? this.idOnlyNodeExpression(relatedNodeName) : relatedNodeName;
          collectParts.push(`COLLECT(DISTINCT ${collected}) AS ${relatedNodeName}s`);
          const edgePropsFields = rel.fields!.map((f) => `${f.name}: ${relAlias}.${f.name}`).join(", ");
          collectParts.push(
            `COLLECT(CASE WHEN ${relatedNodeName} IS NOT NULL THEN { nodeId: ${relatedNodeName}.id, edgeProps: {${edgePropsFields}} } END) AS ${nodeName}_${name}_edgePropsCollection`,
          );
        }
      } else {
        // No fields - just include the related node directly
        returnParts.push(this.projectRelatedNode(relatedNodeName, rel.externalSource));
      }

      // Nested include expansion — emits OPTIONAL MATCH clauses for each dot-path
      // declared on this relationship. Deduplicates shared path prefixes.
      if (rel.include && rel.include.length > 0) {
        for (const path of rel.include) {
          let currentAlias = relatedNodeName; // e.g. "round_turns"
          let currentNodeName = rel.model.nodeName; // e.g. "turn"
          const segments = path.split(".");
          for (const [segmentIndex, segment] of segments.entries()) {
            const targetModel = modelRegistry.get(currentNodeName);
            const candidates = [
              ...(targetModel?.singleChildrenRelationships ?? []),
              ...(targetModel?.childrenRelationships ?? []),
            ];
            const nested = candidates.find((r) => r.relationshipName === segment);
            if (!nested || !nested.relationship || !nested.direction) {
              // Descriptor authoring error (wrong `include` string), surfaced at
              // query-build time — a programming defect, not an HTTP condition,
              // so throw a plain Error rather than an HttpException/500.
              throw new Error(
                `include "${path}": relationship "${segment}" not found on "${currentNodeName}". ` +
                  `Each include segment must be a relationship key on the target descriptor.`,
              );
            }
            const nestedLabel = modelRegistry.get(nested.nodeName)?.labelName;
            if (!nestedLabel) {
              throw new Error(
                `include "${path}": target model "${nested.nodeName}" for segment "${segment}" is not registered. ` +
                  `Ensure the related entity's module is loaded so its model is in the registry.`,
              );
            }
            const childAlias = `${currentAlias}_${segment}`;
            if (!emittedIncludeAliases.has(childAlias)) {
              emittedIncludeAliases.add(childAlias);
              const pattern =
                nested.direction === "in"
                  ? `(${currentAlias})<-[:${nested.relationship}]-(${childAlias}:${nestedLabel})`
                  : `(${currentAlias})-[:${nested.relationship}]->(${childAlias}:${nestedLabel})`;
              query += `OPTIONAL MATCH ${pattern}\n`;
              returnParts.push(this.projectRelatedNode(childAlias, nested.externalSource));
            }
            if (nested.externalSource && segmentIndex < segments.length - 1) {
              throw new Error(
                `include "${path}": relationship "${segment}" on "${currentNodeName}" is an externalSource ` +
                  `relationship; its node is projected as id + labels only and cannot be expanded further.`,
              );
            }
            currentAlias = childAlias;
            currentNodeName = nested.nodeName;
          }
        }
      }
    }

    const listSuffix = listParts.length > 0 ? `, ${listParts.join(", ")}` : "";

    // Build the final query
    if (collectParts.length > 0) {
      // Aggregate MANY relationships with edge props FIRST (reduces to 1 row)
      query += `WITH ${returnParts.join(", ")}, ${collectParts.join(", ")}\n`;

      // UNWIND the collected nodes for EntityFactory inclusion
      // All rows after UNWIND share the same edgePropsCollection
      for (const { relatedNodeName } of manyRelationshipsWithFields) {
        query += `UNWIND CASE WHEN size(${relatedNodeName}s) > 0 THEN ${relatedNodeName}s ELSE [null] END AS ${relatedNodeName}\n`;
        returnParts.push(relatedNodeName);
      }

      // Build RETURN with all parts plus the edgePropsCollections
      const edgePropsCollectionNames = collectParts
        .filter((p) => p.includes("_edgePropsCollection"))
        .map((p) => p.split(" AS ")[1]);
      // After WITH, relationship variables used in aliases are out of scope.
      // Use only the alias names in the RETURN clause.
      const returnPartsForReturn = returnParts.map((part) => {
        const asIndex = part.indexOf(" AS ");
        return asIndex >= 0 ? part.substring(asIndex + 4) : part;
      });
      query += `RETURN ${returnPartsForReturn.join(", ")}, ${edgePropsCollectionNames.join(", ")}${listSuffix}`;
    } else {
      query += `RETURN ${returnParts.join(", ")}${listSuffix}`;
    }

    return query;
  }

  /**
   * The RETURN columns of a `many` relationship declaring `readAs: "list"`; they reference only
   * the root node alias, so they stay valid after any WITH that carries it.
   * - `<root>_<name>`: one pattern-comprehension column holding a list. Each item is the related
   *   node (id-only map for an externalSource relationship), or, when the relationship has nested
   *   includes or a polymorphic discriminator, an item map `{ node, <segment>: …, hasParent,
   *   discTarget }`. EntityFactory reads an item map's keys as the `<alias>_<key>` columns of that item.
   * - `<root>_<name>_edgePropsCollection` when the relationship has edge fields:
   *   `[{ nodeId, edgeProps }]`, always complete.
   * Nested includes form a tree (shared prefixes once): a to-many segment is a list comprehension,
   * a to-one segment `head([...])`, both keys of the item map.
   *
   * The pattern of the relationship is the same text in both columns, so an override may
   * string-replace it (e.g. to add a property predicate to the target node).
   */
  protected buildListColumns(name: string, rel: RelationshipDef): string[] {
    const { nodeName } = this.descriptor.model;
    const relatedNodeName = `${nodeName}_${name}`;
    const relAlias = `${nodeName}_${name}_relationship`;
    const hasFields = !!(rel.fields && rel.fields.length > 0);
    const relPattern = hasFields ? `[${relAlias}:${rel.relationship}]` : `[:${rel.relationship}]`;

    // Multi-label polymorphic: no label on the target, filtered by the registered candidate labels.
    const isMultiLabelPoly = !!(rel.polymorphic && !rel.polymorphic.discriminatorRelationship);
    const labelConstraint = isMultiLabelPoly ? "" : `:${rel.model.labelName}`;
    const pattern =
      rel.direction === "in"
        ? `(${nodeName})<-${relPattern}-(${relatedNodeName}${labelConstraint})`
        : `(${nodeName})-${relPattern}->(${relatedNodeName}${labelConstraint})`;
    const where = isMultiLabelPoly ? ` WHERE any(l IN labels(${relatedNodeName}) WHERE l IN $polyLabels_${name})` : "";

    const itemEntries: string[] = [];
    for (const [segment, branch] of this.buildIncludeTree(rel)) {
      itemEntries.push(`${segment}: ${this.includeExpression(relatedNodeName, segment, branch)}`);
    }

    // Polymorphic discriminator: existence of the discriminator edge, and optionally its target.
    const discRel = rel.polymorphic?.discriminatorRelationship;
    if (discRel) {
      const discDir = rel.polymorphic?.discriminatorDirection ?? "out";
      itemEntries.push(
        discDir === "out"
          ? `hasParent: EXISTS((${relatedNodeName})-[:${discRel}]->())`
          : `hasParent: EXISTS((${relatedNodeName})<-[:${discRel}]-())`,
      );
      if (rel.polymorphic?.includeDiscriminatorTarget) {
        const discTargetNodeName = `${relatedNodeName}_discTarget`;
        const discTargetPattern =
          discDir === "out"
            ? `(${relatedNodeName})-[:${discRel}]->(${discTargetNodeName}:${rel.model.labelName})`
            : `(${relatedNodeName})<-[:${discRel}]-(${discTargetNodeName}:${rel.model.labelName})`;
        itemEntries.push(
          `discTarget: head([${discTargetPattern} | ${this.relatedNodeExpression(discTargetNodeName, rel.externalSource)}])`,
        );
      }
    }

    const node = this.relatedNodeExpression(relatedNodeName, rel.externalSource);
    const item = itemEntries.length > 0 ? `{ node: ${node}, ${itemEntries.join(", ")} }` : node;
    const columns = [`[${pattern}${where} | ${item}] AS ${relatedNodeName}`];

    if (hasFields) {
      const edgePropsFields = rel.fields!.map((f) => `${f.name}: ${relAlias}.${f.name}`).join(", ");
      columns.push(
        `[${pattern}${where} | { nodeId: ${relatedNodeName}.id, edgeProps: {${edgePropsFields}} }] AS ${nodeName}_${name}_edgePropsCollection`,
      );
    }
    return columns;
  }

  /**
   * The nested `include` paths of a `readAs: "list"` relationship (see `buildListColumns()`) as a
   * tree keyed by segment, shared prefixes
   * merged. Each segment is resolved on the target descriptor, by JSON:API type first, as
   * EntityFactory and DescriptorBasedSerialiser do: the type is the registry's unique key, while a
   * nodeName is shared by a projection of the same label (e.g. a portal view), and get(nodeName)
   * answers with whichever registered last.
   *
   * Throws on a descriptor authoring error (unknown segment, unregistered target, expansion past an
   * externalSource node): a programming defect surfaced at query-build time, not an HTTP condition.
   */
  protected buildIncludeTree(rel: RelationshipDef): Map<string, IncludeBranch> {
    const tree = new Map<string, IncludeBranch>();
    for (const path of rel.include ?? []) {
      let level = tree;
      let currentNodeName = rel.model.nodeName;
      let currentType: string | undefined = rel.model.type;
      const segments = path.split(".");
      for (const [segmentIndex, segment] of segments.entries()) {
        if (INCLUDE_ITEM_RESERVED_KEYS.has(segment)) {
          throw new Error(
            `include "${path}": segment "${segment}" is reserved; an include item map already uses the keys ` +
              `${[...INCLUDE_ITEM_RESERVED_KEYS].join(", ")}. Rename the relationship key.`,
          );
        }
        const targetModel =
          (currentType ? modelRegistry.getByType(currentType) : undefined) ?? modelRegistry.get(currentNodeName);
        const single = (targetModel?.singleChildrenRelationships ?? []).find((r) => r.relationshipName === segment);
        const nested = single ?? (targetModel?.childrenRelationships ?? []).find((r) => r.relationshipName === segment);
        if (!nested || !nested.relationship || !nested.direction) {
          throw new Error(
            `include "${path}": relationship "${segment}" not found on "${currentNodeName}". ` +
              `Each include segment must be a relationship key on the target descriptor.`,
          );
        }
        const labelName = (
          (nested.type ? modelRegistry.getByType(nested.type) : undefined) ?? modelRegistry.get(nested.nodeName)
        )?.labelName;
        if (!labelName) {
          throw new Error(
            `include "${path}": target model "${nested.nodeName}" for segment "${segment}" is not registered. ` +
              `Ensure the related entity's module is loaded so its model is in the registry.`,
          );
        }
        if (nested.externalSource && segmentIndex < segments.length - 1) {
          throw new Error(
            `include "${path}": relationship "${segment}" on "${currentNodeName}" is an externalSource ` +
              `relationship; its node is projected as id + labels only and cannot be expanded further.`,
          );
        }
        let branch = level.get(segment);
        if (!branch) {
          branch = {
            relationship: nested.relationship,
            direction: nested.direction,
            labelName,
            many: !single && nested.cardinality !== "one",
            externalSource: !!nested.externalSource,
            children: new Map(),
          };
          level.set(segment, branch);
        }
        level = branch.children;
        currentNodeName = nested.nodeName;
        currentType = nested.type;
      }
    }
    return tree;
  }

  /**
   * The Cypher expression of one nested include segment rooted on `parentAlias`: a list
   * comprehension for a to-many segment, `head([...])` for a to-one one. Each item is the node,
   * or `{ node, <child segment>: … }` when the segment has deeper includes.
   */
  protected includeExpression(parentAlias: string, segment: string, branch: IncludeBranch): string {
    const alias = `${parentAlias}_${segment}`;
    const pattern =
      branch.direction === "in"
        ? `(${parentAlias})<-[:${branch.relationship}]-(${alias}:${branch.labelName})`
        : `(${parentAlias})-[:${branch.relationship}]->(${alias}:${branch.labelName})`;
    const node = this.relatedNodeExpression(alias, branch.externalSource);
    const children = [...branch.children].map(
      ([childSegment, childBranch]) => `${childSegment}: ${this.includeExpression(alias, childSegment, childBranch)}`,
    );
    const item = children.length > 0 ? `{ node: ${node}, ${children.join(", ")} }` : node;
    const list = `[${pattern} | ${item}]`;
    return branch.many ? list : `head(${list})`;
  }

  /** A related node inside an expression: the node itself, or its id-only map for an externalSource relationship. */
  protected relatedNodeExpression(alias: string, externalSource?: boolean): string {
    return externalSource ? this.idOnlyNodeExpression(alias) : alias;
  }

  /**
   * Cypher map in the Neo4j node shape EntityFactory maps (`{ labels, properties }`),
   * carrying only the node's id: used for `externalSource` relationships, whose
   * records live outside this database, so no stored property is ever returned.
   * Labels are kept because polymorphic discriminators resolve the target by label.
   */
  protected idOnlyNodeExpression(alias: string): string {
    return `CASE WHEN ${alias} IS NULL THEN NULL ELSE { labels: labels(${alias}), properties: { id: ${alias}.id } } END`;
  }

  /** The RETURN part for a related node: the node itself, or its id-only projection for an externalSource relationship. */
  protected projectRelatedNode(alias: string, externalSource?: boolean): string {
    return externalSource ? `${this.idOnlyNodeExpression(alias)} AS ${alias}` : alias;
  }

  /**
   * The RETURN part for a node whose read must not ship some of its stored properties:
   * `<map> AS <alias>`, where the map is in the Neo4j node shape EntityFactory maps
   * (`{ labels, properties }`). For reads that return whole nodes through `readOne`/`readMany`
   * but never use a large property (an `embedding` vector, a long text): a plain node column
   * ships it on every row. Anything the query computes from an omitted property (a filter, a
   * cosine score) still runs in the database; only the result leaves it out.
   *
   * `properties` is an explicit list, not `.*`: `.*` still loads every property, the omitted
   * ones included, before the map is built. The list is what the descriptor's mapper reads:
   * `id`, `createdAt`, `updatedAt`, every field, and every computed and virtual field name
   * (a computed field may read the stored property of the same name), minus `omit`. So:
   * - a stored property the descriptor does not declare is not returned;
   * - a listed property the node does not store comes back as null in the map; EntityFactory
   *   drops a null key of a node-shaped map, so the mapped entity reads it as absent, as with a
   *   plain node column.
   *
   * The column keeps the alias, so EntityFactory finds the root node (`nodeName`) or a related
   * node (`<nodeName>_<relationship>`) as with a plain node column. Labels are kept for
   * polymorphic discriminators. For a related node pass its `descriptor`; `omit` is then typed
   * against that entity. The alias and the property names go into the Cypher text (they cannot
   * be parameters): each must be a plain identifier (property names are also backtick-quoted),
   * anything else throws.
   *
   * @example `RETURN ${this.projectNodeOmitting(massimaMeta.nodeName, ["embedding"])}, score`
   * @example `${this.projectNodeOmitting("massima_judgement", ["abstract"], JudgementDescriptor)}`
   */
  protected projectNodeOmitting<N = T>(
    alias: string,
    omit: readonly (keyof N & string)[],
    descriptor: EntityDescriptor<N, any> = this.descriptor as unknown as EntityDescriptor<N, any>,
  ): string {
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
    if (!identifier.test(alias)) throw new Error(`projectNodeOmitting: invalid alias ${JSON.stringify(alias)}`);

    const omitted = new Set<string>(omit);
    const names = [
      ...new Set([
        "id",
        "createdAt",
        "updatedAt",
        ...descriptor.fieldNames,
        ...Object.keys(descriptor.computed ?? {}),
        ...Object.keys(descriptor.virtualFields ?? {}),
      ]),
    ].filter((name) => !omitted.has(name));

    const invalid = [...names, ...omit].filter((name) => !identifier.test(name));
    if (invalid.length > 0) throw new Error(`projectNodeOmitting: invalid property names ${JSON.stringify(invalid)}`);

    const properties = names.map((name) => `.\`${name}\``).join(", ");
    return `CASE WHEN ${alias} IS NULL THEN NULL ELSE { labels: labels(${alias}), properties: ${alias} { ${properties} } } END AS ${alias}`;
  }

  /**
   * Parameters the return statement references, bound on every query that carries it: each
   * generic read (find, findById and its existence check, findByIds, findByRelated,
   * findByRelatedEdge) and every custom read that appends it through
   * {@link appendReturnStatement}. Override it with {@link buildReturnStatement} when the return
   * statement needs a value: a value in a return statement is a `$parameter` supplied here,
   * never a literal. Default: none.
   *
   * A key must not collide with a parameter the query already binds (`searchValue`, `ids`,
   * `relatedIds`, a filter or `extraWhere` param, a custom read's own param) or the framework
   * reserves (`companyId`, `currentUserId`, `term`, `cursor`, `take`, `polyLabels_*`): building
   * such a query throws.
   */
  protected returnStatementParams(): Record<string, unknown> {
    return {};
  }

  /**
   * Appends {@link buildReturnStatement} to `query.query` and binds what it references in
   * `query.queryParams`: the polymorphic label lists ({@link getPolyLabelParams}) and
   * {@link returnStatementParams}. Custom reads in a subclass call this instead of interpolating
   * `buildReturnStatement()`, so the statement and its parameters cannot be separated. Call it
   * after the query's own params are set (`{CURSOR}`, if any, goes before it).
   *
   * @param query - The query to complete; its text and params are both updated
   * @param tail - Cypher that must follow the return statement (an `ORDER BY` on returned
   *   columns, a `LIMIT`), appended after it
   * @param options.returnStatement - A variant of this repository's return statement to append in
   *   place of {@link buildReturnStatement}, for a read that carries extra columns through it. It
   *   uses the same {@link returnStatementParams}, which are bound the same way.
   * @throws Error when a {@link returnStatementParams} key collides with a parameter `query`
   *   already binds or the framework reserves
   */
  protected appendReturnStatement(
    query: { query: string; queryParams?: Record<string, any> },
    tail?: string,
    options?: { returnStatement?: string },
  ): void {
    const existing = query.queryParams ?? {};
    const merged: Record<string, any> = { ...existing };
    for (const [key, value] of Object.entries(this.getPolyLabelParams())) {
      if (!Object.prototype.hasOwnProperty.call(existing, key)) merged[key] = value;
    }
    for (const [key, value] of Object.entries(this.returnStatementParams())) {
      if (
        Object.prototype.hasOwnProperty.call(existing, key) ||
        RESERVED_QUERY_PARAM_KEYS.has(key) ||
        key.startsWith("polyLabels_")
      ) {
        throw new Error(
          `${this.descriptor.model.type}: returnStatementParams() key "${key}" collides with a parameter the query already binds or the framework reserves; rename it.`,
        );
      }
      merged[key] = value;
    }
    query.queryParams = merged;
    query.query += `
      ${options?.returnStatement ?? this.buildReturnStatement()}
      ${tail ?? ""}
    `;
  }

  /**
   * Returns the Cypher query parameters that `buildReturnStatement` references
   * for multi-label polymorphic relationships. Each entry maps
   * `polyLabels_<relationshipName>` → the list of Neo4j labels accepted as
   * candidates for that relationship's polymorphic target.
   *
   * {@link appendReturnStatement} binds it; a call site that still interpolates
   * `buildReturnStatement()` must spread this into `query.queryParams`. Returns an empty object when no multi-label
   * polymorphic relationships exist, making it a no-op for every descriptor
   * that does not use this shape.
   */
  protected getPolyLabelParams(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    const rels = this.descriptor?.relationships ?? {};
    for (const [name, rel] of Object.entries(rels)) {
      const poly = (rel as RelationshipDef).polymorphic;
      if (poly && !poly.discriminatorRelationship) {
        out[`polyLabels_${name}`] = (poly.candidates ?? []).map((c) => c.labelName).filter((l): l is string => !!l);
      }
    }
    return out;
  }

  /**
   * Validates if the user has access to the entity
   * Throws Forbidden exception if entity exists but user doesn't have access
   */
  protected async _validateForbidden(params: {
    response: T | null;
    searchField: string;
    searchValue: string;
  }): Promise<T | null> {
    if (params.response) return params.response;

    const probe = this.buildCompanyExistenceProbe({ searchField: params.searchField });
    const existsQuery = this.neo4j.initQuery({ serialiser: this.descriptor.model });
    existsQuery.queryParams = {
      companyId: probe.companyId,
      currentUserId: null,
      searchValue: params.searchValue,
      ...this.getPolyLabelParams(),
    };
    existsQuery.query = probe.query;
    this.appendReturnStatement(existsQuery);
    const exists = await this.neo4j.readOne(existsQuery);

    if (exists) throw new HttpException(`Forbidden`, HttpStatus.FORBIDDEN);

    return null;
  }

  /**
   * Field name → descriptor type, passed to `buildFilterClauses` so a filter on a
   * "date" / "datetime" / "time" field casts its bound value to the stored Neo4j temporal.
   */
  protected filterFieldTypes(): Record<string, CypherType> {
    const fieldTypes: Record<string, CypherType> = {};
    for (const [name, def] of Object.entries(this.descriptor.fields ?? {}) as [string, FieldDef | undefined][]) {
      if (def?.type) fieldTypes[name] = def.type;
    }
    return fieldTypes;
  }

  /**
   * Fulltext branch shared by `find` and `findByRelated`.
   *
   * Every hit passes the SAME `buildDefaultMatch()` + `buildUserHasAccess()` as the
   * non-term branch, so a term search can never return a node the plain list would
   * hide (another company's node, or one the current user has no access to). The
   * access block runs inside a `CALL {}` per hit, restricted to that node, so the
   * fulltext `score` survives the `WITH` clauses that subclass overrides emit, and
   * results stay ordered by `score DESC`.
   *
   * @param hitFilter - optional predicate over the raw `node` yielded by the index
   * @param filterClause - optional structured-filter clause over the entity alias
   * @param orderByClause - optional code-built ORDER BY replacing `ORDER BY score DESC` (a requested
   *   sort on search results, from {@link buildListOrderByClause}); it may reference the entity alias and `score`
   */
  protected buildFulltextAccessCheckedMatch(params: {
    hitFilter?: string;
    filterClause?: string;
    orderByClause?: string;
  }): string {
    const { nodeName } = this.descriptor.model;
    const aliases = this.boundRequestAliases();
    const carried = [nodeName, ...aliases].join(", ");

    return `CALL db.index.fulltext.queryNodes("${this.descriptor.fulltextIndexName}", $term)
      YIELD node, score
      ${params.hitFilter ? `WHERE ${params.hitFilter}` : ``}
      WITH ${["node AS " + nodeName, "score", ...aliases].join(", ")}
      CALL {
        WITH ${carried}
        ${this.buildDefaultMatch()}
        ${this.securityService.userHasAccess({ validator: () => this.buildUserHasAccess() })}
        RETURN true AS ${nodeName}_fulltextAccess
        LIMIT 1
      }
      WITH ${carried}, score
      ${params.filterClause ? `WHERE ${params.filterClause}` : ``}
      ${params.orderByClause ?? "ORDER BY score DESC"}
    `;
  }

  /**
   * ORDER BY for a fulltext search with a requested sort: the sort keys, then `score DESC`, then
   * `<alias>.id ASC`. `undefined` without a sort, so search results keep their relevance order.
   * `sortExpressions` supplies code-authored keys for sort fields that are not a plain property.
   */
  private buildSearchOrderByClause(
    orderByFields?: SortCriterion[],
    sortExpressions?: Record<string, CodeOrderBy>,
  ): string | undefined {
    if (!orderByFields?.length) return undefined;
    return buildListOrderByClause({
      nodeAlias: this.descriptor.model.nodeName,
      sort: orderByFields,
      // Never used: a sort is present. Required by the helper for the no-sort path.
      defaultOrderBy: codeOrderBy("score DESC"),
      scoreVariable: "score",
      expressions: sortExpressions,
    });
  }

  /**
   * ORDER BY for a requested sort without a search term. Without `sortExpressions` it is the
   * unchanged {@link buildOrderByClause}; with them the sort goes through
   * {@link buildListOrderByClause} so a field can map to a code-authored expression.
   */
  private buildSortedOrderByClause(
    orderByFields: SortCriterion[],
    sortExpressions?: Record<string, CodeOrderBy>,
  ): string {
    const { nodeName } = this.descriptor.model;
    if (!sortExpressions) return buildOrderByClause({ nodeAlias: nodeName, sort: orderByFields });
    return buildListOrderByClause({
      nodeAlias: nodeName,
      sort: orderByFields,
      // Never used: a sort is present. Required by the helper for the no-sort path.
      defaultOrderBy: codeOrderBy(`${nodeName}.id ASC`),
      expressions: sortExpressions,
    });
  }

  /**
   * Find entities with optional search term, ordering, pagination, and structured filters.
   *
   * Backwards-compatible: callers that only pass { term, orderBy, cursor, fetchAll } continue to work.
   * New callers may pass:
   *   - filters: FilterCriterion[]    → appended to WHERE as AND-joined parameterised fragments
   *   - orderByFields: SortCriterion[] → multi-key ORDER BY ending in `<alias>.id ASC`; overrides legacy orderBy
   *     string when present; with a term it orders the search results, then `score DESC`, then id
   *   - sortExpressions: Record<string, CodeOrderBy> → code-authored ORDER BY keys for sort fields that
   *     are not a plain property (a rank); used only with orderByFields. Omitting it builds the identical query
   *   - extraWhere: ExtraWhereCondition → a caller-built condition on the entity node, wrapped in parentheses
   *     and AND-ed with `filters` in both the default and the full-text branch, so it narrows the rows
   *     BEFORE the cursor (the page limit counts only matching rows). `extraWhere.clause` is caller-written
   *     code that must never contain request input: every value goes in `extraWhere.params`, which are
   *     merged into the query parameters. Omitting it builds the identical query. A param whose name is
   *     already bound (companyId, currentUserId, term, a filter param) or reserved (cursor, take) is
   *     ignored and an error is logged: the framework value wins
   */
  async find(params: {
    fetchAll?: boolean;
    term?: string;
    orderBy?: string;
    orderByFields?: SortCriterion[];
    /** Code-authored ORDER BY keys for sort fields that are not a plain property; used with orderByFields. */
    sortExpressions?: Record<string, CodeOrderBy>;
    filters?: FilterCriterion[];
    cursor?: JsonApiCursorInterface;
    /** Caller-written, parameterised condition AND-ed with `filters`; never request input in `clause`. */
    extraWhere?: ExtraWhereCondition;
  }): Promise<T[]> {
    const { nodeName } = this.descriptor.model;
    const query = this.neo4j.initQuery({
      cursor: params.cursor,
      serialiser: this.descriptor.model,
      fetchAll: params.fetchAll,
    });

    query.queryParams = {
      ...query.queryParams,
      term: buildFulltextTerm(params.term),
      ...this.getPolyLabelParams(),
    };

    const filterResult = buildFilterClauses({
      nodeAlias: nodeName,
      filters: params.filters ?? [],
      paramPrefix: "filter",
      fieldTypes: this.filterFieldTypes(),
    });
    query.queryParams = mergeQueryParams({ ...query.queryParams, ...filterResult.params }, params.extraWhere?.params, {
      source: "extraWhere",
      onCollision: "frameworkWins",
    });

    const whereClause = [filterResult.clause, params.extraWhere ? `(${params.extraWhere.clause})` : ""]
      .filter(Boolean)
      .join(" AND ");

    const orderByClause =
      params.orderByFields && params.orderByFields.length
        ? this.buildSortedOrderByClause(params.orderByFields, params.sortExpressions)
        : buildLegacyOrderByClause({
            nodeAlias: nodeName,
            orderBy: params.orderBy,
            fallback: this.descriptor.defaultOrderBy,
          });

    if (params.term && this.descriptor.fulltextIndexName) {
      query.query += this.buildFulltextAccessCheckedMatch({
        filterClause: whereClause,
        orderByClause: this.buildSearchOrderByClause(params.orderByFields, params.sortExpressions),
      });
    } else {
      query.query += `
      ${this.buildDefaultMatch()}
      ${this.buildAccessCheck()}
      ${whereClause ? `WHERE ${whereClause}` : ""}

      ${orderByClause}
    `;
    }

    query.query += `
      {CURSOR}
    `;
    this.appendReturnStatement(query);

    return this.neo4j.readMany(query);
  }

  /**
   * Find entity by ID with security validation
   */
  async findById(params: { id: string }): Promise<T> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      ...this.getPolyLabelParams(),
    };

    query.query += `
      ${this.buildDefaultMatch({ searchField: "id" })}
      ${this.securityService.userHasAccess({ validator: () => this.buildUserHasAccess() })}
    `;
    this.appendReturnStatement(query);

    return this._validateForbidden({
      response: await this.neo4j.readOne(query),
      searchField: "id",
      searchValue: params.id,
    });
  }

  /**
   * The ids, of those given, whose record the current user may read: company scope, the permission
   * rule (none for a role without Read on this label, whichever route asks) and the entity's own
   * read rule (`buildUserHasAccess`). A missing id and an unreadable one look the same. For a caller
   * that holds ids from somewhere else than this entity's own reads.
   */
  async findReadableIds(params: { ids: string[] }): Promise<string[]> {
    if (params.ids.length === 0) return [];
    const { nodeName, labelName } = this.descriptor.model;
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });
    query.query += `
      ${this.buildDefaultMatch()}
      ${this.buildAccessCheck()}
      WITH ${nodeName}
      WHERE ${nodeName}.id IN $ids
      AND ${this.securityService.recordAccess({ label: labelName, alias: nodeName, action: "read", related: true })}
      RETURN DISTINCT ${nodeName}.id AS id
    `;
    return this.scalarIds({
      query: query.query,
      queryParams: { ...query.queryParams, ids: params.ids },
      tx: null,
    });
  }

  /**
   * Find entities by ID list
   */
  async findByIds(params: { ids: string[] }): Promise<T[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      ids: params.ids,
      ...this.getPolyLabelParams(),
    };

    query.query += `
      ${this.buildDefaultMatch()}
      ${this.buildAccessCheck()}
      WHERE ${this.descriptor.model.nodeName}.id IN $ids
    `;
    this.appendReturnStatement(query);

    return this.neo4j.readMany(query);
  }

  /**
   * Find entities by a related entity
   *
   * @param relationship - The relationship name (e.g., 'author', 'topic')
   * @param id - Single ID or array of IDs of the related entity
   *
   * @example
   * ```typescript
   * // Find all glossaries by a specific author
   * await repository.findByRelated({ relationship: 'author', id: 'author-123' });
   *
   * // Find all glossaries related to specific topics
   * await repository.findByRelated({ relationship: 'topic', id: ['topic-1', 'topic-2'] });
   * ```
   *
   * @param extraWhere - Optional caller-built WHERE condition on the entity node, AND-ed with `filters`
   *   in both the default and the full-text branch. `extraWhere.clause` is caller-written code that
   *   must never contain request input: every value goes in `extraWhere.params`, which are merged into
   *   the query parameters. Omitting it builds the identical query as before. A param whose name is
   *   already bound (companyId, currentUserId, term, relatedIds, a filter param) or reserved (cursor, take)
   *   replaces the bound value, as it always has, and a warning is logged.
   *
   * @param sortExpressions - Optional code-authored ORDER BY keys (`codeOrderBy(...)`) for sort fields
   *   that are not a plain property (a rank); used only with `orderByFields`. Omitting it builds the
   *   identical query as before.
   */
  async findByRelated(params: {
    relationship: keyof R & string;
    id: string | string[];
    term?: string;
    orderBy?: string;
    fetchAll?: boolean;
    cursor?: JsonApiCursorInterface;
    filters?: FilterCriterion[];
    orderByFields?: SortCriterion[];
    /** Code-authored ORDER BY keys for sort fields that are not a plain property; used with orderByFields. */
    sortExpressions?: Record<string, CodeOrderBy>;
    /** ISO datetime: only nodes with `updatedAt` after it (offline sync). */
    updatedSince?: string;
    /** Caller-written, parameterised condition AND-ed with `filters`; never request input in `clause`. */
    extraWhere?: ExtraWhereCondition;
  }): Promise<T[]> {
    const { nodeName } = this.descriptor.model;
    const rel = this.descriptor.relationships[params.relationship];

    if (!rel) {
      throw new HttpException(`Unknown relationship: ${params.relationship}`, HttpStatus.BAD_REQUEST);
    }

    // Read-only relationships are serialisation-only: no single-hop edge exists in the
    // graph (e.g. user→role hydrates through :Membership), so the generic single-hop
    // traversal below would silently return an empty list. Fail loudly instead — use the
    // entity's explicit domain method, or findByRelatedEdge for a raw edge spec.
    if (rel.readOnly) {
      throw new BadRequestException(`Relationship '${params.relationship}' is read-only`);
    }

    const relatedIds = Array.isArray(params.id) ? params.id : [params.id];

    const query = this.neo4j.initQuery({
      cursor: params.cursor,
      serialiser: this.descriptor.model,
      fetchAll: params.fetchAll,
    });

    query.queryParams = {
      ...query.queryParams,
      relatedIds,
      term: buildFulltextTerm(params.term),
      ...this.getPolyLabelParams(),
    };

    const filterResult = buildFilterClauses({
      nodeAlias: nodeName,
      filters: [
        ...(params.filters ?? []),
        ...(params.updatedSince ? [{ field: "updatedAt", op: "gt" as const, value: params.updatedSince }] : []),
      ],
      paramPrefix: "filter",
      fieldTypes: this.filterFieldTypes(),
    });
    query.queryParams = mergeQueryParams({ ...query.queryParams, ...filterResult.params }, params.extraWhere?.params, {
      source: "extraWhere",
      onCollision: "callerWins",
    });

    const whereClause = [filterResult.clause, params.extraWhere ? `(${params.extraWhere.clause})` : ""]
      .filter(Boolean)
      .join(" AND ");

    const orderByClause =
      params.orderByFields && params.orderByFields.length
        ? this.buildSortedOrderByClause(params.orderByFields, params.sortExpressions)
        : buildLegacyOrderByClause({
            nodeAlias: nodeName,
            orderBy: params.orderBy,
            fallback: this.descriptor.defaultOrderBy,
          });

    // The related record must pass its own read rule: listing by another user's record finds nothing,
    // and listing by a record of a module the user may not read (rule `false`) finds nothing.
    const relatedRule = this.securityService.recordAccess({
      label: rel.model.labelName,
      alias: "related",
      action: "read",
      ...(rel.model.labelName !== this.descriptor.model.labelName ? { related: true } : {}),
    });

    if (params.term && this.descriptor.fulltextIndexName) {
      // Fulltext search with relationship filter. Use EXISTS subquery — pattern
      // expressions inside WHERE cannot introduce new variables, so we cannot
      // inline `WHERE related.id IN $relatedIds` on the related node directly.
      const relatedFilter =
        rel.direction === "in"
          ? `EXISTS { MATCH (node)<-[:${rel.relationship}]-(related:${rel.model.labelName}) WHERE related.id IN $relatedIds AND ${relatedRule} }`
          : `EXISTS { MATCH (node)-[:${rel.relationship}]->(related:${rel.model.labelName}) WHERE related.id IN $relatedIds AND ${relatedRule} }`;

      query.query += this.buildFulltextAccessCheckedMatch({
        hitFilter: relatedFilter,
        filterClause: whereClause,
        orderByClause: this.buildSearchOrderByClause(params.orderByFields, params.sortExpressions),
      });
    } else {
      // Use default query with relationship match
      query.query += `
      ${this.buildDefaultMatch()}
      `;

      // Add relationship match based on direction
      if (rel.direction === "in") {
        query.query += `MATCH (${nodeName})<-[:${rel.relationship}]-(related:${rel.model.labelName})
        WHERE related.id IN $relatedIds AND ${relatedRule}\n`;
      } else {
        query.query += `MATCH (${nodeName})-[:${rel.relationship}]->(related:${rel.model.labelName})
        WHERE related.id IN $relatedIds AND ${relatedRule}\n`;
      }

      query.query += `
      ${this.buildAccessCheck()}
      ${whereClause ? `WHERE ${whereClause}` : ""}

      ${orderByClause}
    `;
    }

    query.query += `
      {CURSOR}
    `;
    this.appendReturnStatement(query);

    return this.neo4j.readMany(query);
  }

  /**
   * Find entities connected to a related node by an arbitrary Cypher edge,
   * without requiring the relationship to be declared in THIS descriptor.
   *
   * Necessary for the chatbot traverse/read-entity tools, which walk
   * relationships using catalog-level metadata. When a relationship is
   * declared only on the source side via `reverse: {}`, the target's own
   * descriptor does not list it — so `findByRelated` (which keys off
   * `this.descriptor.relationships`) fails. This method accepts the raw
   * edge spec instead.
   *
   * Direction is from THIS node's perspective:
   *   - "out": MATCH (this)-[:cypherLabel]->(related)
   *   - "in":  MATCH (this)<-[:cypherLabel]-(related)
   */
  async findByRelatedEdge(params: {
    cypherLabel: string;
    cypherDirection: "out" | "in";
    relatedLabel: string;
    relatedId: string | string[];
    cursor?: JsonApiCursorInterface;
    filters?: FilterCriterion[];
    orderByFields?: SortCriterion[];
    fetchAll?: boolean;
  }): Promise<T[]> {
    const { nodeName } = this.descriptor.model;
    const relatedIds = Array.isArray(params.relatedId) ? params.relatedId : [params.relatedId];

    const query = this.neo4j.initQuery({
      cursor: params.cursor,
      serialiser: this.descriptor.model,
      fetchAll: params.fetchAll,
    });

    query.queryParams = {
      ...query.queryParams,
      relatedIds,
      ...this.getPolyLabelParams(),
    };

    const filterResult = buildFilterClauses({
      nodeAlias: nodeName,
      filters: params.filters ?? [],
      paramPrefix: "filter",
      fieldTypes: this.filterFieldTypes(),
    });
    query.queryParams = { ...query.queryParams, ...filterResult.params };

    const orderByClause =
      params.orderByFields && params.orderByFields.length
        ? buildOrderByClause({ nodeAlias: nodeName, sort: params.orderByFields })
        : buildLegacyOrderByClause({ nodeAlias: nodeName, fallback: this.descriptor.defaultOrderBy });

    query.query += `
      ${this.buildDefaultMatch()}
    `;

    const relatedRule = this.securityService.recordAccess({
      label: params.relatedLabel,
      alias: "related",
      action: "read",
      ...(params.relatedLabel !== this.descriptor.model.labelName ? { related: true } : {}),
    });

    if (params.cypherDirection === "in") {
      query.query += `MATCH (${nodeName})<-[:${params.cypherLabel}]-(related:${params.relatedLabel})
        WHERE related.id IN $relatedIds AND ${relatedRule}\n`;
    } else {
      query.query += `MATCH (${nodeName})-[:${params.cypherLabel}]->(related:${params.relatedLabel})
        WHERE related.id IN $relatedIds AND ${relatedRule}\n`;
    }

    query.query += `
      ${this.buildAccessCheck()}
      ${filterResult.clause ? `WHERE ${filterResult.clause}` : ""}

      ${orderByClause}
    `;

    query.query += `
      {CURSOR}
    `;
    this.appendReturnStatement(query);

    return this.neo4j.readMany(query);
  }

  /**
   * Count, sum, average, min or max over the records the reader can read, computed in the database.
   *
   * Starts from `buildDefaultMatch()` and `userHasAccess`, so the company and the record rules apply
   * as in `find`. Filters and `extraWhere` narrow the rows as in `find`. A link filter matches the
   * related node by id and applies its label's read rule (as `findByRelatedEdge`). A link split puts
   * each record under every readable related record, records with no link under "None" and records
   * linked only to records the reader cannot read under "Not shown".
   *
   * Field names must be fields of the descriptor and labels plain identifiers; anything else throws
   * before a query runs. Values travel as parameters only.
   */
  async aggregate(params: AggregateParams): Promise<AggregateRow[]> {
    const { nodeName } = this.descriptor.model;
    const fieldTypes = this.filterFieldTypes();
    const isOwnField = (name: string): boolean =>
      AGGREGATE_IDENTIFIER.test(name) &&
      (AGGREGATE_BASE_FIELDS.has(name) || Object.prototype.hasOwnProperty.call(fieldTypes, name));
    const assertField = (name: string, role: string): void => {
      if (!isOwnField(name))
        throw new BadRequestException(`Unknown ${role} field "${name}" on ${this.descriptor.model.type}`);
    };

    const fn = AGGREGATE_FUNCTIONS[params.operation];
    if (!fn) throw new BadRequestException(`Unknown aggregate operation "${String(params.operation)}"`);
    if (params.operation !== "count" && !params.field) {
      throw new BadRequestException(`The ${params.operation} aggregate needs a field`);
    }
    if (params.field) assertField(params.field, "aggregate");
    if (params.currencyField) assertField(params.currencyField, "currency");
    for (const filter of params.filters ?? []) assertField(filter.field, "filter");

    const groupByField = params.groupBy && "field" in params.groupBy ? params.groupBy.field : undefined;
    const splitByLink = !!params.groupBy && "link" in params.groupBy && params.groupBy.link === true;
    if (groupByField) assertField(groupByField, "group by");

    const link = params.link;
    if (link) {
      if (!AGGREGATE_IDENTIFIER.test(link.cypherLabel) || !AGGREGATE_IDENTIFIER.test(link.relatedLabel)) {
        throw new BadRequestException(`Invalid link "${link.cypherLabel}" to "${link.relatedLabel}"`);
      }
      if (link.cypherDirection !== "in" && link.cypherDirection !== "out") {
        throw new BadRequestException(`Invalid link direction "${String(link.cypherDirection)}"`);
      }
    }
    if (splitByLink && !link) throw new BadRequestException("A split by linked record needs a link");
    if (splitByLink && link?.relatedId !== undefined) {
      throw new BadRequestException("A link is used either as a filter or as a split, not both");
    }
    if (link && !splitByLink && link.relatedId === undefined) {
      throw new BadRequestException("A link filter needs the related record id");
    }

    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    const filterResult = buildFilterClauses({
      nodeAlias: nodeName,
      filters: params.filters ?? [],
      paramPrefix: "filter",
      fieldTypes,
    });
    query.queryParams = mergeQueryParams(
      {
        ...query.queryParams,
        ...filterResult.params,
        ...(link && link.relatedId !== undefined ? { aggregateRelatedId: link.relatedId } : {}),
      },
      params.extraWhere?.params,
      { source: "extraWhere", onCollision: "frameworkWins" },
    );

    const whereClause = [filterResult.clause, params.extraWhere ? `(${params.extraWhere.clause})` : ""]
      .filter(Boolean)
      .join(" AND ");

    const relatedRule = link
      ? this.securityService.recordAccess({
          label: link.relatedLabel,
          alias: "related",
          action: "read",
          ...(link.relatedLabel !== this.descriptor.model.labelName ? { related: true } : {}),
        })
      : "";
    const edge = link
      ? link.cypherDirection === "in"
        ? `(${nodeName})<-[:${link.cypherLabel}]-(related:${link.relatedLabel})`
        : `(${nodeName})-[:${link.cypherLabel}]->(related:${link.relatedLabel})`
      : "";

    query.query += `
      ${this.buildDefaultMatch()}
    `;
    if (link && !splitByLink) {
      query.query += `MATCH ${edge}
        WHERE related.id = $aggregateRelatedId AND ${relatedRule}\n`;
    }
    query.query += `
      ${this.buildAccessCheck()}
      ${whereClause ? `WHERE ${whereClause}` : ""}
    `;

    const currencyExpr = params.currencyField ? `${nodeName}.${params.currencyField}` : "null";
    const value =
      params.operation === "count"
        ? params.field
          ? `count(${nodeName}.${params.field})`
          : `count(${nodeName})`
        : `${fn}(${nodeName}.${params.field})`;

    if (splitByLink) {
      query.query += `
      WITH ${nodeName}
      OPTIONAL MATCH ${edge}
      WITH ${nodeName}, related, CASE WHEN related IS NULL THEN false ELSE (${relatedRule}) END AS aggregateReadable
      WITH ${nodeName}, collect(DISTINCT CASE WHEN aggregateReadable THEN related END) AS aggregateShown, count(related) AS aggregateLinked
      UNWIND CASE WHEN size(aggregateShown) = 0 THEN [null] ELSE aggregateShown END AS aggregateRelated
      WITH ${nodeName}, aggregateRelated.id AS aggregateKey, coalesce(aggregateRelated.name, aggregateRelated.code, aggregateRelated.id) AS aggregateLabel, (aggregateRelated IS NULL AND aggregateLinked > 0) AS aggregateHidden, ${currencyExpr} AS aggregateCurrency
      RETURN aggregateKey AS key, aggregateLabel AS label, aggregateHidden AS hidden, aggregateCurrency AS currency, ${value} AS value, count(*) AS count
    `;
    } else if (groupByField || params.currencyField) {
      const keyExpr = groupByField ? `toString(${nodeName}.${groupByField})` : "null";
      query.query += `
      WITH ${nodeName}, ${keyExpr} AS aggregateKey, ${currencyExpr} AS aggregateCurrency
      RETURN aggregateKey AS key, aggregateKey AS label, false AS hidden, aggregateCurrency AS currency, ${value} AS value, count(*) AS count
    `;
    } else {
      // No grouping key: one row even when no record matches (count 0).
      query.query += `
      RETURN ${value} AS value, count(*) AS count
    `;
    }

    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => ({
        key: row.key == null ? null : String(row.key),
        label: row.label == null ? null : String(row.label),
        hidden: row.hidden === true,
        currency: row.currency == null ? null : String(row.currency),
        value: aggregateValue(row.value),
        count: Number(row.count ?? 0),
      }),
    });
  }

  /**
   * True for the company BELONGS_TO edge of a company-scoped entity, which the framework writes
   * itself and the generic writers never take from params.
   */
  private isManagedCompanyRelationship(rel: RelationshipDef): boolean {
    return this.descriptor.isCompanyScoped && rel.relationship === "BELONGS_TO" && rel.model.labelName === "Company";
  }

  /**
   * The relationships the generic writer for `mode` writes from params: never readOnly, never
   * the managed company edge, and on PUT never immutable. assertRelatedInCompany() checks
   * exactly this set.
   */
  private writtenRelationships(mode: "create" | "put" | "patch"): [string, RelationshipDef][] {
    return Object.entries(this.descriptor.relationships).filter(
      ([, rel]) => !rel.readOnly && !this.isManagedCompanyRelationship(rel) && !(mode === "put" && rel.immutable),
    );
  }

  /**
   * Refuses (400 "One or more related nodes do not exist.") a write whose related ids do not
   * exist or point outside the caller's CLS company. Called by create / put / patch /
   * addToRelationship BEFORE the write; a foreign id looks exactly like a missing one.
   *
   * Per target (see `relatedNodeRule` / `Neo4jService.validateRelatedNodes`):
   * - company-scoped label: BELONGS_TO the CLS company (any edge, for multi-company users);
   * - tenancy "self": the CLS company itself; tenancy { via }: its parent belongs to it;
   * - linkScope "own-or-platform": also a platform row (no company edge);
   * - tenancy "global" / "internal", unknown labels, `crossCompany` relationships and
   *   server-filled `contextKey` values: existence only;
   * - the CLS user's own id: existence only (owner / created-by = me, also for a platform
   *   administrator working inside a customer company).
   * With no CLS company (system jobs, workers) every target is existence-only.
   *
   * Override to tighten or relax the check for one repository.
   */
  protected async assertRelatedInCompany(input: {
    params: Record<string, any>;
    mode: "create" | "put" | "patch" | "add";
    /** mode "add": the single relationship being added to. */
    relationship?: string;
  }): Promise<void> {
    const callerId: string | undefined = this.clsService.get("userId") ?? undefined;

    const relationships: [string, RelationshipDef][] =
      input.mode === "add"
        ? [[input.relationship!, this.descriptor.relationships[input.relationship!]]]
        : this.writtenRelationships(input.mode);

    const nodes: { id: string; label: string; rule: RelatedNodeRule }[] = [];
    for (const [name, rel] of relationships) {
      const value = input.params[name];
      if (!value) continue;
      const rule = relatedNodeRule(rel);
      for (const id of Array.isArray(value) ? value : [value]) {
        nodes.push({
          id,
          label: rel.model.labelName,
          rule: callerId && id === callerId ? { kind: "exists" } : rule,
        });
      }
    }

    if (nodes.length === 0) return;
    await this.neo4j.validateRelatedNodes({ nodes, companyId: this.clsService.get("companyId") ?? null });
  }

  /**
   * The related ids a generic writer links, per relationship it writes from params (the same
   * relationships `assertRelatedInCompany` walks): one `{ label, ids }` per relationship with
   * values. Every id is kept. Input to `assertLinkable` / `withRecordAccess`.
   */
  protected relatedIdsFor(
    params: Record<string, any>,
    mode: "create" | "put" | "patch" | "add",
    relationship?: string,
  ): { label: string; ids: string[] }[] {
    const relationships: [string, RelationshipDef][] =
      mode === "add"
        ? [[relationship!, this.descriptor.relationships[relationship!]]]
        : this.writtenRelationships(mode);

    const out: { label: string; ids: string[] }[] = [];
    for (const [name, rel] of relationships) {
      const value = params[name];
      if (!value) continue;
      const ids = (Array.isArray(value) ? value : [value]).filter((id) => !!id);
      if (ids.length > 0) out.push({ label: rel.model.labelName, ids });
    }
    return out;
  }

  /**
   * The ids, of those given, that this label's `action` rule lets the current user reach.
   * Seeded with `initQuery()` and started from `buildDefaultMatch({ action })`; read through
   * `tx` inside a write transaction, `readScalars` outside one.
   */
  private async reachableIds(params: {
    ids: string[];
    action: RbacRecordAction;
    tx: Neo4jWriteTransaction | null;
  }): Promise<Set<string>> {
    const { nodeName } = this.descriptor.model;
    const seed = this.neo4j.initQuery({ serialiser: this.descriptor.model });
    const query = `${seed.query} ${this.buildDefaultMatch({ action: params.action })} WHERE ${nodeName}.id IN $ids RETURN ${nodeName}.id AS id`;
    const queryParams = { ...seed.queryParams, ids: params.ids };
    return new Set(await this.scalarIds({ query, queryParams, tx: params.tx }));
  }

  /** Runs a query returning an `id` column, through `tx` when given, `readScalars` otherwise. */
  private async scalarIds(params: {
    query: string;
    queryParams: Record<string, unknown>;
    tx: Neo4jWriteTransaction | null;
  }): Promise<string[]> {
    if (params.tx) {
      const rows = await params.tx.run(params.query, params.queryParams);
      return rows.map((row) => String(row.id));
    }
    return this.neo4j.readScalars({
      query: params.query,
      queryParams: params.queryParams,
      map: (row) => String(row.id),
    });
  }

  /**
   * The before-check: every id must pass the `action` rule. An id that does not is 403 when the
   * record exists in the caller's company (the existence probe, as `_validateForbidden`) and 404
   * otherwise, a record of another company included.
   */
  private async checkRecordAccess(params: {
    ids: string[];
    action: "update" | "delete";
    tx: Neo4jWriteTransaction | null;
  }): Promise<void> {
    const { nodeName } = this.descriptor.model;
    const reachable = await this.reachableIds(params);
    const missing = params.ids.filter((id) => !reachable.has(id));
    if (missing.length === 0) return;

    for (const id of missing) {
      const probe = this.buildCompanyExistenceProbe({ searchField: "id" });
      const found = await this.scalarIds({
        query: `${probe.query} RETURN ${nodeName}.id AS id`,
        queryParams: { companyId: probe.companyId, currentUserId: null, searchValue: id, ...this.getPolyLabelParams() },
        tx: params.tx,
      });
      if (found.length > 0) throw new HttpException(`Forbidden`, HttpStatus.FORBIDDEN);
    }
    throw new NotFoundException(`${this.descriptor.model.type} not found`);
  }

  /**
   * Refuses (403 / 404, as `findById`) a write on records outside the `action` path of the
   * current user, before any side effect (spec §5.6). Returns at once when the rule for this
   * label and action is not a path for this user.
   */
  async assertRecordAccess(params: { ids: string[]; action: "update" | "delete" }): Promise<void> {
    const { labelName } = this.descriptor.model;
    if (!this.securityService.recordAccessApplies({ label: labelName, action: params.action })) return;
    await this.checkRecordAccess({ ids: params.ids, action: params.action, tx: null });
  }

  /**
   * Refuses (403) linking a record the current user cannot read: one read per label whose read
   * rule is a path for this user, or, for a label other than this repository's own, `false` (the
   * read then finds nothing), through the owning descriptor of that label (its company match
   * included). A label with no registered descriptor has no module and is skipped. On writes it
   * runs after `assertRelatedInCompany`, so a missing or other-company id stays 400.
   */
  async assertLinkable(relatedIds: { label: string; ids: string[] }[]): Promise<void> {
    await this.checkLinkable(relatedIds, null);
  }

  private async checkLinkable(
    relatedIds: { label: string; ids: string[] }[],
    tx: Neo4jWriteTransaction | null,
  ): Promise<void> {
    const byLabel = new Map<string, Set<string>>();
    for (const entry of relatedIds) {
      if (entry.ids.length === 0) continue;
      const ids = byLabel.get(entry.label) ?? new Set<string>();
      for (const id of entry.ids) ids.add(id);
      byLabel.set(entry.label, ids);
    }

    for (const [label, idSet] of byLabel) {
      // A label other than this repository's own was never seen by the request gate: its read
      // rule `false` reads nothing below, so linking to one of its records is 403.
      const related = label !== this.descriptor.model.labelName;
      if (!this.securityService.recordAccessApplies({ label, action: "read", ...(related ? { related } : {}) }))
        continue;
      const descriptor = this.ownerDescriptorOf(label);
      if (!descriptor) continue;

      const ids = Array.from(idSet);
      const found = new Set(await this.idsReadableThrough({ descriptor, ids, related, tx }));
      if (ids.some((id) => !found.has(id))) throw new HttpException(`Forbidden`, HttpStatus.FORBIDDEN);
    }
  }

  /**
   * The ids, of those given, of the records of another label that the current user may read: the
   * check behind `assertLinkable`, for a caller that needs the answer rather than a 403. Company
   * scope and the permission rule of that label; its repository's `buildUserHasAccess` is not known here.
   */
  protected async readableRelatedIds(params: { label: string; ids: string[] }): Promise<string[]> {
    if (params.ids.length === 0) return [];
    const descriptor = this.ownerDescriptorOf(params.label);
    if (!descriptor) throw new Error(`readableRelatedIds: no descriptor is registered for ${params.label}`);
    return this.idsReadableThrough({ descriptor, ids: params.ids, related: true, tx: null });
  }

  /** The descriptor that owns a label, or its first projection when no owner is registered. */
  private ownerDescriptorOf(label: string): EntityDescriptor<any, any> | undefined {
    const candidates = entityDescriptorRegistry.getByLabel(label);
    return candidates.find((candidate) => !candidate.isProjection) ?? candidates[0];
  }

  private async idsReadableThrough(params: {
    descriptor: EntityDescriptor<any, any>;
    ids: string[];
    related: boolean;
    tx: Neo4jWriteTransaction | null;
  }): Promise<string[]> {
    const { descriptor, ids, related, tx } = params;
    const seed = this.neo4j.initQuery({ serialiser: descriptor.model });
    const query = `${seed.query} ${buildDescriptorMatch({
      descriptor,
      alias: "n",
      action: "read",
      related,
      aliases: this.boundRequestAliases(),
      securityService: this.securityService,
    })} WHERE n.id IN $ids RETURN n.id AS id`;
    return this.scalarIds({ query, queryParams: { ...seed.queryParams, ids }, tx });
  }

  /**
   * Runs a write on existing records under the record path rule (spec §5.6):
   * 1. the rule for this label and `action` is not a path for this user: `assertLinkable` (a
   *    no-op when no related label has a read path), then `write(null)` exactly as today;
   * 2. otherwise one write transaction, retried on retryable driver errors: before-check, link
   *    check, `write(tx)`, and with `afterCheck` the ids read again with the same rule (403 when
   *    any left the path). Any refusal rolls the transaction back; nothing is committed.
   * `write` must hold only database work, so a retry is safe.
   * After the write commits, the cached lists that depend on what it changed are cleared (spec
   * §5.10): `relationshipTypes` names the Neo4j relationship types the write changed; when it is
   * omitted, a delete counts every relationship of the label and an update none.
   */
  async withRecordAccess<X>(
    params: {
      ids: string[];
      action: "update" | "delete";
      relatedIds?: { label: string; ids: string[] }[];
      afterCheck?: boolean;
      relationshipTypes?: string[];
    },
    write: (tx: Neo4jWriteTransaction | null) => Promise<X>,
  ): Promise<X> {
    this.assertWritable();
    const result = await this.runRecordAccessWrite(params, write);
    await this.afterRecordWrite(
      params.relationshipTypes ??
        (params.action === "delete" ? Object.values(this.descriptor.relationships).map((rel) => rel.relationship) : []),
    );
    return result;
  }

  private async runRecordAccessWrite<X>(
    params: {
      ids: string[];
      action: "update" | "delete";
      relatedIds?: { label: string; ids: string[] }[];
      afterCheck?: boolean;
    },
    write: (tx: Neo4jWriteTransaction | null) => Promise<X>,
  ): Promise<X> {
    const { labelName } = this.descriptor.model;
    const relatedIds = params.relatedIds ?? [];

    if (!this.securityService.recordAccessApplies({ label: labelName, action: params.action })) {
      await this.checkLinkable(relatedIds, null);
      return write(null);
    }

    return this.neo4j.runInWriteTransaction(
      async (tx) => {
        await this.checkRecordAccess({ ids: params.ids, action: params.action, tx });
        await this.checkLinkable(relatedIds, tx);
        const result = await write(tx);
        if (params.afterCheck) {
          const reachable = await this.reachableIds({ ids: params.ids, action: params.action, tx });
          if (params.ids.some((id) => !reachable.has(id))) throw new HttpException(`Forbidden`, HttpStatus.FORBIDDEN);
        }
        return result;
      },
      { retry: true },
    );
  }

  /** Runs a library write through `tx` when `withRecordAccess` opened one, `writeOne` otherwise. */
  protected async runWrite(query: QueryType<any>, tx: Neo4jWriteTransaction | null): Promise<void> {
    if (tx) await tx.run(query.query, query.queryParams);
    else await this.neo4j.writeOne(query);
  }

  /**
   * Runs `statements` and then `query` so they commit together: through `tx` when
   * `withRecordAccess` opened one, otherwise in one new write transaction. With no statements it
   * is exactly {@link runWrite} (one `writeOne` when there is no `tx`).
   *
   * @param query - The repository's own write, run last
   * @param statements - Parameterised statements to run first, in order
   * @param tx - The open transaction, or `null`
   */
  protected async runWriteWithStatements(
    query: QueryType<any>,
    statements: TransactionStatement[],
    tx: Neo4jWriteTransaction | null,
  ): Promise<void> {
    if (statements.length === 0) return this.runWrite(query, tx);
    const runAll = async (transaction: Neo4jWriteTransaction): Promise<void> => {
      for (const statement of statements) await transaction.run(statement.query, statement.params);
      await transaction.run(query.query, query.queryParams);
    };
    if (tx) await runAll(tx);
    else await this.neo4j.runInWriteTransaction(runAll);
  }

  /** Tells the cache invalidator which relationship types a committed write changed (spec §5.10). */
  private async afterRecordWrite(relationshipTypes: string[]): Promise<void> {
    await this.rbacCacheInvalidator?.afterWrite({
      label: this.descriptor.model.labelName,
      relationshipTypes: Array.from(new Set(relationshipTypes)),
    });
  }

  /**
   * Create a new entity with relationships
   * Uses descriptor.fieldNames and descriptor.fieldDefaults for properties
   * Uses descriptor.relationships for creating relationships
   */
  async create(params: { id: string; [key: string]: any }): Promise<void> {
    this.assertWritable();
    const { nodeName, labelName } = this.descriptor.model;
    const { fieldNames, fieldDefaults, fields, relationships } = this.descriptor;
    this.assertCompanyBindable();
    const query = this.neo4j.initQuery();

    // Every related id must exist and belong to the caller's company (see assertRelatedInCompany)
    await this.assertRelatedInCompany({ params, mode: "create" });
    // ...and pass its own read rule when that is a path for this user (spec §5.6).
    await this.assertLinkable(this.relatedIdsFor(params, "create"));

    // Apply defaults for fields not provided in params
    const mergedParams = { ...fieldDefaults, ...params };

    // Only include fields that have actual values (not undefined)
    const fieldsWithValues = fieldNames.filter((field) => mergedParams[field] !== undefined);

    // Build query parameters (only for fields with values)
    query.queryParams = {
      ...query.queryParams,
      id: mergedParams.id,
    };

    for (const field of fieldsWithValues) {
      query.queryParams[field] = mergedParams[field];
    }

    // Build field assignments for CREATE with proper Cypher type casting
    // Only include fields that have values
    const fieldAssignments = fieldsWithValues
      .map((fieldName) => {
        const fieldDef = fields[fieldName as keyof typeof fields];
        const fieldType = fieldDef?.type;
        if (fieldType === "time") {
          return `${fieldName}: localtime($${fieldName})`;
        } else if (fieldType === "datetime") {
          return `${fieldName}: datetime($${fieldName})`;
        } else if (fieldType === "date") {
          return `${fieldName}: date(left($${fieldName}, 10))`;
        } else if (fieldType === "datetime[]") {
          return `${fieldName}: [x IN $${fieldName} | datetime(x)]`;
        } else if (fieldType === "date[]") {
          return `${fieldName}: [x IN $${fieldName} | date(left(x, 10))]`;
        } else if (fieldDef?.kind?.type === "money" || fieldDef?.kind?.type === "integer") {
          // Money fields are integer cents on the wire (Phase 2C), integer fields
          // whole numbers. JS Number has no int/float distinction so the Bolt
          // driver serialises them as Float by default; toInteger() forces native
          // Neo4j Integer storage.
          return `${fieldName}: toInteger($${fieldName})`;
        }
        return `${fieldName}: $${fieldName}`;
      })
      .join(",\n        ");

    // Create node with fields from descriptor
    query.query += `
      CREATE (${nodeName}:${labelName} {
        id: $id,
        ${fieldAssignments ? fieldAssignments + "," : ""}
        createdAt: datetime(),
        updatedAt: datetime()
      })
    `;

    // Create company relationship only for company-scoped entities AND only when
    // initQuery() actually bound the `company` variable. Without the second
    // guard an unbound `company` inside CREATE silently creates a fresh
    // label-less node instead of failing — the defect that left 12,237 orphan
    // nodes in production data.
    if (this.descriptor.isCompanyScoped && query.queryParams.companyId) {
      query.query += `CREATE (${nodeName})-[:BELONGS_TO]->(company)\n`;
    }

    // Create relationships
    for (const [name, rel] of Object.entries(relationships)) {
      // Skip company relationship if isCompanyScoped - it's already handled above
      if (this.descriptor.isCompanyScoped && rel.relationship === "BELONGS_TO" && rel.model.labelName === "Company") {
        continue;
      }

      // Skip read-only relationships - serialisation-only, never written by the generic create path
      if (rel.readOnly) continue;

      const paramValue = mergedParams[name];
      // Add param to query params
      query.queryParams[name] = paramValue ? (Array.isArray(paramValue) ? paramValue : [paramValue]) : [];

      // Build relationship properties resolver if relationship has fields
      let relationshipProperties: ((id: string) => Record<string, any>) | undefined;
      if (rel.fields && rel.fields.length > 0 && paramValue) {
        const edgePropsMap = mergedParams[`${name}EdgeProps`];

        if (edgePropsMap) {
          // MANY relationship: use per-item edge properties map
          relationshipProperties = (id: string) => edgePropsMap[id] || {};
        } else {
          // SINGLE relationship: all edges get same props (existing behavior)
          relationshipProperties = (_id: string) => {
            const props: Record<string, any> = {};
            for (const field of rel.fields!) {
              if (mergedParams[field.name] !== undefined) {
                props[field.name] = mergedParams[field.name];
              }
            }
            return props;
          };
        }
      }

      const relValues = paramValue ? (Array.isArray(paramValue) ? paramValue : [paramValue]) : [];

      query.query += updateRelationshipQuery({
        node: nodeName,
        relationshipName: rel.relationship,
        relationshipToNode: rel.direction === "out",
        label: rel.model.labelName,
        param: name,
        values: relValues,
        relationshipProperties,
        queryParams: query.queryParams,
      });
    }

    if (!this.securityService.recordAccessApplies({ label: labelName, action: "read" })) {
      await this.neo4j.writeOne(query);
    } else {
      // The creator must be able to read the new record back: otherwise 403, rolled back.
      await this.neo4j.runInWriteTransaction(
        async (tx) => {
          await tx.run(query.query, query.queryParams);
          const back = this.neo4j.initQuery({ serialiser: this.descriptor.model });
          back.queryParams = { ...back.queryParams, searchValue: params.id };
          const rows = await tx.run(
            `${back.query} ${this.buildDefaultMatch({ searchField: "id" })} RETURN ${nodeName}.id AS id`,
            back.queryParams,
          );
          if (rows.length === 0) throw new HttpException(`Forbidden`, HttpStatus.FORBIDDEN);
        },
        { retry: true },
      );
    }

    await this.afterRecordWrite(this.writtenRelationships("create").map(([, rel]) => rel.relationship));
  }

  /** Names of a relationship's edge fields marked `restrictedTo`. */
  protected restrictedEdgeKeys(rel: RelationshipDef): string[] {
    return (rel.fields ?? []).filter((field) => field.restrictedTo).map((field) => field.name);
  }

  /**
   * Update an existing entity (full update - all fields are set)
   * Uses descriptor.fieldNames for properties
   * Uses descriptor.relationships for updating relationships
   */
  async put(params: { id: string; [key: string]: any }): Promise<void> {
    this.assertWritable();
    const { nodeName, labelName } = this.descriptor.model;
    const { fieldNames, fields, relationships } = this.descriptor;
    this.assertCompanyBindable();
    const query = this.neo4j.initQuery();

    // Every related id must exist and belong to the caller's company (see assertRelatedInCompany)
    await this.assertRelatedInCompany({ params, mode: "put" });

    // Build query parameters
    query.queryParams = {
      ...query.queryParams,
      ...params,
    };

    // Build SET assignments for all fields with proper Cypher type casting.
    // Immutable fields are server-managed (worker / dedicated Cypher / clone) and
    // must never be overwritten by a full update — exclude them from the SET clause.
    // A restricted field (`restrictedTo`) the params do not carry keeps its stored value:
    // the write was stripped for a user who may not update it. So does any field whose key is absent.
    const setAssignments = fieldNames
      .filter((fieldName) => fieldName in params)
      .filter((fieldName) => !fields[fieldName as keyof typeof fields]?.immutable)
      .filter(
        (fieldName) => !(fields[fieldName as keyof typeof fields]?.restrictedTo && params[fieldName] === undefined),
      )
      .map((fieldName) => {
        const fieldDef = fields[fieldName as keyof typeof fields];
        const fieldType = fieldDef?.type;
        if (fieldType === "time") {
          return `${nodeName}.${fieldName} = localtime($${fieldName})`;
        } else if (fieldType === "datetime") {
          return `${nodeName}.${fieldName} = datetime($${fieldName})`;
        } else if (fieldType === "date") {
          return `${nodeName}.${fieldName} = date(left($${fieldName}, 10))`;
        } else if (fieldType === "datetime[]") {
          return `${nodeName}.${fieldName} = [x IN $${fieldName} | datetime(x)]`;
        } else if (fieldType === "date[]") {
          return `${nodeName}.${fieldName} = [x IN $${fieldName} | date(left(x, 10))]`;
        } else if (fieldDef?.kind?.type === "money" || fieldDef?.kind?.type === "integer") {
          return `${nodeName}.${fieldName} = toInteger($${fieldName})`;
        }
        return `${nodeName}.${fieldName} = $${fieldName}`;
      })
      .join(", ");

    // Update node with fields from descriptor
    // For generic entities, match without company relationship
    const matchClause = this.descriptor.isCompanyScoped
      ? `MATCH (${nodeName}:${labelName} {id: $id})-[:BELONGS_TO]->(company)`
      : `MATCH (${nodeName}:${labelName} {id: $id})`;

    query.query += `
      ${matchClause}
      SET ${nodeName}.updatedAt = datetime()${setAssignments ? `, ${setAssignments}` : ""}
    `;

    // Update relationships
    for (const [name, rel] of Object.entries(relationships)) {
      // Skip company relationship if isCompanyScoped - it's managed automatically
      if (this.descriptor.isCompanyScoped && rel.relationship === "BELONGS_TO" && rel.model.labelName === "Company") {
        continue;
      }

      // Skip immutable relationships - they are preserved as-is during PUT
      if (rel.immutable) continue;

      // Skip read-only relationships - serialisation-only, never written by the generic PUT path
      if (rel.readOnly) continue;

      const paramValue = params[name];
      // Add param to query params
      query.queryParams[name] = paramValue ? (Array.isArray(paramValue) ? paramValue : [paramValue]) : [];

      // Build relationship properties resolver if relationship has fields
      let relationshipProperties: ((id: string) => Record<string, any>) | undefined;
      if (rel.fields && rel.fields.length > 0 && paramValue) {
        const edgePropsMap = params[`${name}EdgeProps`];

        if (edgePropsMap) {
          // MANY relationship: use per-item edge properties map
          relationshipProperties = (id: string) => edgePropsMap[id] || {};
        } else {
          // SINGLE relationship: all edges get same props (existing behavior)
          relationshipProperties = (_id: string) => {
            const props: Record<string, any> = {};
            for (const field of rel.fields!) {
              if (params[field.name] !== undefined) {
                props[field.name] = params[field.name];
              }
            }
            return props;
          };
        }
      }

      query.query += updateRelationshipQuery({
        node: nodeName,
        relationshipName: rel.relationship,
        relationshipToNode: rel.direction === "out",
        label: rel.model.labelName,
        param: name,
        values: paramValue ? (Array.isArray(paramValue) ? paramValue : [paramValue]) : [],
        relationshipProperties,
        queryParams: query.queryParams,
        restrictedKeys: this.restrictedEdgeKeys(rel),
      });
    }

    await this.withRecordAccess(
      {
        ids: [params.id],
        action: "update",
        relatedIds: this.relatedIdsFor(params, "put"),
        afterCheck: true,
        relationshipTypes: this.writtenRelationships("put").map(([, rel]) => rel.relationship),
      },
      (tx) => this.runWrite(query, tx),
    );
  }

  /**
   * Partial update - only updates fields and relationships that are explicitly passed
   * Unlike put(), this method only modifies properties present in params
   */
  async patch(params: { id: string; [key: string]: any }): Promise<void> {
    this.assertWritable();
    const { nodeName, labelName } = this.descriptor.model;
    const { fieldNames, fields, relationships } = this.descriptor;
    this.assertCompanyBindable();
    const query = this.neo4j.initQuery();

    // Determine which fields to update (only those in params AND in fieldNames)
    const fieldsToUpdate = fieldNames.filter((field) => params[field] !== undefined);

    // Determine which relationships to update (only those in params).
    // Read-only relationships are serialisation-only and never written by PATCH.
    // The company BELONGS_TO edge of a company-scoped entity is managed by the
    // framework and never rewritten (same rule as create/put).
    const relationshipsToUpdate = this.writtenRelationships("patch").filter(([name]) => params[name] !== undefined);

    // Every related id must exist and belong to the caller's company (see assertRelatedInCompany)
    await this.assertRelatedInCompany({ params, mode: "patch" });

    // Build query parameters (only include fields that are being updated)
    query.queryParams = {
      ...query.queryParams,
      id: params.id,
    };

    for (const field of fieldsToUpdate) {
      query.queryParams[field] = params[field];
    }

    for (const [name] of relationshipsToUpdate) {
      const paramValue = params[name];
      query.queryParams[name] = paramValue ? (Array.isArray(paramValue) ? paramValue : [paramValue]) : [];
    }

    // Build SET assignments only for fields present in params with proper Cypher type casting
    const setAssignments = fieldsToUpdate
      .map((fieldName) => {
        const fieldDef = fields[fieldName as keyof typeof fields];
        const fieldType = fieldDef?.type;
        if (fieldType === "time") {
          return `${nodeName}.${fieldName} = localtime($${fieldName})`;
        } else if (fieldType === "datetime") {
          return `${nodeName}.${fieldName} = datetime($${fieldName})`;
        } else if (fieldType === "date") {
          return `${nodeName}.${fieldName} = date(left($${fieldName}, 10))`;
        } else if (fieldType === "datetime[]") {
          return `${nodeName}.${fieldName} = [x IN $${fieldName} | datetime(x)]`;
        } else if (fieldType === "date[]") {
          return `${nodeName}.${fieldName} = [x IN $${fieldName} | date(left(x, 10))]`;
        } else if (fieldDef?.kind?.type === "money" || fieldDef?.kind?.type === "integer") {
          return `${nodeName}.${fieldName} = toInteger($${fieldName})`;
        }
        return `${nodeName}.${fieldName} = $${fieldName}`;
      })
      .join(", ");

    // Update node with only the provided fields
    // For generic entities, match without company relationship
    const matchClause = this.descriptor.isCompanyScoped
      ? `MATCH (${nodeName}:${labelName} {id: $id})-[:BELONGS_TO]->(company)`
      : `MATCH (${nodeName}:${labelName} {id: $id})`;

    query.query += `
      ${matchClause}
      SET ${nodeName}.updatedAt = datetime()${setAssignments ? `, ${setAssignments}` : ""}
    `;

    // Update only the relationships that were passed
    for (const [name, rel] of relationshipsToUpdate) {
      const paramValue = params[name];

      // Build relationship properties resolver if relationship has fields
      let relationshipProperties: ((id: string) => Record<string, any>) | undefined;
      if (rel.fields && rel.fields.length > 0 && paramValue) {
        const edgePropsMap = params[`${name}EdgeProps`];

        if (edgePropsMap) {
          // MANY relationship: use per-item edge properties map
          relationshipProperties = (id: string) => edgePropsMap[id] || {};
        } else {
          // SINGLE relationship: all edges get same props (existing behavior)
          relationshipProperties = (_id: string) => {
            const props: Record<string, any> = {};
            for (const field of rel.fields!) {
              if (params[field.name] !== undefined) {
                props[field.name] = params[field.name];
              }
            }
            return props;
          };
        }
      }

      query.query += updateRelationshipQuery({
        node: nodeName,
        relationshipName: rel.relationship,
        relationshipToNode: rel.direction === "out",
        label: rel.model.labelName,
        param: name,
        values: paramValue ? (Array.isArray(paramValue) ? paramValue : [paramValue]) : [],
        relationshipProperties,
        queryParams: query.queryParams,
        restrictedKeys: this.restrictedEdgeKeys(rel),
      });
    }

    // Handle edge-only updates (update edge properties without changing linked items)
    for (const [name, rel] of Object.entries(relationships)) {
      // Skip read-only relationships - serialisation-only, their edges are never written
      if (rel.readOnly) continue;

      const edgePropsUpdate = params[`${name}EdgePropsUpdate`];
      if (edgePropsUpdate && rel.fields && rel.fields.length > 0) {
        query.queryParams[`${name}EdgePropsMap`] = edgePropsUpdate;
        // A restricted edge field the item does not carry keeps its stored value.
        const edgePropsFields = rel.fields.map((f) =>
          f.restrictedTo
            ? `rel.${f.name} = CASE WHEN '${f.name}' IN keys($${name}EdgePropsMap[relatedId]) THEN $${name}EdgePropsMap[relatedId].${f.name} ELSE rel.${f.name} END`
            : `rel.${f.name} = $${name}EdgePropsMap[relatedId].${f.name}`,
        );
        query.query += `
          WITH ${nodeName}
          UNWIND keys($${name}EdgePropsMap) AS relatedId
          MATCH (${nodeName})${rel.direction === "out" ? "-" : "<-"}[rel:${rel.relationship}]${rel.direction === "out" ? "->" : "-"}(related:${rel.model.labelName} {id: relatedId})
          SET ${edgePropsFields.join(", ")}, rel.updatedAt = datetime()
        `;
      }
    }

    await this.withRecordAccess(
      {
        ids: [params.id],
        action: "update",
        relatedIds: this.relatedIdsFor(params, "patch"),
        afterCheck: true,
        relationshipTypes: relationshipsToUpdate.map(([, rel]) => rel.relationship),
      },
      (tx) => this.runWrite(query, tx),
    );
  }

  /**
   * Delete an entity and all its relationships.
   *
   * @param params.id - The entity to delete
   * @param params.companionStatements - Optional parameterised statements (for example the cleanup
   *   of nodes owned by the entity) run before the delete in the same transaction, so both commit
   *   or neither does. Omitted or empty: the delete runs as a single write, as before.
   */
  async delete(params: { id: string; companionStatements?: TransactionStatement[] }): Promise<void> {
    this.assertWritable();
    const { nodeName, labelName } = this.descriptor.model;
    this.assertCompanyBindable();
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      id: params.id,
    };

    // For generic entities, match without company relationship
    const matchClause = this.descriptor.isCompanyScoped
      ? `MATCH (${nodeName}:${labelName} {id: $id})-[:BELONGS_TO]->(company)`
      : `MATCH (${nodeName}:${labelName} {id: $id})`;

    query.query += `
      ${matchClause}
      DETACH DELETE ${nodeName};
    `;

    await this.withRecordAccess({ ids: [params.id], action: "delete" }, (tx) =>
      this.runWriteWithStatements(query, params.companionStatements ?? [], tx),
    );
  }

  /**
   * Add items to a to-many relationship
   *
   * @param id - The parent entity ID
   * @param relationship - The relationship key (must match a key in descriptor.relationships)
   * @param items - Array of items to add with optional edge properties
   */
  async addToRelationship(params: {
    id: string;
    relationship: keyof R & string;
    items: { id: string; edgeProps?: Record<string, any> }[];
  }): Promise<void> {
    this.assertWritable();
    if (params.items.length === 0) return;

    const { labelName } = this.descriptor.model;
    const rel = this.descriptor.relationships[params.relationship];

    if (!rel) {
      throw new HttpException(`Unknown relationship: ${params.relationship}`, HttpStatus.BAD_REQUEST);
    }

    if (rel.cardinality !== "many") {
      throw new HttpException(
        `addToRelationship only works with 'many' cardinality relationships`,
        HttpStatus.BAD_REQUEST,
      );
    }

    // Read-only relationships are serialisation-only - reject before any Cypher is built
    if (rel.readOnly) {
      throw new BadRequestException(`Relationship '${params.relationship}' is read-only`);
    }

    this.assertCompanyBindable();

    // Every item must exist and belong to the caller's company (see assertRelatedInCompany).
    // Runs before the write, so the MATCH below needs no company filter on the target -
    // which also lets a global / platform target be linked.
    await this.assertRelatedInCompany({
      mode: "add",
      relationship: params.relationship,
      params: { [params.relationship]: params.items.map((item) => item.id) },
    });

    const query = this.neo4j.initQuery();

    // Build items array with edge properties
    const itemsWithProps = params.items.map((item) => ({
      id: item.id,
      edgeProps: item.edgeProps || {},
    }));

    query.queryParams = {
      ...query.queryParams,
      parentId: params.id,
      items: itemsWithProps,
    };

    // Match pattern based on direction
    const matchClause = this.descriptor.isCompanyScoped
      ? `MATCH (parent:${labelName} {id: $parentId})-[:BELONGS_TO]->(company)`
      : `MATCH (parent:${labelName} {id: $parentId})`;

    const relPattern = rel.direction === "out" ? `-[r:${rel.relationship}]->` : `<-[r:${rel.relationship}]-`;

    // Build SET clause for edge properties if the relationship has fields
    let setClause = "";
    if (rel.fields && rel.fields.length > 0) {
      // A restricted edge field the item does not carry keeps its stored value.
      const fieldSets = rel.fields.map((f) =>
        f.restrictedTo
          ? `r.${f.name} = CASE WHEN '${f.name}' IN keys(item.edgeProps) THEN item.edgeProps.${f.name} ELSE r.${f.name} END`
          : `r.${f.name} = item.edgeProps.${f.name}`,
      );
      setClause = `SET ${fieldSets.join(", ")}, r.createdAt = COALESCE(r.createdAt, datetime()), r.updatedAt = datetime()`;
    } else {
      setClause = `SET r.createdAt = COALESCE(r.createdAt, datetime()), r.updatedAt = datetime()`;
    }

    // Build query: UNWIND items, match related entity, MERGE relationship
    query.query += `
      ${matchClause}
      UNWIND $items AS item
      MATCH (related:${rel.model.labelName} {id: item.id})
      MERGE (parent)${relPattern}(related)
      ${setClause}
    `;

    await this.withRecordAccess(
      {
        ids: [params.id],
        action: "update",
        relatedIds: this.relatedIdsFor(
          { [params.relationship]: params.items.map((item) => item.id) },
          "add",
          params.relationship,
        ),
        afterCheck: true,
        relationshipTypes: [rel.relationship],
      },
      (tx) => this.runWrite(query, tx),
    );
  }

  /**
   * Remove items from a to-many relationship
   *
   * @param id - The parent entity ID
   * @param relationship - The relationship key (must match a key in descriptor.relationships)
   * @param itemIds - Array of item IDs to remove from the relationship
   */
  async removeFromRelationship(params: {
    id: string;
    relationship: keyof R & string;
    itemIds: string[];
  }): Promise<void> {
    this.assertWritable();
    if (params.itemIds.length === 0) return;

    const { labelName } = this.descriptor.model;
    const rel = this.descriptor.relationships[params.relationship];

    if (!rel) {
      throw new HttpException(`Unknown relationship: ${params.relationship}`, HttpStatus.BAD_REQUEST);
    }

    if (rel.cardinality !== "many") {
      throw new HttpException(
        `removeFromRelationship only works with 'many' cardinality relationships`,
        HttpStatus.BAD_REQUEST,
      );
    }

    // Read-only relationships are serialisation-only - reject before any Cypher is built
    if (rel.readOnly) {
      throw new BadRequestException(`Relationship '${params.relationship}' is read-only`);
    }

    this.assertCompanyBindable();
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      parentId: params.id,
      itemIds: params.itemIds,
    };

    // Match pattern based on direction
    const matchClause = this.descriptor.isCompanyScoped
      ? `MATCH (parent:${labelName} {id: $parentId})-[:BELONGS_TO]->(company)`
      : `MATCH (parent:${labelName} {id: $parentId})`;

    const relPattern = rel.direction === "out" ? `-[r:${rel.relationship}]->` : `<-[r:${rel.relationship}]-`;

    query.query += `
      ${matchClause}
      MATCH (parent)${relPattern}(related:${rel.model.labelName})
      WHERE related.id IN $itemIds
      DELETE r
    `;

    await this.withRecordAccess(
      { ids: [params.id], action: "update", afterCheck: true, relationshipTypes: [rel.relationship] },
      (tx) => this.runWrite(query, tx),
    );
  }
}

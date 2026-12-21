import { Type } from "@nestjs/common";
import { DataMeta, DataModelInterface } from "./datamodel.interface";
import type { DetailFieldDef } from "./detail.fields.source.interface";

/**
 * Neo4j/Cypher base data types for field definitions (scalar).
 * `time` is a time of day (no date, no zone): stored as a native Neo4j LocalTime,
 * exchanged on the wire as "HH:mm" (24-hour).
 */
export type CypherBaseType = "string" | "number" | "boolean" | "date" | "datetime" | "time" | "json";

/**
 * Neo4j/Cypher array data types for field definitions
 */
export type CypherArrayType = "string[]" | "number[]" | "boolean[]" | "date[]" | "datetime[]" | "json[]";

/**
 * All supported Neo4j/Cypher data types (scalar and array)
 */
export type CypherType = CypherBaseType | CypherArrayType;

/**
 * Tenant rule of an entity that is not company-scoped (`isCompanyScoped: false`).
 * Independent of `chat.scope*`, which describes the proceeding scope of a chat run.
 */
export type EntityTenancy = "global" | "self" | "internal" | { via: string };

/**
 * Which rows of an entity a client-supplied relationship id may point at, when the entity is the
 * TARGET of a generic relationship write (create / put / patch / addToRelationship).
 *
 * - omitted (default): the target must belong to the caller's company — through its `BELONGS_TO`
 *   edge (company-scoped), `id = $companyId` (tenancy "self"), or its `tenancy.via` parent.
 *   tenancy "global" / "internal" targets are checked for existence only.
 * - `"own-or-platform"`: the entity mixes platform rows (no company edge at all) with
 *   company-owned rows. A platform row or one of the caller's own rows may be linked, never
 *   another company's. Valid on company-scoped and on `tenancy: { via }` entities.
 */
export type EntityLinkScope = "own-or-platform";

/**
 * Transformer function for field serialisation
 * Receives the entity data and any injected services
 */
export type FieldTransformFn = (data: any, services: Record<string, any>) => Promise<any> | any;

/**
 * Semantic kind of a scalar field, used by the chatbot layer to render unit
 * markers in the graph catalogue and to format values for LLM narration.
 * The discriminator shape leaves room for non-money kinds (percent, duration,
 * etc.) without widening a plain string literal later.
 */
export type FieldKind = { type: "money"; minorUnits?: number } | { type: "integer" } | { type: "richtext" };

/**
 * Field definition for entity schema
 * Defines a single property with its type and constraints
 */
export interface FieldDef {
  /** Neo4j/Cypher data type */
  type: CypherType;
  /** Whether the field is required (default: false) */
  required?: boolean;
  /** Default value to use when creating an entity */
  default?: any;
  /** If true, field goes to JSON:API meta instead of attributes (default: false) */
  meta?: boolean;
  /** Async transformer function for serialisation - receives data and injected services */
  transform?: FieldTransformFn;
  /** If true, field is excluded from JSONAPI serialization entirely (default: false) */
  excludeFromJsonApi?: boolean;
  /**
   * If true, a `type: "string"` field is kept out of the entity's auto-derived
   * FULLTEXT index (default: false — every string field is indexed).
   *
   * Set this on machine-readable strings: serialised JSON config, UUID
   * references, status enums, auth tokens. Their contents would otherwise be
   * searchable text, so a term matching inside a config blob returns an entity
   * whose name has nothing to do with the query.
   *
   * Storage, validation and serialisation are unaffected — this only narrows
   * the index. Excluding every string field leaves `fulltextIndexName` empty,
   * which the search guards already treat as "no index".
   *
   * NOTE: changing this on an existing entity changes the index's fields. At
   * boot, `AbstractRepository.onModuleInit` drops the mismatched index and
   * creates it again with the new fields.
   */
  excludeFromSearch?: boolean;
  /** Opt-in: the field may be named in a list request's `sort`. Own stored scalar fields only; never a computed value. */
  sortable?: boolean;
  /**
   * If false, field is suppressed from JSON:API output (attributes and meta).
   * Defaults to true. Used for storage-only fields (e.g. cents storage backing
   * a float computed) that must remain readable from Neo4j and addressable in
   * Cypher writes, but should never appear on the wire.
   */
  serialise?: boolean;
  /** Human-readable description. Required for the field to be visible to the chatbot. */
  description?: string;
  /**
   * If true, the field is never written through the generic create/update (PUT)
   * path. On PUT the existing stored value is preserved instead of being nulled,
   * and any client-supplied value is ignored. Use for server-generated fields that
   * a client edit form does not carry (e.g. an AI-generated opening) so a partial
   * full-replacement does not wipe them. Mirrors relationship-level `immutable`.
   * (default: false)
   */
  immutable?: boolean;
  /**
   * Semantic kind for chatbot rendering. When set to `{ type: "money" }`,
   * the field is stored as an integer in the currency's minor unit (cents by
   * default). The catalogue annotates it and tool returns emit a companion
   * `<name>_formatted` string so the LLM can narrate the human value safely.
   *
   * Set `{ type: "integer" }` on a `type: "number"` field that holds whole
   * numbers (counts, minutes). JavaScript has one number type, so the Bolt
   * driver stores a plain number as a Neo4j Float; the generic create, put and
   * patch writers cast an integer field with `toInteger()` (as they do money),
   * so Neo4j stores a native Integer. The catalogue marks it as a whole number.
   * Validate it with `@IsInt()` in the DTOs.
   */
  kind?: FieldKind;
  /**
   * Module id that guards this field. When set, the field is sent, written and shown to
   * the assistant only for a user who holds Read (responses) or Update (writes) on that
   * module. With no user in CLS nothing is restricted. The app must register a
   * `FIELD_ACCESS_RESOLVER` (bootstrap() does): `JsonApiService` refuses to start when a
   * descriptor declares `restrictedTo` and none is registered. A restricted `type: "string"`
   * field is left out of the fulltext index.
   */
  restrictedTo?: string;
}

/**
 * An inline scope hop: a scope path that is NOT a descriptor relationship.
 * Used only for the chat scope chain. It is never added to the catalog
 * relationships, never read by repositories and never serialised.
 */
export interface ChatScopeHop {
  /**
   * Meta of the type one hop closer to the root. It must itself declare
   * chat.scope (so a path may run through another model, e.g. two hops).
   */
  model: DataMeta;
  direction: "in" | "out";
  /** Neo4j relationship type(s); "A|B" allowed. */
  relationship: string;
  /**
   * Keep only the target's scope paths whose first hop is this relationship
   * type (compared literally). Use it when a record should be in scope through
   * one of its target's paths, not all of them.
   */
  onlyThrough?: string;
}

/** One scope path: "self", a relationship key of this descriptor, or an inline hop. */
export type ChatScopeDeclaration = string | ChatScopeHop;

/**
 * Which parts of a `chat.writable` entity the operator's write tools may set.
 * Declared by the host app on the descriptor, surfaced to the model through
 * `describe_entity`, enforced by the write tools before any approval is asked.
 */
export interface ChatWritableConfig {
  /**
   * Field names the assistant may write on create and update. Every other field is refused.
   * Omitted only with linksOnly.
   */
  fields?: string[];
  /** Relationship keys the assistant may set on create and through link/unlink. Omitted: none. */
  relationships?: string[];
  /** Only the listed relationships may be linked/unlinked; create, update and delete are refused. */
  linksOnly?: boolean;
  /** Relationship keys that hold one record although stored as `many`. Each must be in `relationships`. */
  single?: string[];
}

/**
 * Function signature for computed field calculation
 * @param params.data - The raw Neo4j node data
 * @param params.record - The full Neo4j record (for accessing related data like totalScore)
 * @param params.entityFactory - EntityFactory instance for creating related entities
 * @param params.name - Optional name for the entity in the record
 */
export type ComputedFieldFn<T = any> = (params: { data: any; record: any; entityFactory: any; name?: string }) => T;

/**
 * Computed field definition for runtime-calculated values
 * These fields don't exist in Neo4j but are calculated from record data
 */
export interface ComputedFieldDef<T = any> {
  /** Function to compute the field value */
  compute: ComputedFieldFn<T>;
  /** If true, field goes to JSON:API meta instead of attributes (default: false) */
  meta?: boolean;
  /** If true, field is excluded from JSONAPI serialization entirely (default: false) */
  excludeFromJsonApi?: boolean;
  /** Human-readable description. Required for the field to be visible to the chatbot. */
  description?: string;
}

/**
 * Virtual field definition for output-only computed values.
 * Unlike computed fields, virtual fields can have arbitrary names that
 * don't exist in the entity type. They appear in JSON:API attributes by default.
 *
 * Example: avatarUrl returns the raw S3 key while avatar returns the signed URL.
 */
export interface VirtualFieldDef {
  /** Function to compute the field value */
  compute: ComputedFieldFn<any>;
  /** If true, field goes to JSON:API meta instead of attributes (default: false) */
  meta?: boolean;
  /** If true, field is excluded from JSONAPI serialization entirely (default: false) */
  excludeFromJsonApi?: boolean;
  /** Human-readable description. Required for the field to be visible to the chatbot. */
  description?: string;
}

/**
 * Field definition for relationship properties
 * These are stored on the Neo4j relationship (edge), not on nodes
 */
export interface RelationshipFieldDef {
  /** Field name */
  name: string;
  /** Neo4j/Cypher data type */
  type: CypherType;
  /** Whether the field is required (default: false) */
  required?: boolean;
  /** Default value */
  default?: any;
  /**
   * Module id that guards this edge field. When set, the edge value is sent and written
   * only for a user who holds Read (responses) or Update (writes) on that module.
   */
  restrictedTo?: string;
}

/**
 * Relationship definition for entity schema
 * Defines how this entity relates to another entity
 */
export interface RelationshipDef {
  /** Metadata of the related entity */
  model: DataMeta;
  /** Direction: 'in' = (related)-[:REL]->(this), 'out' = (this)-[:REL]->(related) */
  direction: "in" | "out";
  /** Neo4j relationship type (e.g., "PUBLISHED", "RELEVANT_FOR") */
  relationship: string;
  /** Cardinality: 'one' for single, 'many' for collection */
  cardinality: "one" | "many";
  /** Whether the relationship is required. If false, uses OPTIONAL MATCH in queries */
  required?: boolean;
  /** Context key for relationships whose value comes from CLS context (e.g., 'userId' for author) */
  contextKey?: string;
  /** DTO key override for the relationships object (e.g., 'topics' instead of relationship key 'topic') */
  dtoKey?: string;
  /** Fields stored on the relationship (edge properties). Only supported for cardinality: 'one' */
  fields?: RelationshipFieldDef[];
  /** For polymorphic relationships - multiple possible types for same Neo4j label */
  polymorphic?: PolymorphicConfig;
  /** If true, relationship is set only on creation and skipped during PUT (default: false) */
  immutable?: boolean;
  /** If true, the relationship is never written by generic descriptor-driven paths (create/put/patch skip it; relationship handlers reject it). Serialisation-only. */
  readOnly?: boolean;
  /**
   * If true, the generic writers (create / put / patch / addToRelationship) check only that each
   * target of THIS relationship exists, instead of requiring it to belong to the caller's company.
   * For edges that legitimately cross tenants (e.g. a member's article, in the member's
   * company, joining a project owned by the owner's company). Default: false.
   */
  crossCompany?: true;
  /**
   * If true, the related records live outside this database (e.g. an external
   * corpus): the local node is only a link target. Generic reads
   * (`buildReturnStatement()`, so find/findById/findByIds/findByRelated/
   * findByRelatedEdge) project the related node as its id and labels only —
   * `{ labels, properties: { id } }` — and never return its stored properties.
   * The owning service hydrates the fields from the external source.
   * Not allowed together with `include` (an external node has no local
   * relationships to expand). Default: false.
   */
  externalSource?: boolean;
  /** Human-readable description. Required for the relationship to be visible to the chatbot. */
  description?: string;
  /** Opts in reverse traversal from the target entity. Omit to keep one-way. */
  reverse?: {
    name: string;
    description: string;
    /**
     * How many source records one target record reaches through the reverse
     * traversal. Default: "many", whatever the forward relationship's
     * `cardinality` (each article has one law, a law has many articles; a
     * forward "many" can reverse to either). Set "one" only to state a true
     * one-to-one (e.g. an account that owns exactly one calendar).
     */
    cardinality?: "one" | "many";
  };
  /**
   * Dot-paths, relative to THIS relationship's TARGET descriptor, to also fetch
   * and nest in the response. Each segment must be a relationship key on the
   * descriptor at that level. Finite by construction → no cycle risk.
   *   include: ["author"]            // 3rd level: comment.author
   *   include: ["author", "user"]    // comment.author + comment.user
   *   include: ["author.project"]    // 4th level: comment.author.project
   * Not allowed together with edge `fields` on the same relationship, unless the
   * relationship declares `readAs: "list"`.
   */
  include?: string[];
  /**
   * How generic reads (`buildReturnStatement()`) return a `many` relationship. Default: `"rows"`.
   *
   * - `"rows"`: an OPTIONAL MATCH per relationship (and per nested include), so a root node comes
   *   back on one row per combination of related nodes; edge fields are aggregated with a WITH
   *   and the related nodes UNWOUND again.
   * - `"list"`: one pattern-comprehension column per relationship holding the list of related
   *   nodes (nested includes nested inside each item), plus a separate
   *   `<root>_<name>_edgePropsCollection` column for edge fields. The relationship adds no row.
   *   Allows `include` together with edge `fields`. Nested include segments are resolved on the
   *   target descriptor by JSON:API type first; a segment named `node`, `hasParent` or
   *   `discTarget` is refused (the item map uses those keys).
   *
   * `"list"` is only allowed on a `cardinality: "many"` relationship. Relationships of one
   * descriptor may mix both modes.
   */
  readAs?: "rows" | "list";
}

/**
 * Data available to polymorphic discriminator function
 */
export interface PolymorphicDiscriminatorData {
  /** Entity properties from Neo4j */
  properties: Record<string, any>;
  /** Neo4j labels on the node */
  labels: string[];
  /** Whether node has outgoing SPECIALISES relationship (for taxonomy case) */
  hasParent?: boolean;
}

/**
 * Configuration for polymorphic relationships where multiple entity types
 * share the same Neo4j label but have different JSON:API types
 */
export interface PolymorphicConfig {
  /** List of candidate models that could match this relationship */
  candidates: DataMeta[];
  /** Function that determines the correct model based on node data */
  discriminator: (data: PolymorphicDiscriminatorData) => DataMeta;
  /** Relationship type to check for discriminator (e.g., "SPECIALISES") */
  discriminatorRelationship?: string;
  /** Direction of discriminator relationship check: "out" = node has outgoing */
  discriminatorDirection?: "in" | "out";
  /** When true, also fetch the target of discriminatorRelationship for inclusion */
  includeDiscriminatorTarget?: boolean;
  /** Property name to assign the discriminator target to (e.g., "taxonomy" for LeafTaxonomy's parent) */
  discriminatorTargetProperty?: string;
}

/**
 * Input schema for defineEntity function
 * This is the clean, declarative API for defining entities
 *
 * @template T - The entity type (e.g., Glossary)
 * @template R - The relationships record type for autocomplete support
 */
export interface EntitySchemaInput<T, R extends Record<string, RelationshipDef> = Record<string, RelationshipDef>> {
  // === Meta properties (replaces entity.meta.ts) ===

  /** JSON:API type (e.g., "glossaries") */
  type: string;
  /** API endpoint path (e.g., "glossaries") */
  endpoint: string;
  /** Neo4j node name/alias used in Cypher queries (e.g., "glossary") */
  nodeName: string;
  /** Neo4j label name (e.g., "Glossary") */
  labelName: string;

  // === Schema configuration ===

  /** Whether this entity belongs to a company (default: true). Set to false for generic/global entities. */
  isCompanyScoped?: boolean;
  /**
   * Tenant rule for an unscoped entity (`isCompanyScoped: false`). Mandatory when the entity has a
   * `description`; forbidden on a company-scoped entity.
   * - `"global"`: reference data shared by every company.
   * - `"self"`: the entity is the company itself (rows filtered to `id = $companyId`).
   * - `"internal"`: never exposed to the catalog (assistant/MCP).
   * - `{ via }`: the relationship key whose target is a company-scoped type; rows are filtered
   *   through it to the caller's company.
   */
  tenancy?: EntityTenancy;
  /**
   * Which rows of this entity a relationship write from ANOTHER entity may link to. See
   * EntityLinkScope. Allowed on company-scoped and unscoped entities.
   */
  linkScope?: EntityLinkScope;
  /**
   * The descriptor is another view of a label owned by a different descriptor (a portal
   * projection, a count, an OAuth row, report rows built by a custom query). The owner alone
   * defines the label: a projection
   * - does not register the label's tenancy, so it never decides what a relationship write to
   *   that label is checked against. Two descriptors that register one label with different
   *   tenancy throw at import time;
   * - derives no schema: `constraints` and `indexes` are empty and `fulltextIndexName` is "";
   * - takes no writes: the generic writers of AbstractRepository throw (reads are untouched);
   * - is left out of the graph catalog, and its model never answers a label lookup.
   * Its `fields` are the columns its query returns; `restrictedTo` and `kind` on them apply as on
   * any descriptor (default: false).
   */
  isProjection?: boolean;
  /** Field definitions - keys must be valid entity properties */
  fields: { [K in keyof Partial<T>]?: FieldDef };
  /** Relationship definitions with named keys for autocomplete */
  relationships: R;
  /** Computed fields - calculated at runtime from Neo4j record data. Keys must be valid entity properties. */
  computed?: { [K in keyof Partial<T>]?: ComputedFieldDef };

  /** Virtual fields - output-only computed values with arbitrary names (e.g., avatarUrl).
   *  Unlike computed fields, virtual field keys don't need to exist in the entity type. */
  virtualFields?: Record<string, VirtualFieldDef>;

  // === Optional overrides ===

  /** Custom serializer class (only needed for special transformations like S3 URL signing) */
  serialiser?: new (...args: any[]) => any;

  /** Services to inject into auto-generated serialiser for field transformers */
  injectServices?: Type<any>[];

  /** Entity purpose for the chatbot. Required for the entity to be visible to the LLM. */
  description?: string;

  /** Optional LLM-facing presentation hints. */
  chat?: {
    /** One-line summary renderer used in chatbot search/traverse results. */
    summary?: (data: any) => string;
    /** Described string fields used for the `text` parameter in `search_entities`. */
    textSearchFields?: string[];
    /** Stage-1 (list) field names, emitted in declaration order. Others go to availableOnRead. */
    list?: string[];
    /**
     * Project/tenant-style scoping. Either "self" (this entity IS the scope
     * root), the key of a relationship on THIS descriptor pointing one hop
     * closer to the root, or an inline {@link ChatScopeHop} for a scope path
     * that is not a descriptor relationship. The catalog walks the chain at boot.
     *
     * An array declares several paths to the same scope root; a record is in
     * scope when any path reaches the root. `"self"` cannot be part of an array,
     * and a `writable` type takes exactly one path.
     */
    scope?: ChatScopeDeclaration | ChatScopeDeclaration[];
    /**
     * Reference data: visible in every scoped run, whatever the root.
     * Mutually exclusive with `scope`; not allowed on a `writable` type.
     */
    scopeShared?: boolean;
    /**
     * Scope decided by the type's own service rather than by a Cypher path:
     * for records whose scope edge does not exist in the app database. The
     * service must implement `ExternalEntitySource.filterInScope`; without it
     * every record of this type is out of scope in a scoped run.
     * `rootType` must be a catalogued type whose `chat.scope` is `"self"`.
     * Mutually exclusive with `scope` and `scopeShared` (boot throws).
     */
    scopeByService?: { rootType: string };
    /**
     * Opts this type into the operator's generic write tools.
     * `true` keeps the legacy meaning (every described field, every forward
     * non-polymorphic relationship except the scope one). A `ChatWritableConfig`
     * names exactly which fields and relationships the assistant may write;
     * everything else is refused before the user is asked to approve.
     */
    writable?: boolean | ChatWritableConfig;
    /** Compile a polymorphic chat-only "related" traversal (RELATES_TO, both directions). */
    related?: boolean;
    /** Fields present only on read_entity, filled by the service's DetailFieldsSource. Never filterable, sortable, searchable or listed. */
    detailFields?: Record<string, DetailFieldDef>;
    /**
     * Personal communication (emails, messages, chats): resolve_entity skips this
     * type unless the caller lists it in `types`. The reply names the skipped types.
     */
    personal?: boolean;
    /**
     * Fields written by an AI model rather than by a person. The tool formatter
     * emits the ones present in a record's output as `generated`.
     */
    generatedFields?: string[];
  };

  /**
   * Marks this entity as a bridge (junction) node. When a tool returns a record
   * of this type, the listed relationships are auto-fetched one hop and inlined
   * into the response, with a `__materialised` array listing what was filled.
   * Each name MUST be a key of `relationships` on this descriptor. The bridge
   * also requires a top-level `description`, otherwise it would be invisible
   * to the catalog.
   */
  bridge?: {
    materialiseTo: string[];
  };
}

/**
 * Computed entity descriptor - output of defineEntity()
 * Contains both the original schema and computed/derived values
 *
 * @template T - The entity type
 * @template R - The relationships record type for autocomplete support
 */
export interface EntityDescriptor<T, R extends Record<string, RelationshipDef> = Record<string, RelationshipDef>> {
  /** The data model interface (auto-generated with mapper, childrenTokens, etc.) */
  model: DataModelInterface<T>;

  /** Whether this entity belongs to a company. False for generic/global entities. */
  isCompanyScoped: boolean;

  /** Tenant rule for an unscoped entity. See EntitySchemaInput.tenancy. */
  tenancy?: EntityTenancy;

  /** Which rows a relationship write may link to. See EntitySchemaInput.linkScope. */
  linkScope?: EntityLinkScope;

  /** Another view of a label owned by a different descriptor. See EntitySchemaInput.isProjection. */
  isProjection?: boolean;

  /** Named relationships with autocomplete support (e.g., descriptor.relationships.author) */
  relationships: R;

  /** Relationship keys for autocomplete (e.g., descriptor.relationshipKeys.author returns "author") */
  relationshipKeys: { [K in keyof R]: K };

  // === Computed from fields ===

  /** All field names (keys of fields) */
  fieldNames: string[];

  /** Fields with type: 'string' - used for FULLTEXT index */
  stringFields: string[];

  /** Fields with required: true */
  requiredFields: string[];

  /** Default values extracted from field definitions */
  fieldDefaults: Record<string, any>;

  /** Field definitions map for type lookup */
  fields: { [K in keyof Partial<T>]?: FieldDef };

  /** Computed field definitions */
  computed: { [K in keyof Partial<T>]?: ComputedFieldDef };

  /** Virtual field definitions - output-only computed values with arbitrary names */
  virtualFields: Record<string, VirtualFieldDef>;

  /** Services to inject into auto-generated serialiser for field transformers */
  injectServices: Type<any>[];

  // === Auto-generated database config ===

  /** [{ property: 'id', type: 'UNIQUE' }]; empty on a projection */
  constraints: Array<{ property: string; type: "UNIQUE" | "EXISTS" | "NODE_KEY" }>;

  /** Auto-generated FULLTEXT index from string fields; empty on a projection */
  indexes: Array<{ name: string; properties: string[]; type: "FULLTEXT" | "BTREE" | "TEXT" }>;

  /** Auto-generated index name: {nodeName}_search_index; "" when there is no index (a projection, no searchable string field) */
  fulltextIndexName: string;

  /** Default ordering for queries */
  defaultOrderBy: string;

  /** Entity purpose for the chatbot. Required for the entity to be visible to the LLM. */
  description?: string;

  /** Optional LLM-facing presentation hints. */
  chat?: {
    /** One-line summary renderer used in chatbot search/traverse results. */
    summary?: (data: any) => string;
    /** Described string fields used for the `text` parameter in `search_entities`. */
    textSearchFields?: string[];
    /** Stage-1 (list) field names, emitted in declaration order. Others go to availableOnRead. */
    list?: string[];
    /**
     * Project/tenant-style scoping. Either "self" (this entity IS the scope
     * root), the key of a relationship on THIS descriptor pointing one hop
     * closer to the root, or an inline {@link ChatScopeHop} for a scope path
     * that is not a descriptor relationship. The catalog walks the chain at boot.
     *
     * An array declares several paths to the same scope root; a record is in
     * scope when any path reaches the root. `"self"` cannot be part of an array,
     * and a `writable` type takes exactly one path.
     */
    scope?: ChatScopeDeclaration | ChatScopeDeclaration[];
    /**
     * Reference data: visible in every scoped run, whatever the root.
     * Mutually exclusive with `scope`; not allowed on a `writable` type.
     */
    scopeShared?: boolean;
    /**
     * Scope decided by the type's own service rather than by a Cypher path:
     * for records whose scope edge does not exist in the app database. The
     * service must implement `ExternalEntitySource.filterInScope`; without it
     * every record of this type is out of scope in a scoped run.
     * `rootType` must be a catalogued type whose `chat.scope` is `"self"`.
     * Mutually exclusive with `scope` and `scopeShared` (boot throws).
     */
    scopeByService?: { rootType: string };
    /**
     * Opts this type into the operator's generic write tools.
     * `true` keeps the legacy meaning (every described field, every forward
     * non-polymorphic relationship except the scope one). A `ChatWritableConfig`
     * names exactly which fields and relationships the assistant may write;
     * everything else is refused before the user is asked to approve.
     */
    writable?: boolean | ChatWritableConfig;
    /** Compile a polymorphic chat-only "related" traversal (RELATES_TO, both directions). */
    related?: boolean;
    /** Fields present only on read_entity, filled by the service's DetailFieldsSource. Never filterable, sortable, searchable or listed. */
    detailFields?: Record<string, DetailFieldDef>;
    /**
     * Personal communication (emails, messages, chats): resolve_entity skips this
     * type unless the caller lists it in `types`. The reply names the skipped types.
     */
    personal?: boolean;
    /**
     * Fields written by an AI model rather than by a person. The tool formatter
     * emits the ones present in a record's output as `generated`.
     */
    generatedFields?: string[];
  };

  /** See EntitySchemaInput.bridge. */
  bridge?: {
    materialiseTo: string[];
  };
}

import { FieldKind } from "../../../common/interfaces/entity.schema.interface";

export interface CatalogField {
  name: string;
  /** Cypher scalar / array type string from the Descriptor. */
  type: string;
  description: string;
  /** Whether filter operators apply to this field. */
  filterable: boolean;
  /** Whether sort may reference this field. */
  sortable: boolean;
  /**
   * Semantic kind propagated from the descriptor. When present, the catalogue
   * renderer emits an inline marker and the tool layer emits a companion
   * formatted value alongside the raw scalar.
   */
  kind?: FieldKind;
  /**
   * Module id from the descriptor field's `restrictedTo`. A user who does not hold
   * this module never sees the field: `GraphCatalogService` drops it from the
   * entity it returns, and the tool formatter skips it.
   */
  restrictedTo?: string;
}

export interface CatalogRelationship {
  /** Traversal name exposed to the LLM. */
  name: string;
  /**
   * Key this relationship takes inside a JSON:API `relationships` object: the
   * descriptor's `dtoKey`, or `name` when the descriptor declares none.
   *
   * Writes go through `AbstractService.createFromDTO` / `patchFromDTO`, which look
   * a relationship up by `dtoKey` (`relationshipDef.dtoKey || relationshipKey`).
   * A payload keyed by `name` is silently DROPPED whenever the two differ — the
   * edge is never written and nothing reports a failure.
   */
  dtoKey: string;
  sourceType: string;
  targetType: string;
  cardinality: "one" | "many";
  description: string;
  /** Internal: used by tool layer to build the Cypher MATCH; never exposed to the LLM. */
  cypherDirection: "out" | "in";
  cypherLabel: string;
  /** Internal: true if this relationship was materialised from a sibling's reverse: {} block. */
  isReverse: boolean;
  /** For reverse relationships only: the descriptor key on the target side
   *  (i.e. the forward relationship name on the target's own descriptor).
   *  Used by the traverse tool to pass the correct lookup key to
   *  AbstractRepository.findByRelated, which keys relationships by descriptor name. */
  inverseKey?: string;
  /**
   * Internal: true when the traversal is polymorphic — it has no single target
   * type (`targetType` is `"*"`) and its results carry their own type. Compiled
   * from `chat.related`; never declared on a descriptor relationship.
   */
  polymorphic?: true;
  /**
   * Values stored on the edge itself, from the descriptor relationship's `fields`
   * (`required` defaults to false). Absent when the relationship declares none.
   */
  edgeFields?: { name: string; type: string; required: boolean; restrictedTo?: string }[];
  /** Mirrors the descriptor's `readOnly`: the generic writers never write it. */
  readOnly?: true;
  /**
   * On the polymorphic `related` only: an `OperatorRelatedLinkWriter` is bound and
   * lists this type, so the assistant may add a page link (never remove one).
   */
  createOnly?: true;
}

export interface CatalogScopeHop {
  /** Descriptor relationship key on the SOURCE type of this hop. */
  key: string;
  /**
   * Key this hop takes inside a JSON:API `relationships` object: the descriptor's
   * `dtoKey`, or `key` when it declares none. Same reason as
   * {@link CatalogRelationship.dtoKey} — the write tools pin a new record to the
   * run's scope root through the DTO path.
   */
  dtoKey: string;
  /** Neo4j relationship type, e.g. "PART_OF". */
  cypherLabel: string;
  /** Direction from the SOURCE node's perspective. */
  cypherDirection: "out" | "in";
  /** Neo4j label of this hop's target, e.g. "Campaign". */
  targetLabel: string;
  /** JSON:API type of this hop's target, e.g. "campaigns". */
  targetType: string;
  /**
   * True for a hop compiled from an inline `ChatScopeHop` (not a descriptor
   * relationship). `key` and `dtoKey` are then `""`: the hop is a scope path
   * only, and cannot be written or traversed through a repository.
   */
  inline?: boolean;
}

export interface CatalogScope {
  /** Ordered hops from this entity to the scope root. Empty when this entity IS the root. */
  path: CatalogScopeHop[];
  /** JSON:API type of the scope root, e.g. "campaigns". */
  rootType: string;
  /** Neo4j label of the scope root, e.g. "Campaign". */
  rootLabel: string;
  /**
   * Every declared path after the first, each ending at `rootType`. Absent when
   * one path is declared. A node is in scope when `path` or any of these
   * reaches the root.
   */
  alternativePaths?: CatalogScopeHop[][];
  /**
   * Compiled from `chat.scopeByService`: the scope edge does not exist in the app
   * database, so `path` is empty and the type's service decides membership
   * through `ExternalEntitySource.filterInScope`. No Cypher scope clause exists.
   */
  viaService?: boolean;
}

export interface CatalogEntity {
  type: string;
  /** Stable module UUID — matches the `(Module) {id}` node in Neo4j. */
  moduleId: string;
  description: string;
  fields: CatalogField[];
  relationships: CatalogRelationship[];
  summary?: (data: any) => string;
  textSearchFields?: string[];
  /** Neo4j node name / alias for tool-layer query construction. */
  nodeName: string;
  /** Neo4j label name for tool-layer query construction. */
  labelName: string;
  /** When set, the tool layer auto-materialises these relationships one hop on every read. */
  bridge?: { materialiseTo: string[] };
  /** Compiled scope chain. Absent when the descriptor declares no chat.scope. */
  scope?: CatalogScope;
  /**
   * The descriptor relationship that records the owning user — the one the host
   * application's own clients fill with the current user on create. Compiled from
   * the FULL descriptor relationship set (it is deliberately undescribed, so it
   * never appears in `relationships`), and absent when the descriptor declares no
   * such relationship or when it is filled from CLS through a `contextKey`.
   *
   * The generic write tools must set it themselves: a host read query that
   * REQUIRES the owner edge returns nothing for a record created without it, so
   * the write succeeds and the read-back after it throws `not found`.
   */
  owner?: { key: string; dtoKey: string; type: string };
  /**
   * Mirrors chat.scopeShared — reference data visible in every scoped run,
   * whatever the root. Never set together with `scope`.
   */
  scopeShared?: boolean;
  /** Mirrors chat.writable — true for BOTH the legacy `true` and the object form. */
  writable?: boolean;
  /**
   * Field names the write tools may set, from the object form of `chat.writable`.
   * `undefined` is the legacy `chat.writable: true`: every described field.
   */
  writableFields?: string[];
  /**
   * Relationship keys the write tools may set, from the object form of
   * `chat.writable`. An object form that omits `relationships` compiles to `[]`
   * (none). `undefined` is the legacy `chat.writable: true`: every forward,
   * non-polymorphic relationship except the scope one.
   */
  writableRelationships?: string[];
  /**
   * From `chat.writable.linksOnly`: records of this type cannot be created, changed
   * or deleted by the assistant; only the listed relationships can be linked or
   * unlinked. Absent when not set.
   */
  linksOnly?: boolean;
  /**
   * From `chat.writable.single`: relationship keys that hold one record although
   * stored as `many`. Absent when none are declared.
   */
  singleRelationships?: string[];
  /** Mirrors chat.list — stage-1 field names for list-returning tools. */
  list?: string[];
  /**
   * Compiled from chat.detailFields — fields present only on read_entity, filled by
   * the type's DetailFieldsSource. Never filterable or sortable. Absent when none are declared.
   */
  detailFields?: CatalogField[];
  /** Mirrors chat.personal — resolve_entity skips this type unless the caller lists it in `types`. */
  personal: boolean;
  /** Mirrors chat.generatedFields — AI-written fields, emitted as `generated` by the tool formatter. `[]` when none. */
  generatedFields: string[];
}

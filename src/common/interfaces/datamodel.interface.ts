import { AbstractJsonApiSerialiser } from "../../core/jsonapi/abstracts/abstract.jsonapi.serialiser";
import { JsonApiServiceInterface } from "../../core/jsonapi/interfaces/jsonapi.service.interface";
import { PolymorphicConfig } from "./entity.schema.interface";

export function getEndpoint(modelGetter: () => DataModelInterface<any>): string {
  return modelGetter().endpoint;
}

export type SerialiserType = AbstractJsonApiSerialiser & JsonApiServiceInterface;

export type DataMeta = {
  type: string;
  endpoint: string;
  nodeName: string;
  labelName: string;
};

/**
 * Relationship info for proper self-referential relationship support.
 * Tracks both the model's nodeName (for registry lookup) and the
 * relationship name (for Cypher column matching and property assignment).
 *
 * For polymorphic relationships whose targets span multiple Neo4j labels
 * (i.e. polymorphic WITHOUT `discriminatorRelationship`), `polymorphic`
 * carries the config so the entity factory can resolve the correct model
 * per row via the discriminator. For same-label polymorphism (the
 * taxonomy case, with `discriminatorRelationship`) this field is still
 * populated, but the entity factory's existing single-mapper path applies
 * because all candidates share the same Neo4j shape.
 */
export type RelationshipInfo = {
  nodeName: string; // Model's nodeName for looking up in registry
  type?: string; // Model's JSON:API type — UNIQUE registry key; nodeName can collide (e.g. proceedings vs portal-proceedings both use nodeName "proceeding")
  relationshipName: string; // Property name on entity (for Cypher column and assignment)
  polymorphic?: PolymorphicConfig;
  direction?: "in" | "out"; // Traversal direction — emits the OPTIONAL MATCH arrow for nested includes
  relationship?: string; // Cypher relationship type (e.g. "AUTHORED_BY")
  cardinality?: "one" | "many"; // Whether this hop returns one node or many
  required?: boolean; // Mirrors RelationshipDef.required (nested includes always emit OPTIONAL MATCH regardless)
  externalSource?: boolean; // Mirrors RelationshipDef.externalSource — nested includes project the node as id + labels only
  readAs?: "rows" | "list"; // Mirrors RelationshipDef.readAs; set only when declared — EntityFactory maps a "list" column item by item
};

export type DataModelInterface<T> = DataMeta & {
  entity: T;
  mapper: (params: { data: any; record: any; entityFactory: any; name?: string }) => T;
  serialiser?: new (...args: any[]) => SerialiserType;
  childrenTokens?: string[];
  singleChildrenTokens?: string[];
  dynamicChildrenPatterns?: string[];
  dynamicSingleChildrenPatterns?: string[];
  // New: full relationship info for proper self-referential support
  childrenRelationships?: RelationshipInfo[];
  singleChildrenRelationships?: RelationshipInfo[];
  /**
   * Set by `defineEntity` on the model of an `isProjection: true` descriptor: another view of a
   * label owned by a different descriptor. A projection model never answers a label lookup
   * (`modelRegistry.getByLabelName` / `resolveModel`).
   */
  isProjection?: boolean;
};

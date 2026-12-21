import { Injectable, Type } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import { BaseConfigInterface } from "../../config/interfaces";
import { JsonApiSerialiserFactory } from "../../core/jsonapi/factories/jsonapi.serialiser.factory";
import { DescriptorBasedSerialiser } from "../../core/jsonapi/serialisers/descriptor.based.serialiser";
import { mapEntity } from "../abstracts/entity";
import { entityDescriptorRegistry } from "../registries/entity-descriptor.registry";
import { entityTenancyRegistry, RelatedNodeHop } from "../registries/entity-tenancy.registry";
import { DataModelInterface, RelationshipInfo } from "../interfaces/datamodel.interface";
import {
  ComputedFieldDef,
  CypherType,
  EntityDescriptor,
  EntitySchemaInput,
  FieldDef,
  RelationshipDef,
  VirtualFieldDef,
} from "../interfaces/entity.schema.interface";

/** Maximum number of dot-path segments allowed in a single `include` entry (each segment = one relationship hop from the include root). */
export const MAX_INCLUDE_DEPTH = 6;

/**
 * Convert Neo4j Integer {low, high} to JavaScript number
 */
function convertNeo4jNumber(value: any): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (value.low !== undefined) return value.low;
  return value;
}

/**
 * Convert Neo4j Date to YYYY-MM-DD string.
 * Returns a date-only string to avoid timezone shifts during JSON serialization.
 */
function convertNeo4jDate(value: any): string | null {
  if (!value) return null;

  // Handle Neo4j Date format: {year: {low, high}, month: {low, high}, day: {low, high}}
  if (value.year?.low !== undefined) {
    const y = value.year.low;
    const m = String(value.month.low).padStart(2, "0");
    const d = String(value.day.low).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  // Handle JS Date object
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  // Already a string — extract date portion
  if (typeof value === "string") return value.substring(0, 10);

  return null;
}

/**
 * Convert a Neo4j LocalTime to the canonical "HH:mm" string (24-hour, no seconds).
 *
 * Accepts a driver LocalTime (its `hour` / `minute` are numbers or driver Integers)
 * and a value already stored as an "HH:mm" or "HH:mm:ss" string. Seconds and
 * nanoseconds are dropped. Anything else returns null.
 */
function convertNeo4jTime(value: any): string | null {
  if (value === null || value === undefined) return null;

  const pad = (part: number) => String(part).padStart(2, "0");

  if (typeof value === "string") {
    const match = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(value);
    return match ? `${match[1]}:${match[2]}` : null;
  }

  if (typeof value === "object" && value.hour !== undefined && value.minute !== undefined) {
    const hour = convertNeo4jNumber(value.hour);
    const minute = convertNeo4jNumber(value.minute);
    if (typeof hour === "number" && typeof minute === "number") return `${pad(hour)}:${pad(minute)}`;
  }

  return null;
}

/**
 * Convert Neo4j DateTime to JavaScript Date object.
 *
 * Neo4j's DateTime / ZonedDateTime classes implement .toString() returning ISO
 * 8601 with the original timezone offset preserved (e.g.
 * "2026-05-15T15:55:00.000000000+02:00"). Coercing through `new Date(value)`
 * uses .toString() and produces the correct UTC instant. Manually
 * reconstructing from {year.low, month.low, ...} discards
 * `timeZoneOffsetSeconds` and silently shifts every datetime by the API
 * server's local-UTC offset.
 *
 * A DateTime stored with a named zone (e.g. written by `datetime({ ..., timezone: 'UTC' })`)
 * prints as "2026-05-11T20:00:00Z[UTC]", which `new Date()` cannot parse: the
 * result is an Invalid Date and the attribute reaches the client as null. The
 * driver's own `toStandardDate()` applies the offset the server sent with the
 * value and returns the correct instant for both shapes, so it is preferred
 * whenever the value is a driver temporal. A driver DateTime with a zone name
 * but no offset cannot be converted without guessing; it keeps the previous
 * behaviour rather than silently reading the time in the server's own zone.
 */
function convertNeo4jDateTime(value: any): Date | null {
  if (!value) return null;
  if (typeof value.toStandardDate === "function" && value.timeZoneOffsetSeconds !== undefined) {
    return value.toStandardDate();
  }
  return new Date(value);
}

/**
 * Convert a Neo4j field value based on its CypherType
 *
 * Exported because repositories that map scalar rollup rows by hand cannot go
 * through the descriptor's auto-generated `mapper()` — `EntityFactory` only maps
 * record columns that are actual Neo4j Nodes — and MUST NOT reimplement the
 * temporal formatting. There is exactly one implementation of that formatting
 * and this is it; see `TokenUsageAdminRepository`.
 */
export function convertFieldValue(value: any, type: CypherType): any {
  if (value === null || value === undefined) return value;

  switch (type) {
    case "number":
      return convertNeo4jNumber(value);
    case "date":
      return convertNeo4jDate(value);
    case "datetime":
      return convertNeo4jDateTime(value);
    case "time":
      return convertNeo4jTime(value);
    case "number[]":
      return Array.isArray(value) ? value.map(convertNeo4jNumber) : value;
    case "date[]":
      return Array.isArray(value) ? value.map((v) => convertNeo4jDate(v)) : value;
    case "datetime[]":
      return Array.isArray(value) ? value.map((v) => convertNeo4jDateTime(v)) : value;
    // string, boolean, json, string[], boolean[], json[] - no conversion needed
    default:
      return value;
  }
}

/**
 * Create a unique serialiser class for an entity descriptor.
 * The class extends DescriptorBasedSerialiser and has the descriptor pre-configured.
 */
function createSerialiserForDescriptor<T, R extends Record<string, RelationshipDef>>(
  descriptor: EntityDescriptor<T, R>,
  labelName: string,
): Type<DescriptorBasedSerialiser> {
  @Injectable()
  class AutoSerialiser extends DescriptorBasedSerialiser {
    constructor(
      serialiserFactory: JsonApiSerialiserFactory,
      moduleRef: ModuleRef,
      configService: ConfigService<BaseConfigInterface>,
    ) {
      super(serialiserFactory, moduleRef, configService);
      this.setDescriptor(descriptor);
    }
  }

  // Give it a unique name for debugging and DI registration
  Object.defineProperty(AutoSerialiser, "name", {
    value: `${labelName}AutoSerialiser`,
    writable: false,
  });

  return AutoSerialiser;
}

/**
 * Define an entity descriptor using a clean, declarative schema
 *
 * This function takes a schema definition and computes all derived values:
 * - Extracts field names, string fields, required fields, and defaults
 * - Generates UNIQUE constraint for 'id'
 * - Generates FULLTEXT index from string fields
 * - Auto-generates mapper function from fields and computed definitions
 * - Derives childrenTokens from relationships
 * - Creates a complete DataModelInterface
 *
 * @template T - The entity type (e.g., Glossary)
 * @template R - The relationships record type for autocomplete support
 *
 * @example
 * ```typescript
 * export const GlossaryDescriptor = defineEntity<Glossary>()({
 *   type: "glossaries",
 *   endpoint: "glossaries",
 *   nodeName: "glossary",
 *   labelName: "Glossary",
 *
 *   fields: {
 *     name: { type: 'string', required: true },
 *     description: { type: 'string' },
 *     aiStatus: { type: 'string', default: AiStatus.Pending, meta: true },
 *   },
 *
 *   computed: {
 *     relevance: {
 *       compute: (params) => params.record.has("totalScore") ? Number(params.record.get("totalScore")) : 0,
 *       meta: true,
 *     },
 *   },
 *
 *   relationships: {
 *     author: { model: authorMeta, direction: 'in', relationship: 'PUBLISHED', cardinality: 'one' },
 *     topic: { model: topicMeta, direction: 'out', relationship: 'RELEVANT_FOR', cardinality: 'many' },
 *   },
 * });
 *
 * // Access with autocomplete:
 * GlossaryDescriptor.model // DataModelInterface with mapper, childrenTokens, etc.
 * GlossaryDescriptor.relationships.author
 * GlossaryDescriptor.fieldNames // ['name', 'description', 'aiStatus']
 * ```
 */
export function defineEntity<T>() {
  return function <R extends Record<string, RelationshipDef>>(schema: EntitySchemaInput<T, R>): EntityDescriptor<T, R> {
    const {
      type,
      endpoint,
      nodeName,
      labelName,
      fields,
      relationships,
      computed = {},
      virtualFields = {},
      serialiser: customSerialiser,
      injectServices = [],
      isCompanyScoped = true,
      description,
      chat,
      bridge,
      tenancy,
      linkScope,
      isProjection = false,
    } = schema;

    if (isCompanyScoped && tenancy) {
      throw new Error(`defineEntity(${type}): "tenancy" is only valid with isCompanyScoped: false.`);
    }
    if (!isCompanyScoped && description && !tenancy) {
      throw new Error(
        `defineEntity(${type}): an unscoped described entity must declare "tenancy" ("global" | "self" | "internal" | { via: "<relationship key>" }).`,
      );
    }
    let viaHop: RelatedNodeHop | undefined;
    if (tenancy && typeof tenancy === "object") {
      const via = tenancy.via;
      if (!Object.prototype.hasOwnProperty.call(relationships ?? {}, via)) {
        throw new Error(`defineEntity(${type}): tenancy.via "${via}" is not a relationship on this descriptor.`);
      }
      const viaRel = relationships[via];
      viaHop = { relationship: viaRel.relationship, direction: viaRel.direction, label: viaRel.model.labelName };
    }
    if (linkScope !== undefined && linkScope !== "own-or-platform") {
      throw new Error(`defineEntity(${type}): linkScope must be "own-or-platform".`);
    }
    if (linkScope && !isCompanyScoped && !viaHop) {
      throw new Error(
        `defineEntity(${type}): linkScope "own-or-platform" needs a company-scoped entity or tenancy { via }; any other target is already existence-only.`,
      );
    }

    if (bridge) {
      if (!Array.isArray(bridge.materialiseTo) || bridge.materialiseTo.length === 0) {
        throw new Error(`defineEntity(${type}): bridge.materialiseTo must be a non-empty string[].`);
      }
      if (!description || description.length === 0) {
        throw new Error(
          `defineEntity(${type}): a bridge entity requires a top-level "description"; without it the type is invisible to the catalog and the bridge has no effect.`,
        );
      }
      const relKeys = new Set(Object.keys(relationships ?? {}));
      for (const name of bridge.materialiseTo) {
        if (!relKeys.has(name)) {
          throw new Error(
            `defineEntity(${type}): bridge.materialiseTo references "${name}", which is not a relationship on this descriptor. Known relationships: [${Array.from(relKeys).join(", ") || "none"}].`,
          );
        }
      }
    }

    for (const [relName, rel] of Object.entries(relationships)) {
      if (rel.readAs === "list" && rel.cardinality !== "many") {
        throw new Error(
          `defineEntity(${type}): relationship "${relName}" declares readAs: "list"; ` +
            `it is only supported on a cardinality "many" relationship.`,
        );
      }
      if (!rel.include || rel.include.length === 0) continue;
      if (rel.fields && rel.fields.length > 0 && rel.readAs !== "list") {
        throw new Error(
          `defineEntity(${type}): relationship "${relName}" declares both edge "fields" and "include"; ` +
            `nested include on an edge-property relationship is not supported (v1). ` +
            `Declare readAs: "list" on the relationship to read it as a list column, which supports both.`,
        );
      }
      if (rel.externalSource) {
        throw new Error(
          `defineEntity(${type}): relationship "${relName}" declares both "externalSource" and "include"; ` +
            `an external-source node is projected as id + labels only and has no local relationships to expand.`,
        );
      }
      for (const path of rel.include) {
        if (path.split(".").length > MAX_INCLUDE_DEPTH) {
          throw new Error(
            `defineEntity(${type}): include path "${path}" on "${relName}" exceeds MAX_INCLUDE_DEPTH (${MAX_INCLUDE_DEPTH}).`,
          );
        }
      }
    }

    // Extract field information
    const fieldEntries = Object.entries(fields) as [string, FieldDef][];
    const fieldNames = fieldEntries.map(([name]) => name);

    // String fields for FULLTEXT index. `excludeFromSearch` opts a field out —
    // see FieldDef — so machine-readable strings (JSON blobs, UUIDs, tokens) do
    // not become searchable text. Absent the flag, derivation is unchanged.
    // A `restrictedTo` field is left out too, so a search cannot reveal it.
    const stringFields = fieldEntries
      .filter(([, def]) => def.type === "string" && !def.excludeFromSearch && !def.restrictedTo)
      .map(([name]) => name);

    // Required fields
    const requiredFields = fieldEntries.filter(([, def]) => def.required === true).map(([name]) => name);

    // Default values
    const fieldDefaults: Record<string, any> = {};
    for (const [name, def] of fieldEntries) {
      if (def.default !== undefined) {
        fieldDefaults[name] = def.default;
      }
    }

    // Generate index name
    const fulltextIndexName = `${nodeName}_search_index`;

    // Build relationship keys for autocomplete (e.g., descriptor.relationshipKeys.author returns "author")
    const relationshipKeys = Object.keys(relationships).reduce(
      (acc, key) => {
        acc[key as keyof R] = key as keyof R;
        return acc;
      },
      {} as { [K in keyof R]: K },
    );

    // Derive childrenTokens from relationships
    // singleChildrenTokens: company (if scoped) + cardinality 'one' relationships
    // childrenTokens: cardinality 'many' relationships
    // Also populate relationship info arrays for proper self-referential support
    const singleChildrenTokens: string[] = isCompanyScoped ? ["company"] : [];
    const childrenTokens: string[] = [];
    const singleChildrenRelationships: RelationshipInfo[] = isCompanyScoped
      ? [{ nodeName: "company", relationshipName: "company" }]
      : [];
    const childrenRelationships: RelationshipInfo[] = [];

    for (const [name, rel] of Object.entries(relationships)) {
      if (rel.cardinality === "one") {
        singleChildrenTokens.push(rel.model.nodeName);
        singleChildrenRelationships.push({
          nodeName: rel.model.nodeName,
          type: rel.model.type,
          relationshipName: name,
          polymorphic: rel.polymorphic,
          direction: rel.direction,
          relationship: rel.relationship,
          cardinality: rel.cardinality,
          required: rel.required,
          externalSource: rel.externalSource,
        });
      } else {
        childrenTokens.push(rel.model.nodeName);
        childrenRelationships.push({
          nodeName: rel.model.nodeName,
          type: rel.model.type,
          relationshipName: name,
          polymorphic: rel.polymorphic,
          direction: rel.direction,
          relationship: rel.relationship,
          cardinality: rel.cardinality,
          required: rel.required,
          externalSource: rel.externalSource,
          ...(rel.readAs ? { readAs: rel.readAs } : {}),
        });
      }
    }

    // Auto-generate computed fields for relationship properties (edge fields)
    // These are stored on the relationship, not the node, and are retrieved as aliased columns
    // Only for SINGLE (cardinality: "one") relationships - MANY relationships use edgePropsCollection
    const autoComputed: { [key: string]: ComputedFieldDef } = {};
    for (const [relName, relDef] of Object.entries(relationships)) {
      if (relDef.fields && relDef.fields.length > 0 && relDef.cardinality === "one") {
        for (const field of relDef.fields) {
          const recordKey = `${nodeName}_${relName}_relationship_${field.name}`;
          autoComputed[field.name] = {
            compute: (params) => {
              if (params.record?.get && params.record.has(recordKey)) {
                return convertFieldValue(params.record.get(recordKey), field.type);
              }
              return null;
            },
            // No meta: true - the value reaches the relationship's JSON:API meta through the serialiser's edgeFields (left out when the edge does not store it), never the entity meta
          };
        }
      }
    }

    // Merge auto-computed with user-provided computed (user takes precedence)
    const mergedComputed = { ...autoComputed, ...computed };

    // Auto-generate mapper function from fields and computed definitions
    const mapper = (params: { data: any; record: any; entityFactory: any; name?: string }): T => {
      const result: any = {
        ...mapEntity({ record: params.data }),
      };

      // Map fields from data with type conversion
      for (const [fieldName, fieldDef] of fieldEntries) {
        const rawValue = params.data[fieldName];
        result[fieldName] = convertFieldValue(rawValue, fieldDef.type);
      }

      // Evaluate computed fields (includes auto-generated relationship property fields)
      for (const [fieldName, def] of Object.entries(mergedComputed) as [string, ComputedFieldDef][]) {
        result[fieldName] = def.compute(params);
      }

      // Evaluate virtual fields (output-only computed values with arbitrary names)
      for (const [fieldName, def] of Object.entries(virtualFields) as [string, VirtualFieldDef][]) {
        result[fieldName] = def.compute(params);
      }

      // Initialize relationship placeholders
      if (isCompanyScoped) {
        result.company = undefined;
      }
      for (const [name, rel] of Object.entries(relationships)) {
        result[name] = rel.cardinality === "many" ? [] : undefined;
      }

      return result as T;
    };

    // Build descriptor first (without model and serialiser)
    const descriptor: EntityDescriptor<T, R> = {
      model: undefined as unknown as DataModelInterface<T>, // Will be set below
      isCompanyScoped,
      tenancy,
      linkScope,
      isProjection,
      relationships,
      relationshipKeys,

      // Computed from fields
      fieldNames,
      stringFields,
      requiredFields,
      fieldDefaults,
      fields: fields as { [K in keyof Partial<T>]?: FieldDef },
      computed: mergedComputed as { [K in keyof Partial<T>]?: ComputedFieldDef },
      virtualFields,
      injectServices,

      // Auto-generated database config. A projection derives none: its fields are columns a
      // custom query returns, not stored properties of the label, and the owner descriptor alone
      // defines the label's schema (two projections of one label would otherwise derive the
      // same index under two names, which Neo4j refuses at boot).
      constraints: isProjection ? [] : [{ property: "id", type: "UNIQUE" }],

      indexes:
        !isProjection && stringFields.length > 0
          ? [
              {
                name: fulltextIndexName,
                properties: stringFields,
                type: "FULLTEXT",
              },
            ]
          : [],

      fulltextIndexName: !isProjection && stringFields.length > 0 ? fulltextIndexName : "",
      defaultOrderBy: "updatedAt DESC",

      description,
      chat,
      bridge,
    };

    // Auto-generate serialiser if not provided
    const serialiserClass = customSerialiser || createSerialiserForDescriptor(descriptor, labelName);

    // Create DataModelInterface with serialiser
    const model: DataModelInterface<T> = {
      type,
      endpoint,
      nodeName,
      labelName,
      entity: undefined as unknown as T,
      mapper,
      serialiser: serialiserClass,
      singleChildrenTokens,
      childrenTokens,
      singleChildrenRelationships,
      childrenRelationships,
      // Set only on a projection, so a label lookup never resolves the label to it (see ModelRegistry).
      ...(isProjection ? { isProjection: true } : {}),
    };

    // Assign model to descriptor
    descriptor.model = model;

    // Label → tenancy, read by the generic relationship writers to decide what a
    // client-supplied target id of this label must satisfy (see entity-tenancy.registry.ts).
    // A projection is another view of a label owned by a different descriptor: it never sets the rule.
    if (!isProjection) {
      entityTenancyRegistry.register({ labelName, type, isCompanyScoped, tenancy, linkScope, via: viaHop });
      // JSON:API type → descriptor (see entity-descriptor.registry.ts).
      entityDescriptorRegistry.register(descriptor);
    }
    // Label → every descriptor of the label, projections included (the RBAC path compiler picks the owners).
    entityDescriptorRegistry.registerLabel(descriptor);

    return descriptor;
  };
}

/**
 * Create an alias descriptor from a base descriptor with different meta.
 *
 * Alias descriptors share the same entity type, fields, computed, and relationships
 * as the base descriptor, but have different type/endpoint/nodeName/labelName.
 *
 * This is useful for entities like User that have aliases (Owner, Author, Assignee)
 * which represent the same entity but appear as different relationship endpoints.
 *
 * @param baseDescriptor - The base EntityDescriptor to alias
 * @param aliasMeta - The DataMeta for the alias (type, endpoint, nodeName, labelName)
 * @returns A new EntityDescriptor with the alias meta
 *
 * @example
 * ```typescript
 * // In user.ts:
 * export const UserDescriptor = defineEntity<User>()({ ... });
 *
 * export const OwnerDescriptor = defineEntityAlias(UserDescriptor, ownerMeta);
 * export const AuthorDescriptor = defineEntityAlias(UserDescriptor, authorMeta);
 * export const AssigneeDescriptor = defineEntityAlias(UserDescriptor, assigneeMeta);
 * ```
 */
export function defineEntityAlias<T, R extends Record<string, RelationshipDef>>(
  baseDescriptor: EntityDescriptor<T, R>,
  aliasMeta: { type: string; endpoint: string; nodeName: string; labelName: string },
): EntityDescriptor<T, R> {
  // Create a new model with the alias meta
  const aliasModel: DataModelInterface<T> = {
    ...baseDescriptor.model,
    ...aliasMeta,
  };

  // Create a new descriptor that shares everything except the model
  return {
    ...baseDescriptor,
    model: aliasModel,
  };
}

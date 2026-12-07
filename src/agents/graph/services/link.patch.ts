import type { JsonApiDTOData, JsonApiDTORelationshipItem } from "../../../core/neo4j/abstracts/abstract.service";
import type { CatalogEntity, CatalogRelationship } from "../interfaces/graph.catalog.interface";
import { isSingleLink } from "./writable.rules";

/**
 * The one place a typed link or unlink is turned into a write. The operator's
 * `link_entities` / `unlink_entities` and MCP's `add_relationship` /
 * `remove_relationship` both send the record's FULL new list for the
 * relationship through `service.patchFromDTO` — the path the manual editors use
 * — so every follow-up a host service runs on save also runs for them.
 */

export const DUPLICATE_TARGET_REFUSAL = "targetIds lists the same record more than once.";
export const SELF_LINK_REFUSAL = "A record cannot be linked to itself.";

/**
 * The single-link refusals: `link` with other than one id, and any `unlink`
 * (a single link is changed by linking a different record, never emptied).
 */
export function singleLinkRefusal(
  entity: CatalogEntity,
  relationship: CatalogRelationship,
  mode: "link" | "unlink",
): string {
  return mode === "unlink"
    ? `Relationship "${relationship.name}" on ${entity.type} holds a single record and cannot be cleared. Link a different record instead.`
    : `Relationship "${relationship.name}" on ${entity.type} holds a single record; link exactly one.`;
}

/** One record currently in a relationship, with the values stored on its edge. */
export interface CurrentLink {
  id: string;
  meta?: Record<string, unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The related items of one relationship on a record read through its service. */
const relatedItems = (record: Record<string, unknown> | null, relationship: CatalogRelationship) => {
  if (!record) return [];
  const raw = record[relationship.name];
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return items.filter(
    (item): item is Record<string, unknown> & { id: string } => isObject(item) && typeof item.id === "string",
  );
};

/**
 * Current related records of one relationship, read through the service:
 * `record[rel.name]` (an array, or one object for cardinality "one") and
 * `record[`${rel.name}EdgeProps`]`, the edge values keyed by related id.
 */
export function readCurrentLinks(
  record: Record<string, unknown> | null,
  relationship: CatalogRelationship,
): CurrentLink[] {
  const edgeProps = record?.[`${relationship.name}EdgeProps`];
  return relatedItems(record, relationship).map((item) => {
    const meta = isObject(edgeProps) ? edgeProps[item.id] : undefined;
    return isObject(meta) ? { id: item.id, meta: { ...meta } } : { id: item.id };
  });
}

/**
 * Display names of the records currently in a relationship, keyed by id, from
 * the `name` / `title` the service returned with them. A record without either
 * is left out.
 */
export function currentLinkLabels(
  record: Record<string, unknown> | null,
  relationship: CatalogRelationship,
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const item of relatedItems(record, relationship)) {
    const label = item.name ?? item.title;
    if (typeof label === "string" && label) labels[item.id] = label;
  }
  return labels;
}

/**
 * Whether a value fits a catalog scalar type. `null` / `undefined` always fit:
 * an explicit null clears a value. Shared by the field and edge-field checks.
 */
export function matchesFieldType(type: string, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (type.endsWith("[]")) {
    const base = type.slice(0, -2);
    return Array.isArray(value) && value.every((item) => matchesFieldType(base, item));
  }
  switch (type) {
    case "string":
    case "date":
    case "datetime":
      return typeof value === "string";
    case "time":
      return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    default:
      // "json" and any future scalar: the descriptor imposes no shape.
      return true;
  }
}

/**
 * The JSON:API patch for a typed link or unlink: the full new list — current +
 * new for a many link, current − removed for an unlink, only the new record for
 * a single link. Every item of a relationship with edge fields carries every
 * edge value: kept items their current ones, new items theirs from `edgeFields`.
 * Without that the repository would set a kept item's edge values to null.
 */
export function buildLinkPatch(params: {
  entity: CatalogEntity;
  relationship: CatalogRelationship;
  id: string;
  mode: "link" | "unlink";
  current: CurrentLink[];
  targetIds: string[];
  edgeFields?: Record<string, unknown>[];
  single: boolean;
}): JsonApiDTOData {
  const { entity, relationship, id, mode, current, targetIds, edgeFields, single } = params;
  const definitions = relationship.edgeFields ?? [];

  const item = (targetId: string, values?: Record<string, unknown>): JsonApiDTORelationshipItem => {
    const related: JsonApiDTORelationshipItem = { type: relationship.targetType, id: targetId };
    if (definitions.length) {
      related.meta = Object.fromEntries(definitions.map((field) => [field.name, values?.[field.name] ?? null]));
    }
    return related;
  };
  const added = () => targetIds.map((targetId, index) => item(targetId, edgeFields?.[index]));
  const kept = (links: CurrentLink[]) => links.map((link) => item(link.id, link.meta));

  let items: JsonApiDTORelationshipItem[];
  if (mode === "unlink") items = kept(current.filter((link) => !targetIds.includes(link.id)));
  else if (single) items = added().slice(0, 1);
  else items = [...kept(current), ...added()];

  return {
    type: entity.type,
    id,
    relationships: {
      [relationship.dtoKey]: { data: relationship.cardinality === "one" ? (items[0] ?? null) : items },
    },
  };
}

/** Edge-field refusals shared by the operator and MCP: a message, or `null`. */
export function validateEdgeFields(
  relationship: CatalogRelationship,
  targetIds: string[],
  edgeFields?: Record<string, unknown>[],
): string | null {
  const definitions = relationship.edgeFields ?? [];
  const given = edgeFields !== undefined && edgeFields !== null;

  if (given) {
    if (!definitions.length) return `Relationship "${relationship.name}" has no edge fields.`;
    if (!Array.isArray(edgeFields) || edgeFields.length !== targetIds.length) {
      return "edgeFields must have one entry per id in targetIds.";
    }
    const byName = new Map(definitions.map((field) => [field.name, field]));
    for (const entry of edgeFields) {
      if (!isObject(entry)) return "edgeFields must have one entry per id in targetIds.";
      for (const [key, value] of Object.entries(entry)) {
        const field = byName.get(key);
        if (!field) {
          return `Relationship "${relationship.name}" has no edge field "${key}". Edge fields: [${definitions
            .map((definition) => definition.name)
            .join(", ")}].`;
        }
        if (!matchesFieldType(field.type, value)) {
          return `Edge field "${key}" on relationship "${relationship.name}" must be a ${field.type}.`;
        }
      }
    }
  }

  for (const field of definitions.filter((definition) => definition.required)) {
    for (let index = 0; index < targetIds.length; index++) {
      const value = given ? edgeFields[index]?.[field.name] : undefined;
      if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
        return `Relationship "${relationship.name}" needs "${field.name}" for every record linked.`;
      }
    }
  }
  return null;
}

/**
 * Typed-link refusals shared by the operator and MCP (spec Design 6, typed part,
 * plus the single-link and edge-field rules): a message, or `null`. Scope and
 * existence checks stay with the caller, which knows how to run them.
 */
export function validateTypedLink(params: {
  entity: CatalogEntity;
  relationship: CatalogRelationship;
  id: string;
  mode: "link" | "unlink";
  current: CurrentLink[];
  targetIds: string[];
  edgeFields?: Record<string, unknown>[];
  labels: Record<string, string>;
}): string | null {
  const { entity, relationship, id, mode, current, targetIds, edgeFields, labels } = params;
  const label = (targetId: string) => labels[targetId] ?? targetId;
  const linked = new Set(current.map((link) => link.id));

  if (new Set(targetIds).size !== targetIds.length) return DUPLICATE_TARGET_REFUSAL;
  if (relationship.targetType === entity.type && targetIds.includes(id)) return SELF_LINK_REFUSAL;

  if (isSingleLink(entity, relationship) && (mode === "unlink" || targetIds.length !== 1)) {
    return singleLinkRefusal(entity, relationship, mode);
  }

  for (const targetId of targetIds) {
    if (mode === "link" && linked.has(targetId)) return `Already linked: ${label(targetId)}`;
    if (mode === "unlink" && !linked.has(targetId)) return `Not linked: ${label(targetId)}`;
  }

  return mode === "link" ? validateEdgeFields(relationship, targetIds, edgeFields) : null;
}

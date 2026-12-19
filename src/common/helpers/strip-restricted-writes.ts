import { EntityDescriptor, RelationshipDef } from "../interfaces/entity.schema.interface";
import { FieldAccessResolver } from "../interfaces/field-access.interface";
import type { JsonApiDTOData, JsonApiDTORelationshipItem } from "../../core/neo4j/abstracts/abstract.service";
import { restrictedFieldsOf } from "./restricted-fields";

const withoutKeys = <V extends Record<string, any> | undefined>(source: V, keys: string[]): V => {
  if (!source || !keys.some((key) => key in source)) return source;
  const copy = { ...source };
  for (const key of keys) delete copy[key];
  return copy;
};

/**
 * The DTO without the attributes and relationship meta keys guarded by a module the CLS user
 * may not Update. Restricted values then never reach the write: the persistence layer keeps
 * the stored value of a restricted field the write does not carry.
 *
 * A relationship entry is matched by its DTO key (`dtoKey`, else the relationship key) and
 * also by the relationship key, so a caller that wraps relationship items under the
 * relationship key (add-to-relationship) is stripped too. Both item-level meta and the
 * relationship-level meta (legacy to-one edge fields) are stripped.
 *
 * Returns `data` unchanged when no resolver is registered or nothing is restricted.
 * The input is never mutated.
 */
export async function stripRestrictedWrites(params: {
  descriptor: EntityDescriptor<any, any>;
  data: JsonApiDTOData;
  resolver: FieldAccessResolver | undefined;
}): Promise<JsonApiDTOData> {
  const { descriptor, data, resolver } = params;
  if (!resolver || !data) return data;

  const restricted = restrictedFieldsOf(descriptor);
  const moduleIds = new Set<string>([
    ...Object.values(restricted.fields),
    ...Object.values(restricted.edgeFields).flatMap((fields) => Object.values(fields)),
  ]);
  if (moduleIds.size === 0) return data;

  const denied = new Set<string>();
  for (const moduleId of moduleIds) {
    if (!(await resolver.allows({ moduleId, action: "update" }))) denied.add(moduleId);
  }
  if (denied.size === 0) return data;

  const deniedNames = (map: Record<string, string>): string[] =>
    Object.entries(map)
      .filter(([, moduleId]) => denied.has(moduleId))
      .map(([name]) => name);

  const result: JsonApiDTOData = { ...data };
  result.attributes = withoutKeys(data.attributes, deniedNames(restricted.fields));

  if (data.relationships) {
    const relationships = descriptor.relationships as Record<string, RelationshipDef>;
    // Entry key in the DTO -> denied edge field names (union over every relationship it can name).
    const deniedByEntry: Record<string, Set<string>> = {};
    for (const [key, edgeFields] of Object.entries(restricted.edgeFields)) {
      const names = deniedNames(edgeFields);
      if (names.length === 0) continue;
      for (const entryKey of new Set([relationships[key]?.dtoKey ?? key, key])) {
        deniedByEntry[entryKey] ??= new Set();
        for (const name of names) deniedByEntry[entryKey].add(name);
      }
    }

    const nextRelationships: NonNullable<JsonApiDTOData["relationships"]> = { ...data.relationships };
    for (const [entryKey, names] of Object.entries(deniedByEntry)) {
      const entry = data.relationships[entryKey];
      if (!entry) continue;
      const keys = [...names];
      const stripItem = (item: JsonApiDTORelationshipItem): JsonApiDTORelationshipItem =>
        item && item.meta ? { ...item, meta: withoutKeys(item.meta, keys) } : item;
      nextRelationships[entryKey] = {
        ...entry,
        data: Array.isArray(entry.data) ? entry.data.map(stripItem) : entry.data ? stripItem(entry.data) : entry.data,
        ...(entry.meta ? { meta: withoutKeys(entry.meta, keys) } : {}),
      };
    }
    result.relationships = nextRelationships;
  }

  if (result.attributes === undefined) delete result.attributes;
  return result;
}

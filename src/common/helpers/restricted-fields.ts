import { EntityDescriptor, RelationshipDef } from "../interfaces/entity.schema.interface";

/**
 * The fields of a descriptor marked `restrictedTo`, with the module id that guards each.
 * `fields`: own field name -> module id. `edgeFields`: relationship key -> edge field name ->
 * module id; a relationship with no restricted edge field is left out.
 */
export function restrictedFieldsOf(descriptor: EntityDescriptor<any, any>): {
  fields: Record<string, string>;
  edgeFields: Record<string, Record<string, string>>;
} {
  const fields: Record<string, string> = {};
  for (const [name, def] of Object.entries(descriptor?.fields ?? {})) {
    if (def?.restrictedTo) fields[name] = def.restrictedTo;
  }

  const edgeFields: Record<string, Record<string, string>> = {};
  for (const [key, rel] of Object.entries((descriptor?.relationships ?? {}) as Record<string, RelationshipDef>)) {
    for (const field of rel.fields ?? []) {
      if (!field.restrictedTo) continue;
      edgeFields[key] ??= {};
      edgeFields[key][field.name] = field.restrictedTo;
    }
  }

  return { fields, edgeFields };
}

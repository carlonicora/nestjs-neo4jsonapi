/*
 * Static framing for the up-front type catalog. The catalog itself is the
 * compact text DescribeEntityTool.renderCatalog builds from the entity
 * descriptors of the types the user can read; this text, owned by the library,
 * holds no dynamic value, no curly brace and no backtick.
 */

/** Precedes the compact catalog in the operator's system prompts. */
export const OPERATOR_CATALOG_FRAMING = `RECORD TYPES
Every type of record you can use is described in full below: its fields and relationships, which fields can be filtered and sorted and with which operators, and which fields and relationships you may write. This is the same description describe_entity returns.
Every type listed below counts as already described. Search, read, traverse and write it directly, without calling describe_entity first; this replaces any instruction elsewhere to describe a type before using it. Call describe_entity only for a type that is not listed below.
A type, field or relationship that is not listed below does not exist. To answer a question about the records, use these types with the record tools.`;

/** The catalog system prompt: the framing, a blank line, then the catalog text as rendered. */
export function renderOperatorCatalogPrompt(catalog: string): string {
  return OPERATOR_CATALOG_FRAMING + "\n\n" + catalog.trim();
}

/** Precedes the type map, given when the full catalog is over its size limit. */
export const OPERATOR_MAP_FRAMING = `RECORD TYPES
Every type of record you can use is listed below with what it holds, followed by every relationship between types: its name, the type it leads to, and whether it reaches one record or many. A type or relationship that is not listed below does not exist. To answer a question about the records, use these types with the record tools.
The fields of a type are not shown here. You can read a record, list a type or follow a relationship straight away: the first result for a type comes with that type's full description. Before you filter, sort or write a type whose description you have not seen yet, call describe_entity for it; when you need several types, name them all in one describe_entity call.`;

/** The map system prompt: the framing, a blank line, then the map text as rendered. */
export function renderOperatorMapPrompt(map: string): string {
  return OPERATOR_MAP_FRAMING + "\n\n" + map.trim();
}

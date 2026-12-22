import type { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import type {
  JsonApiListDocument,
  JsonApiRelationshipObject,
  JsonApiResourceObject,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";
import { assistantMeta } from "../../assistant/entities/assistant.meta";
import { assistantMessageMeta } from "../entities/assistant-message.meta";

type Identified = { type: string; id?: string };

const keyOf = (resource: Identified): string => `${resource.type}/${resource.id}`;

const identifiersOf = (relationship: JsonApiRelationshipObject | undefined): { type: string; id: string }[] => {
  const data = relationship?.data;
  if (!data) return [];
  return Array.isArray(data) ? data : [data];
};

/** The relationship of a resource that can point at a record of any type: what an answer cites, what a thread is bound to. */
const recordLinkOf = (resource: JsonApiResourceObject): string | undefined => {
  if (resource.type === assistantMessageMeta.type) return "references";
  if (resource.type === assistantMeta.type) return "content";
  return undefined;
};

/**
 * Removes from a built document the records its messages cite and its threads are bound to that the
 * reader may not read today. Those edges are hydrated without the record's own read rule, so a record
 * the reader has lost, or never had, would come back with its current content.
 *
 * The record's own service answers (`findReadableIds`: company, permissions and the entity's read
 * rule; every id for a service whose records live outside the app database). A type no service is registered for has no rule to ask and is left as it is. What only a
 * removed record was linking to leaves `included` with it.
 */
export async function filterUnreadableRecordsInDocument(
  document: JsonApiSingleDocument | JsonApiListDocument,
  entityServices: Pick<EntityServiceRegistry, "get">,
): Promise<void> {
  if (!document?.data) return;
  const primary = Array.isArray(document.data) ? document.data : [document.data];
  const included = document.included ?? [];
  const resources = [...primary, ...included];

  const idsByType = new Map<string, Set<string>>();
  for (const resource of resources) {
    const name = recordLinkOf(resource);
    if (!name) continue;
    for (const { type, id } of identifiersOf(resource.relationships?.[name])) {
      const ids = idsByType.get(type) ?? new Set<string>();
      ids.add(id);
      idsByType.set(type, ids);
    }
  }

  const hidden = new Set<string>();
  for (const [type, ids] of idsByType) {
    const service = entityServices.get(type);
    if (!service) continue;
    const readable = new Set(await service.findReadableIds({ ids: [...ids] }));
    for (const id of ids) if (!readable.has(id)) hidden.add(keyOf({ type, id }));
  }
  if (hidden.size === 0) return;

  for (const resource of resources) {
    const name = recordLinkOf(resource);
    const relationship = name ? resource.relationships?.[name] : undefined;
    if (!name || !relationship?.data) continue;
    if (Array.isArray(relationship.data))
      relationship.data = relationship.data.filter((identifier) => !hidden.has(keyOf(identifier)));
    else if (hidden.has(keyOf(relationship.data))) delete resource.relationships![name];
  }

  const byKey = new Map(included.map((resource) => [keyOf(resource), resource]));
  const reached = new Set<string>();
  const queue = [...primary];
  while (queue.length > 0) {
    for (const relationship of Object.values(queue.pop()!.relationships ?? {})) {
      for (const identifier of identifiersOf(relationship)) {
        const key = keyOf(identifier);
        const resource = byKey.get(key);
        if (!resource || reached.has(key)) continue;
        reached.add(key);
        queue.push(resource);
      }
    }
  }
  document.included = included.filter((resource) => reached.has(keyOf(resource)));
}

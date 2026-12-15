import { EntityDescriptor } from "../../../common/interfaces/entity.schema.interface";
import { entityDescriptorRegistry } from "../../../common/registries/entity-descriptor.registry";
import { LabelEdge, mergeLabelEdges } from "./label-relationships";

/**
 * The descriptors whose relationships define a label's names: its owners (non-projection descriptors),
 * or all of its descriptors when every one is a projection.
 */
function descriptorsThatCount(label: string): EntityDescriptor<any, any>[] {
  const all = entityDescriptorRegistry.getByLabel(label);
  const owners = all.filter((descriptor) => !descriptor.isProjection);
  return owners.length ? owners : all;
}

function edgesOf(descriptor: EntityDescriptor<any, any>): LabelEdge[] {
  return Object.entries(descriptor.relationships ?? {}).map(([key, rel]: [string, any]) => ({
    fieldName: rel.dtoKey || key,
    relationship: rel.relationship,
    direction: rel.direction,
    // Candidates of one polymorphic relationship may share a label: only distinct labels count.
    targetLabels: rel.polymorphic
      ? [...new Set<string>(rel.polymorphic.candidates.map((candidate: any) => candidate.labelName))]
      : [rel.model.labelName],
  }));
}

/**
 * Compiles a record path of the RBAC matrix into a boolean Cypher expression over `alias`.
 *
 * - `id` → `<alias>.id = $currentUserId`, on any label.
 * - Otherwise each segment is a JSON:API relationship name of the current label, looked up in the merged
 *   edges of its descriptors (see `mergeLabelEdges`); relationship types and labels come from the
 *   descriptors, never from the path text. The pattern ends at `(:User {id: $currentUserId})` inside
 *   `EXISTS { MATCH … }`.
 *
 * Returns `null` when a segment is unknown or a clash, or the last target is not `User`.
 */
export function compilePath(params: {
  label: string;
  alias: string;
  path: string;
}): { cypher: string; hops: { from: string; relationship: string; to: string }[] } | null {
  const { label, alias, path } = params;
  if (path === "id") return { cypher: `${alias}.id = $currentUserId`, hops: [] };

  const segments = path.split(".");
  const hops: { from: string; relationship: string; to: string }[] = [];
  let pattern = `(${alias})`;
  let current = label;
  for (let index = 0; index < segments.length; index++) {
    const { edges } = mergeLabelEdges(
      current,
      descriptorsThatCount(current).map((descriptor) => ({
        source: descriptor.model.type,
        edges: edgesOf(descriptor),
      })),
    );
    const edge = edges.get(segments[index]);
    if (!edge) return null;

    const target = edge.targetLabels[0];
    const isLast = index === segments.length - 1;
    const node = isLast ? `(:${target} {id: $currentUserId})` : `(:${target})`;
    pattern += edge.direction === "out" ? `-[:${edge.relationship}]->${node}` : `<-[:${edge.relationship}]-${node}`;
    hops.push({ from: current, relationship: edge.relationship, to: target });
    current = target;
  }

  if (current !== "User") return null;
  return { cypher: `EXISTS { MATCH ${pattern} }`, hops };
}

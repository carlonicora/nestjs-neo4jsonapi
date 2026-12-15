// No imports: the generate-rbac-paths tool loads the compiled copy of this file from `dist`.

/** One relationship of a label under its JSON:API name (`dtoKey` else key). */
export type LabelEdge = { fieldName: string; relationship: string; direction: "in" | "out"; targetLabels: string[] };

/** The edges one descriptor declares, with the name it is reported under (`file#export` or JSON:API type). */
export type LabelEdgeSource = { source: string; edges: LabelEdge[] };

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** "The same edge": same relationship type, same direction, same target labels. */
function edgeKey(edge: LabelEdge): string {
  return `${edge.relationship} ${edge.direction} ${edge.targetLabels.join("|")}`;
}

function describeEdge(edge: LabelEdge): string {
  return `${edge.targetLabels.join("|")} via ${edge.relationship} (${edge.direction})`;
}

/**
 * Merges the edges of one label's descriptors by JSON:API name. `sources` are the descriptors that
 * count (the owners of the label, or its projections when it has no owner); the caller picks them.
 *
 * - One name standing for different edges (relationship type, direction or target labels differ) is a
 *   clash: one line in `clashes`, the name left out.
 * - A name whose edge has more than one target label (multi-label polymorphic) is a clash.
 * - One edge under several names keeps every name.
 *
 * `edges` iterates in first-seen name order across `sources` in the order given; each entry lists the
 * sources that declare it, in that order.
 */
export function mergeLabelEdges(
  label: string,
  sources: LabelEdgeSource[],
): { edges: Map<string, LabelEdge & { sources: string[] }>; clashes: string[] } {
  // name -> edge key -> the edge and the sources that declare it
  const byName = new Map<string, Map<string, { edge: LabelEdge; sources: string[] }>>();
  for (const { source, edges } of sources) {
    for (const edge of edges) {
      const variants = byName.get(edge.fieldName) ?? new Map<string, { edge: LabelEdge; sources: string[] }>();
      byName.set(edge.fieldName, variants);
      const entry = variants.get(edgeKey(edge)) ?? { edge, sources: [] };
      if (!entry.sources.includes(source)) entry.sources.push(source);
      variants.set(edgeKey(edge), entry);
    }
  }

  const merged = new Map<string, LabelEdge & { sources: string[] }>();
  const clashes: string[] = [];
  for (const [fieldName, variants] of byName) {
    const entries = [...variants.values()];
    if (entries.length > 1 || entries[0].edge.targetLabels.length !== 1) {
      const described = entries
        .map(
          ({ edge, sources: declaredBy }) =>
            `${describeEdge(edge)} (${[...declaredBy].sort(compareStrings).join(", ")})`,
        )
        .sort(compareStrings);
      clashes.push(`  ${label}.${fieldName} -> ${described.join(" vs ")}`);
      continue;
    }
    const [{ edge, sources: declaredBy }] = entries;
    merged.set(fieldName, {
      fieldName,
      relationship: edge.relationship,
      direction: edge.direction,
      targetLabels: [...edge.targetLabels],
      sources: declaredBy,
    });
  }

  return { edges: merged, clashes };
}

import * as fs from "fs";
import * as path from "path";
import { mergeLabelEdges } from "../../foundations/rbac/access/label-relationships.js";

export interface RelationshipInfo {
  targetEntity: string;
  direction: "in" | "out";
  relationship: string;
  /**
   * The JSON:API relationship name: the descriptor's `dtoKey` when declared, else its key. The
   * serialiser emits the relationship under this name and a web model reads it under it, so it
   * is the segment a route uses.
   */
  fieldName: string;
  /**
   * Polymorphic relationships only: the distinct labels of `polymorphic.candidates`, the targets the
   * API compiles a path against. More than one makes the name a clash (see `mergeLabelEdges`).
   */
  targetLabels?: string[];
}

export interface EntityInfo {
  name: string;
  labelName: string;
  relationships: RelationshipInfo[];
  /** The descriptors the entity was read from, as `file#exportName`. More than one when a label repeats. */
  sources?: string[];
  /** The descriptor declares `isProjection: true`: another view of a label owned by a different descriptor. */
  isProjection?: boolean;
  /** Projections of the label left out because an owning descriptor was found, as `file#exportName`. */
  ignoredProjections?: string[];
  /** Position of the scanned folder the descriptor came from, in the order given (0 when absent). */
  folderIndex?: number;
}

export interface ScanResult {
  entities: EntityInfo[];
  /** Files that threw when loaded, with the error message. */
  loadFailures: Array<{ file: string; error: string }>;
  /** One line per JSON:API name of a label that stands for different edges; the name is left out. */
  clashes: string[];
  /** One line per name dropped because another projection names the same edge first. */
  notes: string[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** "The same edge": same Cypher relationship type, same direction, same target label. */
function edgeKey(rel: RelationshipInfo): string {
  return `${rel.relationship} ${rel.direction} ${rel.targetEntity}`;
}

function sourceOf(entity: EntityInfo): string {
  return entity.sources?.join(", ") ?? entity.name;
}

/**
 * One entity per label. The result does not depend on the order of `entities`, so it does not depend
 * on the order the filesystem lists files in.
 *
 * Every name is the JSON:API relationship name (the descriptor's `dtoKey` when declared, else its key):
 * the name the serialiser emits and the web check of nextjs-jsonapi looks up first in the record's
 * JSON:API `relationships` (model getters are its second try only), so it is the segment a route uses.
 *
 * Which descriptors count:
 * - an owning descriptor beats a projection (`isProjection: true`) whatever folder either is in: a record
 *   of the module is served through the owner, and a projection may send one name to another entity
 *   (a portal `owner` to PortalUser). The projections left out are listed in `ignoredProjections`;
 * - every owner of a label counts, from every folder: the same rule the API applies when it compiles
 *   a path, so CI fails on the paths the API cannot compile;
 * - a label with projections only merges them and stays a projection.
 *
 * Merging, for every label, a single descriptor included (`mergeLabelEdges`, shared with the API):
 * - one name that stands for different edges (relationship type, direction or target differ) is a clash:
 *   it is reported in `clashes` and left out, nothing is thrown;
 * - one edge under different names: owners keep every name (each owner's serialiser emits its own);
 *   between projections, the name of the first source in sorted order is kept and the others are
 *   dropped with a line in `notes`.
 */
export function mergeEntitiesByLabel(entities: EntityInfo[]): { entities: EntityInfo[]; clashes: string[]; notes: string[] } {
  const byLabel = new Map<string, EntityInfo[]>();
  for (const entity of entities) {
    const group = byLabel.get(entity.labelName) ?? [];
    group.push(entity);
    byLabel.set(entity.labelName, group);
  }

  const merged: EntityInfo[] = [];
  const clashes: string[] = [];
  const notes: string[] = [];
  for (const [labelName, all] of byLabel) {
    const owners = all.filter((entity) => !entity.isProjection);
    const group = owners.length ? owners : all;
    const projectionsOnly = owners.length === 0;
    const ignored = all
      .filter((entity) => entity.isProjection && !group.includes(entity))
      .flatMap((e) => e.sources ?? [e.name]);
    const ignoredProjections = ignored.length ? { ignoredProjections: ignored.sort(compareStrings) } : {};

    const result = mergeLabelEdges(
      labelName,
      group.map((entity) => ({
        source: sourceOf(entity),
        edges: entity.relationships.map((rel) => ({
          fieldName: rel.fieldName,
          relationship: rel.relationship,
          direction: rel.direction,
          targetLabels: rel.targetLabels ?? [rel.targetEntity],
        })),
      })),
    );
    clashes.push(...result.clashes);

    const kept = new Map<string, { rel: RelationshipInfo; sources: string[] }>();
    for (const [fieldName, edge] of result.edges) {
      kept.set(fieldName, {
        rel: { targetEntity: edge.targetLabels[0], direction: edge.direction, relationship: edge.relationship, fieldName },
        sources: edge.sources,
      });
    }

    if (projectionsOnly && group.length > 1) {
      const namesByEdge = new Map<string, string[]>();
      for (const [fieldName, { rel }] of kept) {
        namesByEdge.set(edgeKey(rel), [...(namesByEdge.get(edgeKey(rel)) ?? []), fieldName]);
      }
      for (const names of namesByEdge.values()) {
        if (names.length < 2) continue;
        const firstSource = names.flatMap((name) => kept.get(name)!.sources).sort(compareStrings)[0];
        const winners = names.filter((name) => kept.get(name)!.sources.includes(firstSource));
        for (const name of names) {
          if (winners.includes(name)) continue;
          const dropped = kept.get(name)!;
          notes.push(
            `  ${labelName}.${name} (${[...dropped.sources].sort(compareStrings).join(", ")}) dropped: ` +
              `same edge as ${labelName}.${winners.join("/")} (${firstSource})`,
          );
          kept.delete(name);
        }
      }
    }

    const relationships = [...kept].map(([fieldName, { rel }]) => ({ ...rel, fieldName }));
    const folderIndex = Math.min(...group.map((entity) => entity.folderIndex ?? 0));
    if (group.length === 1) {
      merged.push({ ...group[0], relationships, ...ignoredProjections });
      continue;
    }
    relationships.sort((a, b) => compareStrings(a.fieldName, b.fieldName));
    const sources = group.flatMap((entity) => entity.sources ?? [entity.name]).sort(compareStrings);
    merged.push({
      name: labelName,
      labelName,
      relationships,
      sources,
      ...(projectionsOnly ? { isProjection: true } : {}),
      ...ignoredProjections,
      folderIndex,
    });
  }

  return {
    entities: merged.sort((a, b) => compareStrings(a.labelName, b.labelName)),
    clashes: clashes.sort(compareStrings),
    notes: notes.sort(compareStrings),
  };
}

/**
 * Scans several folders of compiled descriptors as one set: every folder is scanned first, each
 * descriptor tagged with its folder's position, and all are merged after (see mergeEntitiesByLabel:
 * every owner of a label counts, whatever its folder, and a name they disagree on is a clash). A file that throws when loaded is reported in `loadFailures` and the scan
 * goes on. A folder that does not exist throws.
 */
export function scanDescriptorFolders(dirs: string[], skipEntities: string[]): ScanResult {
  const entities: EntityInfo[] = [];
  const loadFailures: Array<{ file: string; error: string }> = [];
  // An index file re-exports the descriptor object of another file: count each object once.
  const seen = new Set<unknown>();

  dirs.forEach((dir, folderIndex) => {
    if (!fs.existsSync(dir)) throw new Error(`Folder not found: ${dir}`);
    entities.push(...scanDescriptors(dir, folderIndex, skipEntities, seen, loadFailures));
  });

  return { ...mergeEntitiesByLabel(entities), loadFailures };
}

function scanDescriptors(
  dir: string,
  folderIndex: number,
  skipEntities: string[],
  seen: Set<unknown>,
  loadFailures: Array<{ file: string; error: string }>,
): EntityInfo[] {
  const entities: EntityInfo[] = [];
  const files = getAllFiles(dir, ".js").sort();

  for (const file of files) {
    let mod: any;
    try {
      mod = require(path.resolve(file));
    } catch (error) {
      loadFailures.push({ file, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const exportName of Object.keys(mod ?? {})) {
      const exported = mod[exportName];
      if (exported?.model?.labelName && exported?.relationships) {
        if (seen.has(exported)) continue;
        seen.add(exported);
        const labelName = exported.model.labelName;
        if (skipEntities.includes(labelName)) continue;

        const relationships: RelationshipInfo[] = [];
        for (const [key, rel] of Object.entries(exported.relationships)) {
          const r = rel as any;
          const fields = {
            direction: r?.direction ?? "out",
            relationship: r?.relationship ?? key.toUpperCase(),
            fieldName: typeof r?.dtoKey === "string" && r.dtoKey ? r.dtoKey : key,
          };
          if (Array.isArray(r?.polymorphic?.candidates)) {
            // The API compiles a polymorphic relationship against its candidates' labels, not `model`
            // (compile-path.ts): read the same labels so CI reports the clash the API cannot compile.
            const targetLabels = [
              ...new Set<string>(r.polymorphic.candidates.map((candidate: any) => candidate?.labelName).filter(Boolean)),
            ];
            if (targetLabels.length) relationships.push({ targetEntity: targetLabels[0], ...fields, targetLabels });
          } else if (r?.model?.labelName) {
            relationships.push({ targetEntity: r.model.labelName, ...fields });
          }
        }

        const source = `${path.relative(dir, file)}#${exportName}`;
        const isProjection = exported.isProjection === true;
        entities.push({ name: labelName, labelName, relationships, sources: [source], isProjection, folderIndex });
      }
    }
  }

  return entities;
}

/**
 * Every `ext` file under `dir`, test code left out: `__tests__` folders and `*.spec` / `*.test`
 * files never hold a descriptor, and the compiled ones (mocks, harnesses) only load inside Vitest,
 * so loading them would report a failure that fails `--check` in every app.
 */
function getAllFiles(dir: string, ext: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...getAllFiles(fullPath, ext));
    } else if (entry.name.endsWith(ext) && !entry.name.endsWith(`.spec${ext}`) && !entry.name.endsWith(`.test${ext}`)) {
      results.push(fullPath);
    }
  }
  return results;
}

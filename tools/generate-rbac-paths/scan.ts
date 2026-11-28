import * as fs from "fs";
import * as path from "path";

export interface RelationshipInfo {
  targetEntity: string;
  direction: "in" | "out";
  relationship: string;
  fieldName: string;
}

export interface EntityInfo {
  name: string;
  labelName: string;
  relationships: RelationshipInfo[];
}

/**
 * Scans several folders of compiled descriptors as one set, in the order given.
 * Inside one folder every descriptor is collected (a repeated label resolves
 * last-wins later, in buildGraph). Across folders, a label already found in an
 * earlier folder is skipped. A folder that does not exist throws.
 */
export function scanDescriptorFolders(dirs: string[], skipEntities: string[]): EntityInfo[] {
  const entities: EntityInfo[] = [];
  const seenLabels = new Set<string>();

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) throw new Error(`Folder not found: ${dir}`);

    const found = scanDescriptors(dir, skipEntities).filter((entity) => !seenLabels.has(entity.labelName));
    for (const entity of found) entities.push(entity);
    for (const entity of found) seenLabels.add(entity.labelName);
  }

  return entities;
}

function scanDescriptors(dir: string, skipEntities: string[]): EntityInfo[] {
  const entities: EntityInfo[] = [];
  const files = getAllFiles(dir, ".js");

  for (const file of files) {
    try {
      const mod = require(path.resolve(file));
      for (const exportName of Object.keys(mod)) {
        const exported = mod[exportName];
        if (exported?.model?.labelName && exported?.relationships) {
          const labelName = exported.model.labelName;
          if (skipEntities.includes(labelName)) continue;

          const relationships: RelationshipInfo[] = [];
          for (const [key, rel] of Object.entries(exported.relationships)) {
            const r = rel as any;
            if (r?.model?.labelName) {
              relationships.push({
                targetEntity: r.model.labelName,
                direction: r.direction ?? "out",
                relationship: r.relationship ?? key.toUpperCase(),
                fieldName: key,
              });
            }
          }

          entities.push({ name: labelName, labelName, relationships });
        }
      }
    } catch {
      // Skip files that can't be loaded
    }
  }

  return entities;
}

function getAllFiles(dir: string, ext: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...getAllFiles(fullPath, ext));
    } else if (entry.name.endsWith(ext)) {
      results.push(fullPath);
    }
  }
  return results;
}

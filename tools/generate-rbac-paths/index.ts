#!/usr/bin/env node
import { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import {
  appendLibraryFolder,
  buildModuleUserPaths,
  checkModuleIdMap,
  DEFAULT_MAX_DEPTH,
  findDroppedPaths,
  libraryFoundationsDir,
  ModuleUserPaths,
  parseModuleUserPathsFile,
  renderModuleUserPathsFile,
} from "./paths";
import { findUnknownPermissionPaths, PermissionMatrix } from "./permissions-check";
import { scanDescriptorFolders } from "./scan";

const DEFAULT_SKIP_ENTITIES = [
  "Entity",
  "Auth",
  "AuthCode",
  "Push",
  "S3",
  "OneTimeToken",
  "Configuration",
  "Module",
  "Feature",
  "Role",
  "Company",
  "Audit",
  "Notification",
  "Webhook",
];

const program = new Command();

program
  .name("generate-rbac-paths")
  .description(
    "Generate the MODULE_USER_PATHS map: for each module, every route from its entity to a User " +
      "(forward relationships only, each named as JSON:API sends it: its dtoKey, else its key; " +
      "no entity twice in one route), shortest first.",
  )
  .option(
    "--dir <path>",
    "Directory of compiled descriptors (repeat for several; the library's own dist/foundations is always added last)",
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .option("--output <path>", "Output file path", "src/features/rbac/module-relationships.map.ts")
  .option("--skip <names>", "Comma-separated entity names to skip", "")
  .option("--max-depth <n>", "Longest route followed, in relationship hops", String(DEFAULT_MAX_DEPTH))
  .option("--module-id-map <path>", "Path to labelName→UUID JSON map (required for UUID-keyed output)", "")
  .option(
    "--permissions <file>",
    "Compiled permissions.js of the app: every scoped path of its `rbac` export must be `id` or a generated path",
    "",
  )
  .option(
    "--check",
    "Write nothing; exit 1 on a descriptor that fails to load, a name clash, an unknown permission path, " +
      "an unscanned id-map label, a dropped path or unmatched old key, or an out-of-date output file",
    false,
  )
  .option(
    "--allow-dropped-paths",
    "Write even when a path present in the current output file would disappear (the dropped paths are printed)",
    false,
  )
  .parse();

function printPerModule(perModule: Record<string, string[]>, labelById: Map<string, string>): void {
  for (const [moduleId, paths] of Object.entries(perModule)) {
    const label = labelById.get(moduleId);
    console.error(label ? `  ${label} (${moduleId}):` : `  ${moduleId}:`);
    for (const p of paths) console.error(`    - ${p}`);
  }
}

function printUnmatched(unmatchedKeys: Record<string, string[]>): void {
  for (const [key, paths] of Object.entries(unmatchedKeys)) {
    console.error(`  ${key} (old key not matched to a module):`);
    for (const p of paths) console.error(`    - ${p}`);
  }
}

function countPaths(perModule: Record<string, string[]>): number {
  return Object.values(perModule).reduce((n, paths) => n + paths.length, 0);
}

async function main() {
  const options = program.opts();
  const dirs = appendLibraryFolder(options.dir.length ? options.dir : ["dist/features"], libraryFoundationsDir());
  const output = options.output as string;
  const maxDepth = parseInt(options.maxDepth as string, 10);
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    console.error(`--max-depth must be a positive integer, got "${options.maxDepth}"`);
    process.exit(1);
  }
  const check = options.check === true;
  const allowDroppedPaths = options.allowDroppedPaths === true;
  const extraSkip = (options.skip as string)
    .split(",")
    .map((s: string) => s.trim())
    .filter(Boolean);
  const skipEntities = [...DEFAULT_SKIP_ENTITIES, ...extraSkip];

  const moduleIdMapPath: string = options.moduleIdMap as string;
  if (!moduleIdMapPath) {
    console.error("--module-id-map is required. See apps/api/scripts/build-module-id-map.ts.");
    process.exit(1);
  }
  const moduleIdMap: Record<string, string> = JSON.parse(fs.readFileSync(moduleIdMapPath, "utf8"));

  console.info("\nRBAC Path Generation CLI");
  console.info("========================\n");
  console.info(`Scanning: ${dirs.join(", ")}`);
  console.info(`Output: ${output}`);
  console.info(`Max depth: ${maxDepth}`);
  console.info(`Module id map: ${moduleIdMapPath}`);
  console.info(`Skip entities: ${skipEntities.join(", ")}\n`);

  let matrix: PermissionMatrix | null = null;
  const permissionsPath = options.permissions as string;
  if (permissionsPath) {
    matrix = require(path.resolve(permissionsPath)).rbac ?? null;
    if (!matrix) {
      console.error(`no \`rbac\` export in ${permissionsPath}`);
      process.exit(1);
    }
  }

  const { entities, loadFailures, clashes, notes } = scanDescriptorFolders(dirs, skipEntities);
  console.info(`Found ${entities.length} entities\n`);

  if (loadFailures.length) {
    console.error(`${loadFailures.length} descriptor file(s) failed to load and were not scanned:`);
    for (const failure of loadFailures) console.error(`  ${failure.file}: ${failure.error}`);
    console.error("");
  }

  if (clashes.length) {
    console.error(`${clashes.length} relationship name(s) stand for different edges of one label and were left out:`);
    for (const clash of clashes) console.error(clash);
    console.error("");
  }

  if (notes.length) {
    console.info(`Note: names dropped because another projection of the label names the same edge first:`);
    for (const note of notes) console.info(note);
    console.info("");
  }

  const mergedLabels = entities.filter((entity) => (entity.sources?.length ?? 0) > 1);
  if (mergedLabels.length) {
    console.info(`Note: ${mergedLabels.length} label(s) have several descriptors; their relationships were merged:`);
    for (const entity of mergedLabels) console.info(`  ${entity.labelName}: ${entity.sources!.join(", ")}`);
    console.info("");
  }

  const withProjections = entities.filter((entity) => entity.ignoredProjections?.length);
  if (withProjections.length) {
    console.info(`Note: projections (isProjection: true) left out, their label's owning descriptor is used:`);
    for (const entity of withProjections) {
      console.info(`  ${entity.labelName}: ${entity.ignoredProjections!.join(", ")}`);
    }
    console.info("");
  }

  const idMapCheck = checkModuleIdMap(entities, moduleIdMap, skipEntities, check);
  if (idMapCheck.unscanned.length) {
    console.warn(
      `Warning: ${idMapCheck.unscanned.length} label(s) of ${moduleIdMapPath} were not found in any scanned ` +
        `descriptor, so their modules get no path. Library labels need the library's descriptors as another --dir.`,
    );
    for (const label of idMapCheck.unscanned) console.warn(`  - ${label} (${moduleIdMap[label]})`);
    console.warn("");
  }

  const finalMap = buildModuleUserPaths(entities, moduleIdMap, maxDepth);
  const labelById = new Map<string, string>(Object.entries(moduleIdMap).map(([label, id]) => [id, label]));
  for (const [moduleId, paths] of Object.entries(finalMap)) {
    if (paths.length > 0) console.info(`  ${labelById.get(moduleId)}: ${paths.length} path(s)`);
  }

  const unknownPaths = matrix ? findUnknownPermissionPaths(matrix, finalMap) : {};
  const unknownCount = countPaths(unknownPaths);
  if (unknownCount > 0) {
    console.error(`\n${unknownCount} scoped path(s) in ${permissionsPath} are neither "id" nor a generated path:`);
    printPerModule(unknownPaths, labelById);
  }

  // Regression guard: a regeneration must not silently drop a path the current file holds,
  // since permissions.ts may scope a grant by it.
  const previous: ModuleUserPaths | null = fs.existsSync(output)
    ? parseModuleUserPathsFile(fs.readFileSync(output, "utf-8"), output)
    : null;
  const { dropped, unmatchedKeys } = previous
    ? findDroppedPaths(previous, finalMap, moduleIdMap)
    : { dropped: {}, unmatchedKeys: {} };
  const droppedCount = countPaths(dropped);
  const unmatchedCount = countPaths(unmatchedKeys);

  if (droppedCount > 0) {
    console.error(`\n${droppedCount} path(s) in ${output} are not produced any more:`);
    printPerModule(dropped, labelById);
  }
  if (unmatchedCount > 0) {
    console.error(
      `\n${unmatchedCount} path(s) in ${output} sit under an old key not matched to a module of ${moduleIdMapPath} ` +
        `(by module id or by label name), so they would be lost:`,
    );
    printUnmatched(unmatchedKeys);
  }
  if (droppedCount > 0 || unmatchedCount > 0) {
    if (check || !allowDroppedPaths) {
      const why =
        unmatchedCount > 0
          ? `An old key not matched to a module blocks the write too: its paths cannot be compared with any ` +
            `module of the new map, so a permission scoped by them may no longer resolve. `
          : "";
      console.error(
        `\nNothing written. ${why}If dropping them is intended, rerun with --allow-dropped-paths ` +
          `and update every permission that uses them.\n`,
      );
      process.exit(1);
    }
  }

  if (check) {
    const failures: string[] = [];
    if (loadFailures.length) failures.push(`${loadFailures.length} descriptor file(s) failed to load`);
    if (clashes.length) failures.push(`${clashes.length} relationship name clash(es)`);
    if (unknownCount) failures.push(`${unknownCount} unknown permission path(s)`);
    if (failures.length) {
      console.error(`\n--check: ${failures.join(", ")} (listed above)\n`);
      process.exit(1);
    }
    if (idMapCheck.fail) {
      console.error(
        `\n--check: ${idMapCheck.unscanned.length} label(s) of the module id map were not scanned (listed above)\n`,
      );
      process.exit(1);
    }
    if (!previous || JSON.stringify(previous) !== JSON.stringify(finalMap)) {
      console.error(`\n${output} is out of date: run pnpm generate:rbac-paths\n`);
      process.exit(1);
    }
    console.info(`\n${output} is up to date\n`);
    return;
  }

  const content = renderModuleUserPathsFile(finalMap);

  const outputDir = path.dirname(output);
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }
  fs.writeFileSync(output, content, "utf-8");

  const total = Object.values(finalMap).reduce((n, paths) => n + paths.length, 0);
  console.info(`\nGenerated ${output} with ${Object.keys(finalMap).length} module entries and ${total} paths\n`);
}

main().catch((error) => {
  console.error("\nGeneration failed:", error.message);
  if (process.env.DEBUG) {
    console.error(error.stack);
  }
  process.exit(1);
});

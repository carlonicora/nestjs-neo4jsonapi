#!/usr/bin/env node
import { Command } from "commander";
import * as fs from "fs";
import * as path from "path";
import {
  buildModuleUserPaths,
  DEFAULT_MAX_DEPTH,
  findDroppedPaths,
  ModuleUserPaths,
  parseModuleUserPathsFile,
  renderModuleUserPathsFile,
} from "./paths";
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
      "(forward relationship keys only, no entity twice in one route), shortest first.",
  )
  .option(
    "--dir <path>",
    "Directory of compiled descriptors (repeat for several)",
    (value: string, previous: string[]) => [...previous, value],
    [],
  )
  .option("--output <path>", "Output file path", "src/features/rbac/module-relationships.map.ts")
  .option("--skip <names>", "Comma-separated entity names to skip", "")
  .option("--max-depth <n>", "Longest route followed, in relationship hops", String(DEFAULT_MAX_DEPTH))
  .option("--module-id-map <path>", "Path to labelName→UUID JSON map (required for UUID-keyed output)", "")
  .option("--check", "Write nothing; exit 1 when the output file is out of date or a path would be dropped", false)
  .option(
    "--allow-dropped-paths",
    "Write even when a path present in the current output file would disappear (the dropped paths are printed)",
    false,
  )
  .parse();

function printDropped(dropped: Record<string, string[]>, labelById: Map<string, string>): void {
  for (const [moduleId, paths] of Object.entries(dropped)) {
    console.error(`  ${labelById.get(moduleId) ?? "?"} (${moduleId}):`);
    for (const p of paths) console.error(`    - ${p}`);
  }
}

async function main() {
  const options = program.opts();
  const dirs: string[] = options.dir.length ? options.dir : ["dist/features"];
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

  const entities = scanDescriptorFolders(dirs, skipEntities);
  console.info(`Found ${entities.length} entities\n`);

  const finalMap = buildModuleUserPaths(entities, moduleIdMap, maxDepth);
  const labelById = new Map<string, string>(Object.entries(moduleIdMap).map(([label, id]) => [id, label]));
  for (const [moduleId, paths] of Object.entries(finalMap)) {
    if (paths.length > 0) console.info(`  ${labelById.get(moduleId)}: ${paths.length} path(s)`);
  }

  // Regression guard: a regeneration must not silently drop a path the current file holds,
  // since permissions.ts may scope a grant by it.
  const previous: ModuleUserPaths | null = fs.existsSync(output)
    ? parseModuleUserPathsFile(fs.readFileSync(output, "utf-8"))
    : null;
  const dropped = previous ? findDroppedPaths(previous, finalMap) : {};
  const droppedCount = Object.values(dropped).reduce((n, paths) => n + paths.length, 0);

  if (droppedCount > 0) {
    console.error(`\n${droppedCount} path(s) in ${output} are not produced any more:`);
    printDropped(dropped, labelById);
    if (check || !allowDroppedPaths) {
      console.error(
        `\nNothing written. If dropping them is intended, rerun with --allow-dropped-paths ` +
          `and update every permission that uses them.\n`,
      );
      process.exit(1);
    }
  }

  if (check) {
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

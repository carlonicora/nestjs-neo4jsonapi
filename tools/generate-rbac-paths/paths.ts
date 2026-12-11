import * as path from "path";
import type * as TypeScript from "typescript";
import { EntityInfo, mergeEntitiesByLabel } from "./scan";

/** One step a route can take from an entity: the field name and the entity it lands on. */
export interface GraphEdge {
  fieldName: string;
  targetEntity: string;
}

export type ModuleUserPaths = Record<string, readonly string[]>;

/**
 * The longest route, in relationship hops, the generator follows by default.
 * Every route in a map generated with this value has at most this many dotted segments.
 */
export const DEFAULT_MAX_DEPTH = 4;

/**
 * Builds the traversal graph: every forward relationship of every entity, under its JSON:API name
 * (`dtoKey` when declared, else the key). The descriptors of a repeated label are merged
 * (see mergeEntitiesByLabel), so the graph does not depend on the order of `entities`; a clashing
 * name is left out.
 *
 * JSON:API names only. The serialiser emits each relationship under that name, and the web check of
 * nextjs-jsonapi resolves a route segment against the record's JSON:API `relationships` by that name
 * first (following linkage through `included`), with the model's getters as a second try only. A
 * `reverse:` name is declared for the chatbot's graph catalogue only: the serialiser never emits it,
 * so a route through one could never match a record.
 */
export function buildGraph(entities: EntityInfo[]): Map<string, GraphEdge[]> {
  const graph = new Map<string, GraphEdge[]>();
  for (const entity of mergeEntitiesByLabel(entities).entities) {
    graph.set(
      entity.labelName,
      entity.relationships.map((rel) => ({ fieldName: rel.fieldName, targetEntity: rel.targetEntity })),
    );
  }
  return graph;
}

/** Shorter routes first, then plain string order: the same graph always yields the same list. */
export function compareRoutes(a: string, b: string): number {
  const byLength = a.split(".").length - b.split(".").length;
  if (byLength !== 0) return byLength;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Every simple route from `startEntity` to a User of at most `maxDepth` hops, as dotted
 * field names. A route never visits the same entity twice, and ends at the first User it
 * reaches. Adding an entity or a relationship can only add routes, never remove one.
 */
export function enumerateUserPaths(graph: Map<string, GraphEdge[]>, startEntity: string, maxDepth: number): string[] {
  if (startEntity === "User") return [];

  const routes = new Set<string>();
  const onRoute = new Set<string>([startEntity]);

  const walk = (entity: string, route: string[]): void => {
    if (route.length >= maxDepth) return;
    for (const edge of graph.get(entity) ?? []) {
      const next = [...route, edge.fieldName];
      if (edge.targetEntity === "User") {
        routes.add(next.join("."));
        continue;
      }
      if (onRoute.has(edge.targetEntity)) continue;
      onRoute.add(edge.targetEntity);
      walk(edge.targetEntity, next);
      onRoute.delete(edge.targetEntity);
    }
  };

  walk(startEntity, []);
  return [...routes].sort(compareRoutes);
}

function normaliseModuleName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, "");
}

/**
 * Routes present in `previous` that `next` no longer has.
 *
 * A key of `previous` is matched to a module when it is a key of `next`, a module id of `moduleIdMap`
 * (label → id), or a label of `moduleIdMap` by name, lower-cased and without spaces (so an app moving
 * from a name-keyed map, `opportunity: [...]` or `[ModuleId.Opportunity]: [...]`, to the id-keyed one
 * is compared per module). The routes of a matched key that `next` lacks are in `dropped`, per module
 * id. A key that matches no module is in `unmatchedKeys` with all its routes.
 */
export function findDroppedPaths(
  previous: ModuleUserPaths,
  next: ModuleUserPaths,
  moduleIdMap: Record<string, string> = {},
): { dropped: Record<string, string[]>; unmatchedKeys: Record<string, string[]> } {
  const idByName = new Map<string, string>();
  for (const [label, id] of Object.entries(moduleIdMap)) idByName.set(normaliseModuleName(label), id);
  const ids = new Set(Object.values(moduleIdMap));

  const previousById: Record<string, string[]> = {};
  const unmatchedKeys: Record<string, string[]> = {};
  for (const [key, paths] of Object.entries(previous)) {
    const id = key in next || ids.has(key) ? key : idByName.get(normaliseModuleName(key));
    if (id === undefined) {
      if (paths.length) unmatchedKeys[key] = [...paths];
      continue;
    }
    previousById[id] = [...new Set([...(previousById[id] ?? []), ...paths])];
  }

  const dropped: Record<string, string[]> = {};
  for (const [moduleId, paths] of Object.entries(previousById)) {
    const kept = new Set(next[moduleId] ?? []);
    const missing = paths.filter((p) => !kept.has(p));
    if (missing.length) dropped[moduleId] = missing;
  }
  return { dropped, unmatchedKeys };
}

export function renderModuleUserPathsFile(map: ModuleUserPaths): string {
  return (
    `// Auto-generated by generate-rbac-paths CLI tool\n` +
    `// Do not edit manually - regenerate with: pnpm generate:rbac-paths\n\n` +
    `export const MODULE_USER_PATHS = ${JSON.stringify(map, null, 2)} as const;\n\n` +
    `export type ModuleUserPathsType = typeof MODULE_USER_PATHS;\n`
  );
}

const EXPECTED_SHAPE =
  'export const MODULE_USER_PATHS = { key: ["path", ...], ... } as const; ' +
  "or export const MODULE_USER_PATHS: Record<string, string[]> = { ... }; " +
  "with keys written as identifiers, quoted strings or [Enum.Member]";

/**
 * Reads the map out of the current output file with the TypeScript compiler API: one this tool wrote
 * (`= { ... } as const`, also after prettier reformatted it) or a hand-written one (a type annotation,
 * `as const`, `satisfies`, comments, any quoting). Keys may be identifiers, quoted strings or computed
 * `[ModuleId.X]` (read as `X`). Throws, naming the file, the line and the expected shape, when the
 * declaration cannot be read. `typescript` is an optional peer dependency, loaded only here.
 */
export function parseModuleUserPathsFile(content: string, fileName = "MODULE_USER_PATHS file"): ModuleUserPaths {
  let ts: typeof TypeScript;
  try {
    ts = require("typescript");
  } catch {
    throw new Error(`generate-rbac-paths needs the typescript package to read ${fileName}`);
  }

  const source = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (pos: number): number => source.getLineAndCharacterOfPosition(pos).line + 1;
  const fail = (what: string, node: TypeScript.Node): never => {
    throw new Error(
      `${fileName}: MODULE_USER_PATHS ${what} at line ${lineOf(node.getStart(source))}. Expected: ${EXPECTED_SHAPE}`,
    );
  };

  const diagnostics: TypeScript.DiagnosticWithLocation[] = (source as any).parseDiagnostics ?? [];
  if (diagnostics.length) {
    const first = diagnostics[0];
    throw new Error(
      `${fileName}: syntax error at line ${lineOf(first.start)}: ` +
        `${ts.flattenDiagnosticMessageText(first.messageText, " ")}`,
    );
  }

  let declaration: TypeScript.VariableDeclaration | undefined;
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    declaration = statement.declarationList.declarations.find(
      (d) => ts.isIdentifier(d.name) && d.name.text === "MODULE_USER_PATHS",
    );
    if (declaration) break;
  }
  if (!declaration) throw new Error(`${fileName}: no MODULE_USER_PATHS literal found. Expected: ${EXPECTED_SHAPE}`);

  const unwrap = (node: TypeScript.Expression): TypeScript.Expression => {
    while (
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isTypeAssertionExpression(node)
    ) {
      node = node.expression;
    }
    return node;
  };
  const stringOf = (node: TypeScript.Node): string | undefined =>
    ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)
      ? node.text
      : undefined;

  if (!declaration.initializer) fail("has no value", declaration);
  const literal = unwrap(declaration.initializer!);
  if (!ts.isObjectLiteralExpression(literal)) fail("is not an object literal", literal);

  const map: Record<string, string[]> = {};
  for (const property of (literal as TypeScript.ObjectLiteralExpression).properties) {
    if (!ts.isPropertyAssignment(property)) fail("has an entry that is not `key: [...]`", property);
    const { name, initializer } = property as TypeScript.PropertyAssignment;

    let key: string | undefined;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) key = name.text;
    else if (ts.isComputedPropertyName(name)) {
      const expression = name.expression;
      key = ts.isPropertyAccessExpression(expression) ? expression.name.text : stringOf(expression);
    } else key = stringOf(name);
    if (key === undefined) fail("has a key that is not an identifier, a quoted string or [Enum.Member]", name);

    const list = unwrap(initializer);
    if (!ts.isArrayLiteralExpression(list)) fail(`["${key}"] is not a list of strings`, initializer);
    const paths: string[] = [];
    for (const element of (list as TypeScript.ArrayLiteralExpression).elements) {
      const value = stringOf(element);
      if (value === undefined) fail(`["${key}"] is not a list of strings`, element);
      paths.push(value!);
    }
    map[key!] = paths;
  }
  return map;
}

/** The library's own compiled `dist/foundations`, resolved from this file (`dist/tools/generate-rbac-paths`). */
export function libraryFoundationsDir(): string {
  return path.resolve(__dirname, "../../foundations");
}

/** `dirs` with `libraryDir` appended last, unless one of `dirs` is already the same path. */
export function appendLibraryFolder(dirs: string[], libraryDir: string): string[] {
  const target = path.resolve(libraryDir);
  return dirs.some((dir) => path.resolve(dir) === target) ? [...dirs] : [...dirs, libraryDir];
}

/**
 * Compares the module id map with what was scanned: every label of the map that no scanned
 * descriptor has (a label on the skip list is skipped on purpose and not reported). Those
 * modules get an empty list. `fail` is true under --check when there is any.
 */
export function checkModuleIdMap(
  entities: EntityInfo[],
  moduleIdMap: Record<string, string>,
  skipEntities: string[],
  check: boolean,
): { unscanned: string[]; fail: boolean } {
  const labels = new Set(entities.map((entity) => entity.labelName));
  const skipped = new Set(skipEntities);
  const unscanned = Object.keys(moduleIdMap).filter((label) => !labels.has(label) && !skipped.has(label));
  return { unscanned, fail: check && unscanned.length > 0 };
}

/**
 * The whole map, keyed by module id: one entry per module in `moduleIdMap` (label → id),
 * in that order, empty when the module's entity was not scanned or reaches no User.
 */
export function buildModuleUserPaths(
  entities: EntityInfo[],
  moduleIdMap: Record<string, string>,
  maxDepth: number,
): ModuleUserPaths {
  const graph = buildGraph(entities);
  const labels = new Set(entities.map((entity) => entity.labelName));
  const map: Record<string, string[]> = {};
  for (const [labelName, moduleId] of Object.entries(moduleIdMap)) {
    map[moduleId] = labels.has(labelName) ? enumerateUserPaths(graph, labelName, maxDepth) : [];
  }
  return map;
}

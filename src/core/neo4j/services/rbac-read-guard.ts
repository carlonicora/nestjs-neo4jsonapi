import {
  RBAC_EXEMPT_PATTERN,
  RBAC_LINKED_MARKER,
  RBAC_MARKER_PATTERN,
} from "../../../foundations/rbac/access/rbac-access.constants";

const CLAUSE_KEYWORD = /\b(OPTIONAL\s+MATCH|MATCH|WITH|WHERE|RETURN|UNWIND|CALL|CREATE|MERGE|SET|DELETE|ORDER\s+BY)\b/i;
const CLAUSE_SPLIT = new RegExp(CLAUSE_KEYWORD.source, "gi");
const BOUND_NODE = /\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/g;
const EXISTS_OPEN = /\bEXISTS\s*\{/i;
const IGNORED_VARIABLES = new Set(["currentUser", "company"]);

/** The text with every `EXISTS { … }` block removed, nested braces included. */
function dropExistsBlocks(text: string): string {
  let result = text;
  for (let match = EXISTS_OPEN.exec(result); match; match = EXISTS_OPEN.exec(result)) {
    let depth = 0;
    let end = result.length;
    for (let index = match.index + match[0].length - 1; index < result.length; index++) {
      if (result[index] === "{") depth++;
      else if (result[index] === "}" && --depth === 0) {
        end = index + 1;
        break;
      }
    }
    result = result.slice(0, match.index) + " " + result.slice(end);
  }
  return result;
}

/**
 * Dev/test guard against reads that lost the record rule (spec §5.8).
 *
 * Looks at node patterns that bind a variable in a top-level `MATCH` (not `OPTIONAL MATCH`, not
 * inside `EXISTS { … }`, not `currentUser` or `company`, nothing after `RBAC_LINKED_MARKER`). For
 * each such label in `labelsWithReadPath`, the query must carry that exact label's marker
 * (`/*rbac:<Label>*\/` with or without a kind) or an exempt marker; otherwise it throws naming
 * the label. Off unless `nodeEnv` is `development` or `test`.
 */
export function assertRbacMarked(params: {
  query: string;
  labelsWithReadPath: ReadonlySet<string> | readonly string[];
  nodeEnv: string | undefined;
}): void {
  if (params.nodeEnv !== "development" && params.nodeEnv !== "test") return;

  const guarded = new Set(params.labelsWithReadPath);
  if (guarded.size === 0) return;
  if (RBAC_EXEMPT_PATTERN.test(params.query)) return;

  let text = dropExistsBlocks(params.query);
  const linked = text.indexOf(RBAC_LINKED_MARKER);
  if (linked >= 0) text = text.slice(0, linked);

  const read = new Set<string>();
  const parts = text.split(CLAUSE_SPLIT);
  // split with one capturing group: [before, keyword, body, keyword, body, …]
  for (let index = 1; index < parts.length; index += 2) {
    if (parts[index].toUpperCase() !== "MATCH") continue;
    for (const node of parts[index + 1].matchAll(BOUND_NODE)) {
      const [, variable, label] = node;
      if (!IGNORED_VARIABLES.has(variable) && guarded.has(label)) read.add(label);
    }
  }
  if (read.size === 0) return;

  const marked = new Set<string>();
  for (const marker of params.query.matchAll(RBAC_MARKER_PATTERN)) marked.add(marker[1]);

  for (const label of read) {
    if (!marked.has(label)) throw new Error(`rbac: unmarked read of ${label}`);
  }
}

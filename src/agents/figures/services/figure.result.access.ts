import type { ToolCallRecord } from "../../graph/tools/tool.factory";
import type { FigureGroup, FigureResult, FigureWarningCount } from "../interfaces/figure.interface";
import type {
  JsonApiListDocument,
  JsonApiResourceObject,
  JsonApiSingleDocument,
} from "../../../core/jsonapi/interfaces/jsonapi.document.interface";
import { assistantMessageMeta } from "../../../foundations/assistant-message/entities/assistant-message.meta";
import { readingText, toToolOutput } from "./figure.reading";

/** Answers whether the reader holds read on a module (spec C14). */
export type FigureModuleAllows = (moduleId: string) => boolean | Promise<boolean>;

/** One answer per module id for the length of one call: the resolver is asked once per module. */
function memoise(allows: FigureModuleAllows): (moduleId: string) => Promise<boolean> {
  const answers = new Map<string, Promise<boolean>>();
  return (moduleId: string) => {
    let answer = answers.get(moduleId);
    if (!answer) {
      answer = Promise.resolve(allows(moduleId));
      answers.set(moduleId, answer);
    }
    return answer;
  };
}

function withoutKeys<V>(values: Record<string, V>, drop: Set<string>): Record<string, V> {
  const kept: Record<string, V> = {};
  for (const [key, value] of Object.entries(values)) if (!drop.has(key)) kept[key] = value;
  return kept;
}

function groupWithout(group: FigureGroup, drop: Set<string>): FigureGroup {
  return { ...group, values: withoutKeys(group.values ?? {}, drop) };
}

/**
 * The stored results the reader may still see (spec C14): a result is dropped when the reader no
 * longer holds one of its modules; a measure restricted to a module the reader no longer holds is
 * removed from the measures, totals, groups, the Other group and the rows, and a warning restricted to
 * such a module is removed from the warnings. Rows themselves stay as
 * they were saved, whatever the reader may read today.
 */
async function keptResults(json: string | undefined, allows: FigureModuleAllows): Promise<FigureResult[] | undefined> {
  if (json === undefined || json === null || json === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    // A field that is not ours to read is never served.
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;

  const may = memoise(allows);
  const kept: FigureResult[] = [];
  for (const result of parsed as FigureResult[]) {
    if (!result || typeof result !== "object") continue;
    const moduleIds = Array.isArray(result.moduleIds) ? result.moduleIds : [];
    let allowed = true;
    for (const moduleId of moduleIds) {
      if (!(await may(moduleId))) {
        allowed = false;
        break;
      }
    }
    if (!allowed) continue;

    const drop = new Set<string>();
    for (const measure of result.measures ?? []) {
      if (measure.restrictedTo && !(await may(measure.restrictedTo))) drop.add(measure.name);
    }
    // A warning tied to a module the reader no longer holds goes with the restricted measures.
    const warnings: FigureWarningCount[] = [];
    for (const warning of result.warnings ?? []) {
      if (!warning?.restrictedTo || (await may(warning.restrictedTo))) warnings.push(warning);
    }
    const warningsDropped = warnings.length !== (result.warnings ?? []).length;
    if (drop.size === 0 && !warningsDropped) {
      kept.push(result);
      continue;
    }
    if (drop.size === 0) {
      kept.push({ ...result, warnings });
      continue;
    }

    kept.push({
      ...result,
      warnings,
      measures: (result.measures ?? []).filter((measure) => !drop.has(measure.name)),
      totals: result.totals ? withoutKeys(result.totals, drop) : result.totals,
      groups: (result.groups ?? []).map((group) => groupWithout(group, drop)),
      other: result.other ? groupWithout(result.other, drop) : result.other,
      rows: (result.rows ?? []).map((row) => ({ ...row, values: withoutKeys(row.values ?? {}, drop) })),
      ...(result.currencies
        ? {
            currencies: Object.fromEntries(
              Object.entries(result.currencies).map(([code, values]) => [code, withoutKeys(values ?? {}, drop)]),
            ),
          }
        : {}),
    });
  }
  return kept;
}

/**
 * The stored `figureResults` JSON with what the reader may no longer see removed (spec C14).
 * `undefined` when there was nothing stored or nothing is left.
 */
export async function filterFigureResults(
  json: string | undefined,
  allows: FigureModuleAllows,
): Promise<string | undefined> {
  const kept = await keptResults(json, allows);
  if (!kept || kept.length === 0) return undefined;
  return JSON.stringify(kept);
}

/**
 * Rewrites the `figureResults` attribute of every assistant message in a built document, in
 * `data` and in `included` (a thread document can carry its messages there). Other resource
 * types are left alone. An attribute with nothing left is removed.
 */
export async function filterFigureResultsInDocument(
  document: JsonApiSingleDocument | JsonApiListDocument,
  allows: FigureModuleAllows,
): Promise<void> {
  if (!document) return;
  const may = memoise(allows);
  const data = document.data;
  const resources: JsonApiResourceObject[] = [
    ...(Array.isArray(data) ? data : data ? [data] : []),
    ...(document.included ?? []),
  ];
  for (const resource of resources) {
    if (resource?.type !== assistantMessageMeta.type) continue;
    const attributes = resource.attributes;
    if (!attributes || !("figureResults" in attributes)) continue;
    const filtered = await filterFigureResults(attributes.figureResults, may);
    if (filtered === undefined) delete attributes.figureResults;
    else attributes.figureResults = filtered;
  }
}

/**
 * The text added to an answer's content in the history sent with later turns (spec C23): each
 * result the reader may still see, after the drop of C14, as its reading and its totals' display
 * text. Empty when there is nothing to add.
 */
export async function figureResultsHistoryText(
  json: string | undefined,
  allows: FigureModuleAllows,
  locale: string,
): Promise<string> {
  const kept = await keptResults(json, allows);
  if (!kept || kept.length === 0) return "";

  const blocks = kept.map((result) => {
    // The same display text the model got when it asked (toToolOutput formats through
    // formatFigureValue, per-currency values included), so a follow-up reuses the same numbers.
    const output = toToolOutput(result, locale);
    const lines = [`Figure result: ${readingText(result.reading, locale)}`];
    if (output.totals) {
      const totals = (result.measures ?? [])
        .filter((measure) => output.totals![measure.name])
        .map((measure) => `${measure.label}: ${output.totals![measure.name].display}`);
      if (totals.length) lines.push(`Totals: ${totals.join("; ")}`);
    }
    return lines.join("\n");
  });
  return blocks.join("\n\n");
}

/** Stable text of a tool input, keys sorted at every level, so the same input compares equal. */
function stableInput(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableInput).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableInput((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The results to store on the answer (spec C13): every successful call that produced one, in call
 * order, the same tool input only once. Failed calls store nothing.
 */
export function collectFigureResults(toolCalls: ToolCallRecord[]): FigureResult[] {
  const seen = new Set<string>();
  const results: FigureResult[] = [];
  for (const call of toolCalls ?? []) {
    if (!call?.figure || call.error) continue;
    const key = `${call.tool}|${stableInput(call.input)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(call.figure);
  }
  return results;
}

/** The records without their figure results, for `trace` and `meta.toolCalls` (spec C27). */
export function withoutFigures<T extends ToolCallRecord>(toolCalls: T[]): T[] {
  return (toolCalls ?? []).map((call) => {
    if (!call || !("figure" in call)) return call;
    const { figure: _figure, ...rest } = call;
    return rest as T;
  });
}

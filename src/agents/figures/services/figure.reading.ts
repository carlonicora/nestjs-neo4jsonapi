import {
  FigureBound,
  FigureFormat,
  FigureLabel,
  FigureReading,
  FigureReadingBound,
  FigureResult,
  FigureToolOutput,
} from "../interfaces/figure.interface";
import { formatFigureValue } from "./figure.format";

type DisplayValue = { value: number | null; display: string };

const MONTH_SPLIT = "month";

function formatDate(date: string, locale: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(
    parsed,
  );
}

/** English singular name of each record type a thread can be bound to (spec C19); key `bi_figures.bound_types.<type>`. */
const BOUND_TYPE_LABELS: Record<string, string> = {
  accounts: "account",
  projects: "project",
  orders: "order",
  "work-orders": "work order",
};

/** The type label of a bound record type, or undefined for a type with none. */
export function boundTypeLabel(type: string): FigureLabel | undefined {
  const english = BOUND_TYPE_LABELS[type];
  return english ? { key: `bi_figures.bound_types.${type}`, label: english } : undefined;
}

/** English singular and plural name of each record type a figure reads (§6); key `bi_figures.record_counts.<type>`. */
const RECORD_COUNT_LABELS: Record<string, [string, string]> = {
  accounts: ["account", "accounts"],
  projects: ["project", "projects"],
  orders: ["order", "orders"],
  "work-orders": ["work order", "work orders"],
  technicians: ["technician", "technicians"],
  "labour-categories": ["labour category", "labour categories"],
  equipments: ["equipment", "equipment"],
  parts: ["part", "parts"],
};

/** "14 orders": how many records of a type a figure read, or undefined for a type with no label. */
export function recordCountLabel(type: string | undefined, count: number): FigureLabel | undefined {
  const names = type ? RECORD_COUNT_LABELS[type] : undefined;
  if (!names) return undefined;
  return {
    key: `bi_figures.record_counts.${type}`,
    label: `${count} ${count === 1 ? names[0] : names[1]}`,
    params: { count: String(count) },
  };
}

/** The bound record as a reading stores it: the record and its type label (C19). */
export function readingBound(bound: FigureBound): FigureReadingBound {
  const typeLabel = boundTypeLabel(bound.type);
  return { ...bound, ...(typeLabel ? { typeLabel } : {}) };
}

/** "limited to project Villa Rossi"; "limited to Villa Rossi" when the type has no label. */
export function boundReadingText(bound: FigureReadingBound): string {
  return `limited to ${bound.typeLabel ? `${bound.typeLabel.label} ` : ""}${bound.name}`;
}

/**
 * The one-line "I read this as" of a figure result (spec C11, C15): figure ·
 * measures · level · filters · splits · period · bound record. Built by code, so
 * the model and MCP clients see exactly how the question was read.
 */
export function readingText(reading: FigureReading, locale: string): string {
  const parts: string[] = [reading.figure.label];
  if (reading.measures.length) parts.push(reading.measures.map((measure) => measure.label).join(", "));
  if (reading.level) parts.push(reading.level.label);
  for (const filter of reading.filters) parts.push(`${filter.label} ${filter.value}`);
  if (reading.splits.length) parts.push(`by ${reading.splits.map((split) => split.label).join(" and ")}`);
  // A count has no period (spec C20): its reading stores empty dates.
  if (reading.period.from && reading.period.to)
    parts.push(`${formatDate(reading.period.from, locale)} – ${formatDate(reading.period.to, locale)}`);
  if (reading.bound) parts.push(boundReadingText(reading.bound));
  return parts.join(" · ");
}

/** Format of a figure-level value (a win rate): its declared `figureValueMeasures` entry, else a measure, else its name. */
function figureValueFormat(name: string, result: FigureResult): FigureFormat {
  const declared = result.figureValueMeasures?.find((candidate) => candidate.name === name);
  if (declared) return declared.format;
  const measure = result.measures.find((candidate) => candidate.name === name);
  if (measure) return measure.format;
  if (name.endsWith("_pct")) return "percent";
  if (name.endsWith("_days")) return "days";
  if (name.endsWith("_count")) return "count";
  return "number";
}

function displayValues(
  values: Record<string, number | null>,
  result: FigureResult,
  locale: string,
): Record<string, DisplayValue> {
  const out: Record<string, DisplayValue> = {};
  for (const measure of result.measures) {
    if (!(measure.name in values)) continue;
    const value = values[measure.name] ?? null;
    out[measure.name] = { value, display: displayOf(measure.name, value, measure.format, result, locale) };
  }
  return out;
}

/**
 * Display text of one total. A count over records in more than one currency
 * (spec C20) shows each currency's own value instead of one mixed number.
 */
function displayOf(name: string, value: number | null, format: FigureFormat, result: FigureResult, locale: string) {
  if (format === "money" && result.currencies && Object.keys(result.currencies).length > 1) {
    return Object.entries(result.currencies)
      .map(([currency, values]) => formatFigureValue(values[name] ?? null, format, currency, locale))
      .join("; ");
  }
  return formatFigureValue(value, format, result.currency, locale);
}

/**
 * What the model receives (spec C11, C12): the reading as one line, every value
 * raw and as display text, groups and Other, warnings and notes. Never the rows.
 */
export function toToolOutput(result: FigureResult, locale: string): FigureToolOutput {
  const figureValues: Record<string, DisplayValue & { label?: string }> = {};
  for (const [name, value] of Object.entries(result.figureValues)) {
    const declared = result.figureValueMeasures?.find((candidate) => candidate.name === name);
    figureValues[name] = {
      value,
      display: formatFigureValue(value, figureValueFormat(name, result), result.currency, locale),
      ...(declared ? { label: declared.label } : {}),
    };
  }

  // Groups cut at the cap with nothing folded into Other (a built-in or record split, C6, C8):
  // the model is told it sees only the first ones. A group's entity is its dims without the month.
  const notes = result.notes.map((note) => note.label);
  if (!result.other) {
    const shown = new Set(
      result.groups.map((group) =>
        JSON.stringify(Object.entries(group.dims).filter(([split]) => split !== MONTH_SPLIT)),
      ),
    ).size;
    if (result.groupCount > shown) notes.push(`first ${shown} of ${result.groupCount}`);
  }

  return {
    resultId: result.resultId,
    reading: readingText(result.reading, locale),
    totals: result.totals ? displayValues(result.totals, result, locale) : null,
    figureValues,
    groups: result.groups.map((group) => ({
      label: Object.values(group.labels).join(" · "),
      values: Object.fromEntries(
        result.measures
          .filter((measure) => measure.name in group.values)
          .map((measure) => {
            const value = group.values[measure.name] ?? null;
            return [
              measure.name,
              { value, display: formatFigureValue(value, measure.format, result.currency, locale) },
            ];
          }),
      ),
    })),
    other: result.other ? { values: displayValues(result.other.values, result, locale) } : null,
    warnings: result.warnings.map((warning) => `${warning.label} (${warning.count})`),
    notes,
  };
}

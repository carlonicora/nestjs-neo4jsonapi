import { randomUUID } from "crypto";
import {
  FigureBound,
  FigureDefinition,
  FigureFilter,
  FigureGroup,
  FigureLabel,
  FigureLevel,
  FigureMeasure,
  FigureResult,
  FigureRow,
  FigureRowsInput,
  FigureRowsResult,
  FigureSplit,
  FigureToolInput,
  FigureWarningCount,
} from "../interfaces/figure.interface";
import { readingBound, recordCountLabel } from "./figure.reading";

/** A question the figure cannot answer as asked. The message is the spec §7 text the model phrases. */
export class FigureValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FigureValidationError";
  }
}

/** Groups and ranked records the model receives (spec C12). */
const MAX_GROUPS = 50;
/** Rows stored with a result (spec C13). */
const MAX_ROWS = 500;
/** Default size of a by-record answer (spec C8). */
const DEFAULT_RECORD_LIMIT = 10;
/** Longest period a monthly split covers (spec C7). */
const MAX_MONTHS = 24;

const MONTH_SPLIT = "month";
const RECORD_SPLIT = "record";
const NONE_KEY = "none";

/** Notes the engine adds; the keys are the app's `bi_figures.notes.*` labels (plan SC-3), the labels the English fallback (C15). */
const NOTES = {
  wholePeriodTotal: { key: "bi_figures.notes.whole_period_total", label: "total is for the whole period" },
  waitingNotByMonth: { key: "bi_figures.notes.waiting_not_by_month", label: "waiting is as of today, not by month" },
  limitCapped: { key: "bi_figures.notes.limit_capped", label: "limit capped at 50" },
  figureValuesWholePeriod: {
    key: "bi_figures.notes.win_rate_whole_period",
    label: "win rate is for the whole period",
  },
  noRecords: { key: "bi_figures.notes.no_records", label: "no records match" },
} satisfies Record<string, FigureLabel>;

type Period = { from: string; to: string };
type MonthPeriod = Period & { key: string };
type Values = Record<string, number | null>;

const label = (item: FigureLabel): FigureLabel => ({
  key: item.key,
  label: item.label,
  ...(item.params ? { params: item.params } : {}),
});
const unique = <T>(items: T[]): T[] => [...new Set(items)];

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Calendar months of a period, the first and last clipped to it (spec C7). */
function monthsOf(period: Period): MonthPeriod[] {
  const months: MonthPeriod[] = [];
  let year = Number(period.from.slice(0, 4));
  let month = Number(period.from.slice(5, 7));
  const lastKey = period.to.slice(0, 7);
  for (;;) {
    const key = `${year}-${pad(month)}`;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const start = `${key}-01`;
    const end = `${key}-${pad(lastDay)}`;
    months.push({ key, from: start < period.from ? period.from : start, to: end > period.to ? period.to : end });
    if (key >= lastKey || months.length > MAX_MONTHS) break;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

function monthLabel(key: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${key}-01T00:00:00Z`),
  );
}

/** One measure's total over rows by its rule (spec C5): ratios from unrounded sums, money rounded once. */
function totalOf(measure: FigureMeasure, rows: FigureRow[]): number | null {
  const sumOf = (name: string) => rows.reduce((total, row) => total + (row.values[name] ?? 0), 0);
  let value: number | null;
  switch (measure.total.kind) {
    case "sum": {
      const present = rows.filter((row) => row.values[measure.name] !== null && row.values[measure.name] !== undefined);
      value = rows.length === 0 ? 0 : present.length === 0 ? null : sumOf(measure.name);
      break;
    }
    case "ratio": {
      const { numerator, denominator, scale, subtract } = measure.total;
      const den = sumOf(denominator);
      value = den === 0 ? null : ((sumOf(numerator) - (subtract ? sumOf(subtract) : 0)) / den) * scale;
      break;
    }
    case "weighted": {
      const weightName = measure.total.weight;
      let weighted = 0;
      let weights = 0;
      for (const row of rows) {
        const item = row.values[measure.name];
        const weight = row.values[weightName];
        if (item === null || item === undefined || weight === null || weight === undefined) continue;
        weighted += item * weight;
        weights += weight;
      }
      value = weights === 0 ? null : weighted / weights;
      break;
    }
    case "none":
      value = null;
      break;
  }
  return value !== null && measure.format === "money" ? Math.round(value) : value;
}

function ruleValues(measures: FigureMeasure[], rows: FigureRow[]): Values {
  return Object.fromEntries(measures.map((measure) => [measure.name, totalOf(measure, rows)]));
}

function rowValues(measures: FigureMeasure[], row: FigureRow): Values {
  return Object.fromEntries(measures.map((measure) => [measure.name, row.values[measure.name] ?? null]));
}

/** Page totals where the page gave a value, else the measure's rule over the rows. */
function pageValues(measures: FigureMeasure[], page: Values | null, rows: FigureRow[]): Values {
  if (!page) return ruleValues(measures, rows);
  return Object.fromEntries(
    measures.map((measure) => [
      measure.name,
      measure.name in page ? (page[measure.name] ?? null) : totalOf(measure, rows),
    ]),
  );
}

/** Descending by the sort value, nulls last; equal values keep their order. */
function byValueDesc<T>(valueOf: (item: T) => number | null): (a: T, b: T) => number {
  return (a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    if (left === right) return 0;
    if (left === null) return 1;
    if (right === null) return -1;
    return right - left;
  };
}

function pick(values: Values, names: string[]): Values {
  return Object.fromEntries(names.filter((name) => name in values).map((name) => [name, values[name]]));
}

function allowedList(names: string[]): string {
  return names.length ? names.join(", ") : "none";
}

/**
 * Computes one figure answer (spec §4): validates the question against the
 * definition, reads the rows through the app's page code, then splits, totals,
 * groups, collects warnings and builds the reading. Pure: every read goes
 * through the definition and `resolveName`.
 */
export async function runFigure(params: {
  definition: FigureDefinition;
  input: FigureToolInput;
  bound?: FigureBound;
  userModuleIds: string[];
  locale: string;
  now: Date;
  resolveName: (recordType: string, id: string) => Promise<string | null>;
}): Promise<FigureResult> {
  const { definition, input, bound, userModuleIds, locale, now, resolveName } = params;
  const holds = (moduleId?: string) => !moduleId || userModuleIds.includes(moduleId);
  const hidden = new Set(definition.hiddenColumns ?? []);

  // ── Level (C1) ──
  let level: FigureLevel | undefined;
  if (input.level !== undefined) {
    if (!definition.levels?.length)
      throw new FigureValidationError(`${definition.label} takes no level; leave the level out`);
    level = definition.levels.find((candidate) => candidate.name === input.level);
    if (!level)
      throw new FigureValidationError(
        `unknown level "${input.level}"; allowed: ${allowedList(definition.levels.map((candidate) => candidate.name))}`,
      );
  } else if (definition.levels?.length) {
    level = definition.levels.find((candidate) => candidate.name === definition.defaultLevel) ?? definition.levels[0];
  }
  const notForLevel = (item: { notForLevels?: string[]; label: string }) => {
    if (level && item.notForLevels?.includes(level.name))
      throw new FigureValidationError(`${item.label} is not available for ${level.label}`);
  };

  // ── Filters ──
  const filters: Record<string, string> = {};
  const usedFilters: Array<{ filter: FigureFilter; value: string }> = [];
  for (const [name, value] of Object.entries(input.filters ?? {})) {
    const filter = definition.filters.find((candidate) => candidate.name === name);
    if (!filter)
      throw new FigureValidationError(
        `unknown filter "${name}"; allowed: ${allowedList(definition.filters.map((candidate) => candidate.name))}`,
      );
    notForLevel(filter);
    if (filter.type === "enum" && !filter.values?.some((candidate) => candidate.value === value))
      throw new FigureValidationError(
        `unknown ${filter.label} "${value}"; allowed: ${allowedList((filter.values ?? []).map((candidate) => candidate.value))}`,
      );
    filters[name] = value;
    usedFilters.push({ filter, value });
  }
  for (const filter of definition.filters) {
    if (filter.required && !(filter.name in filters)) throw new FigureValidationError(`${filter.label} is required`);
  }

  // ── Splits (C8) ──
  // The built-in split always applies (C6): a call that names it asks for what it gets, so it is not a split here.
  const splitNames = unique(input.splits ?? []).filter((name) => name !== definition.builtInSplit?.name);
  const splits: FigureSplit[] = [];
  for (const name of splitNames) {
    const split = definition.splits.find((candidate) => candidate.name === name);
    // A figure with no month split cannot be cut by month (§7 "Month split on supplier price change").
    if (!split && name === MONTH_SPLIT) throw new FigureValidationError("not available by month");
    if (!split)
      throw new FigureValidationError(
        `unknown split "${name}"; allowed: ${allowedList(
          definition.splits.filter((candidate) => holds(candidate.requiresModule)).map((candidate) => candidate.name),
        )}`,
      );
    if (!holds(split.requiresModule)) throw new FigureValidationError(`split by ${split.label} is not available`);
    notForLevel(split);
    splits.push(split);
  }
  if (splitNames.length > 2 || (splitNames.length === 2 && !splitNames.includes(MONTH_SPLIT)))
    throw new FigureValidationError("at most two splits, one of them by month");
  const byMonth = splitNames.includes(MONTH_SPLIT);
  const byRecord = splitNames.includes(RECORD_SPLIT);
  const dimSplit = splits.find((split) => split.name !== MONTH_SPLIT && split.name !== RECORD_SPLIT);
  const builtIn = definition.builtInSplit;

  // ── Limit (C8) ──
  const notes: FigureLabel[] = [];
  let limit = byRecord ? DEFAULT_RECORD_LIMIT : MAX_GROUPS;
  if (input.limit !== undefined && input.limit !== null) {
    if (!byRecord && !builtIn) throw new FigureValidationError("limit needs a split by record");
    if (!Number.isInteger(input.limit) || input.limit < 1)
      throw new FigureValidationError(`limit must be a whole number from 1 to ${MAX_GROUPS}`);
    limit = Math.min(input.limit, MAX_GROUPS);
  }

  // ── Measures (C8, C10) ──
  const visible = definition.measures.filter((measure) => !hidden.has(measure.name) && holds(measure.restrictedTo));
  const findMeasure = (name: string) =>
    definition.measures.find((measure) => measure.name === name && !hidden.has(name));
  const splitLabel = (name: string) => definition.splits.find((split) => split.name === name)?.label ?? name;
  // A figure-level value (C6) comes back with every call: naming it among the measures asks for what it gets.
  const figureValueNames = new Set((definition.figureValueMeasures ?? []).map((measure) => measure.name));
  const askedMeasures = unique(input.measures ?? []).filter((name) => !figureValueNames.has(name));
  const explicitNames = askedMeasures.length ? askedMeasures : null;
  const droppedByMonth: FigureMeasure[] = [];

  /** Whether a measure can be returned with these splits; explicit asks get the §7 answer, defaults are left out. */
  const admit = (measure: FigureMeasure, explicit: boolean): boolean => {
    if (!holds(measure.restrictedTo)) {
      if (explicit) throw new FigureValidationError(`${measure.label} is not available`);
      return false;
    }
    if (measure.onlyWithSplits?.length && !measure.onlyWithSplits.some((name) => splitNames.includes(name))) {
      if (explicit)
        throw new FigureValidationError(
          `${measure.label} is only available by ${measure.onlyWithSplits.map(splitLabel).join(" or ")}`,
        );
      return false;
    }
    const blocking = measure.notWithSplits?.find((name) => splitNames.includes(name));
    if (blocking) {
      if (explicit) throw new FigureValidationError(`${measure.label} is not available by ${splitLabel(blocking)}`);
      return false;
    }
    if (byMonth && !measure.byMonth) {
      droppedByMonth.push(measure);
      return false;
    }
    return true;
  };

  const measures: FigureMeasure[] = [];
  if (explicitNames) {
    for (const name of explicitNames) {
      const measure = findMeasure(name);
      if (!measure)
        throw new FigureValidationError(
          `unknown measure "${name}"; allowed: ${allowedList(visible.map((candidate) => candidate.name))}`,
        );
      if (admit(measure, true)) measures.push(measure);
    }
  } else {
    for (const measure of definition.measures) {
      if (!hidden.has(measure.name) && admit(measure, false)) measures.push(measure);
    }
  }

  let sortMeasure: FigureMeasure | undefined;
  if (input.sort !== undefined) {
    const measure = findMeasure(input.sort);
    if (!measure || !holds(measure.restrictedTo))
      throw new FigureValidationError(`sort by ${measure?.label ?? input.sort} is not available`);
    if (byMonth && !measure.byMonth)
      throw new FigureValidationError(`sort by ${measure.label} is not available by month`);
    if (!measures.includes(measure) && admit(measure, true)) measures.push(measure);
    sortMeasure = measure;
  }

  if (!measures.length) {
    if (droppedByMonth.length) throw new FigureValidationError("not available by month");
    throw new FigureValidationError(`no measure of ${definition.label} is available for this question`);
  }
  if (droppedByMonth.length) notes.push(NOTES.waitingNotByMonth);
  if (!sortMeasure) {
    const fallback = findMeasure(definition.defaultSort);
    sortMeasure = fallback && holds(fallback.restrictedTo) ? fallback : measures[0];
  }
  const valueMeasures = measures.includes(sortMeasure) ? measures : [...measures, sortMeasure];
  const measureNames = measures.map((measure) => measure.name);
  const sortName = sortMeasure.name;

  // ── Period (C9) and the monthly cap (C7) ──
  let period: Period;
  try {
    period = definition.resolvePeriod({ from: input.from, to: input.to });
  } catch (error) {
    if (error instanceof FigureValidationError) throw error;
    throw new FigureValidationError(error instanceof Error ? error.message : String(error));
  }
  const months = byMonth ? monthsOf(period) : [];
  if (months.length > MAX_MONTHS)
    throw new FigureValidationError("period too long for a monthly split, at most 24 months");

  // ── Names of id filters ──
  const filterNames: Record<string, string> = {};
  const readingFilters: Array<FigureLabel & { value: string; valueKey?: string }> = [];
  for (const { filter, value } of usedFilters) {
    let display = value;
    let valueKey: string | undefined;
    if (filter.type === "id") {
      const recordType =
        typeof filter.recordType === "string" ? filter.recordType : filter.recordType?.[level?.name ?? ""];
      if (recordType) {
        const name = await resolveName(recordType, value);
        if (name === null) throw new FigureValidationError(`${filter.label} not found`);
        display = name;
      }
      filterNames[filter.name] = display;
    } else if (filter.type === "enum") {
      const option = filter.values?.find((candidate) => candidate.value === value);
      display = option?.label ?? value;
      valueKey = option?.key;
    }
    readingFilters.push({ ...label(filter), value: display, ...(valueKey ? { valueKey } : {}) });
  }

  // ── Cuts (C5, C17) ──
  const boundRule = bound ? definition.boundTo.find((rule) => rule.type === bound.type) : undefined;
  const pageTotalsCut =
    usedFilters.every(({ filter }) => filter.pageFilter) && (!bound || boundRule?.pageFilter === true);
  const pageCut = pageTotalsCut && splitNames.length === 0 && measures.every((measure) => measure.onPage);
  const usePageTotals = pageTotalsCut && !!definition.totals;

  // ── Rows (C7) ──
  const base: FigureRowsInput = { level: level?.name, filters, filterNames, period, bound, splits: splitNames };
  const monthInput = (month: MonthPeriod): FigureRowsInput => ({ ...base, period: { from: month.from, to: month.to } });
  const periodRuns = byMonth && definition.monthMode === "periodRuns";
  const [whole, ...monthResults]: FigureRowsResult[] = await Promise.all([
    definition.rows(base),
    ...(periodRuns ? months.map((month) => definition.rows(monthInput(month))) : []),
  ]);
  const withMonth = (row: FigureRow, key: string): FigureRow => ({ ...row, dims: { ...row.dims, [MONTH_SPLIT]: key } });
  const monthRows: Array<{ month: MonthPeriod; rows: FigureRow[] }> = months.map((month, index) => ({
    month,
    rows: periodRuns
      ? monthResults[index].rows.map((row) => withMonth(row, month.key))
      : whole.rows.filter((row) => row.date?.slice(0, 7) === month.key).map((row) => withMonth(row, month.key)),
  }));
  const resultRows = byMonth ? monthRows.flatMap((entry) => entry.rows) : whole.rows;

  // Records over the whole period, each once even when split by month (§6 "Figures (14 orders)").
  const rowsLabel = whole.rows.length
    ? recordCountLabel(level?.name ?? whole.rows.find((row) => row.type)?.type, whole.rows.length)
    : undefined;

  // ── Groups (C6, C8, C12) ──
  let groups: FigureGroup[] = [];
  let other: FigureGroup | null = null;
  let groupCount = 0;

  /** One group per (row, month) for ranked rows: the record split and a built-in split. */
  const rowGroups = (ranked: FigureRow[], splitName: string, isRecord: boolean): FigureGroup[] => {
    const groupOf = (row: FigureRow, month?: MonthPeriod): FigureGroup => ({
      dims: { [splitName]: row.id, ...(month ? { [MONTH_SPLIT]: month.key } : {}) },
      labels: { [splitName]: row.name, ...(month ? { [MONTH_SPLIT]: monthLabel(month.key, locale) } : {}) },
      values: pick(rowValues(valueMeasures, row), measureNames),
      ...(isRecord ? { recordType: row.type, recordId: row.id } : {}),
    });
    if (!byMonth) return ranked.map((row) => groupOf(row));
    return ranked.flatMap((row) =>
      monthRows.flatMap(({ month, rows }) => {
        const monthRow = rows.find((candidate) => candidate.id === row.id && candidate.type === row.type);
        return monthRow ? [groupOf(monthRow, month)] : [];
      }),
    );
  };

  if (builtIn) {
    const ordered = input.sort ? [...whole.rows].sort(byValueDesc((row) => row.values[sortName] ?? null)) : whole.rows;
    groupCount = ordered.length;
    groups = rowGroups(ordered.slice(0, limit), builtIn.name, false);
  } else if (byRecord) {
    const ranked = [...whole.rows].sort(byValueDesc((row) => row.values[sortName] ?? null));
    groupCount = ranked.length;
    groups = rowGroups(ranked.slice(0, limit), RECORD_SPLIT, true);
  } else if (dimSplit) {
    const keyOf = (row: FigureRow) => row.dims[dimSplit.name] ?? NONE_KEY;
    const buckets = new Map<string, FigureRow[]>();
    for (const row of whole.rows) buckets.set(keyOf(row), [...(buckets.get(keyOf(row)) ?? []), row]);
    const ranked = [...buckets.entries()]
      .map(([key, rows]) => ({
        key,
        rows,
        label: rows.find((row) => row.dimLabels?.[dimSplit.name])?.dimLabels?.[dimSplit.name] ?? key,
        values: ruleValues(valueMeasures, rows),
      }))
      .sort(byValueDesc((entry) => entry.values[sortName] ?? null));
    groupCount = ranked.length;
    const top = ranked.slice(0, MAX_GROUPS);
    groups = byMonth
      ? top.flatMap((entry) =>
          monthRows.flatMap(({ month, rows }) => {
            const inMonth = rows.filter((row) => keyOf(row) === entry.key);
            if (!inMonth.length) return [];
            return [
              {
                dims: { [dimSplit.name]: entry.key, [MONTH_SPLIT]: month.key },
                labels: { [dimSplit.name]: entry.label, [MONTH_SPLIT]: monthLabel(month.key, locale) },
                values: pick(ruleValues(valueMeasures, inMonth), measureNames),
              },
            ];
          }),
        )
      : top.map((entry) => ({
          dims: { [dimSplit.name]: entry.key },
          labels: { [dimSplit.name]: entry.label },
          values: pick(entry.values, measureNames),
        }));
    const rest = ranked.slice(MAX_GROUPS).flatMap((entry) => entry.rows);
    if (rest.length) {
      const summable = measures.filter((measure) => measure.total.kind !== "none");
      other = { dims: {}, labels: {}, values: ruleValues(summable, rest) };
    }
  } else if (byMonth) {
    groupCount = monthRows.length;
    groups = await Promise.all(
      monthRows.map(async ({ month, rows }) => ({
        dims: { [MONTH_SPLIT]: month.key },
        labels: { [MONTH_SPLIT]: monthLabel(month.key, locale) },
        values: pick(
          pageValues(valueMeasures, usePageTotals ? await definition.totals!(monthInput(month)) : null, rows),
          measureNames,
        ),
      })),
    );
  }

  // ── Totals (C5, C6) ──
  let totals: Record<string, number | null> | null = null;
  if (!builtIn) {
    const page = usePageTotals ? await definition.totals!(base) : null;
    totals = pick(pageValues(valueMeasures, page, whole.rows), measureNames);
  }

  // ── Warnings (C22): row flags counted once per record, page counts from the whole period ──
  const warnings: FigureWarningCount[] = [];
  // A warning tied to a module the user lacks is dropped with the restricted measures (C10).
  const restricted = (restrictedTo?: string) => (restrictedTo ? { restrictedTo } : {});
  for (const rule of definition.rowFlagWarnings) {
    if (!holds(rule.restrictedTo)) continue;
    const flagged = new Set(whole.rows.filter((row) => row.flags[rule.flag]).map((row) => `${row.type}:${row.id}`));
    if (flagged.size > 0) warnings.push({ ...label(rule), count: flagged.size, ...restricted(rule.restrictedTo) });
  }
  for (const warning of whole.warnings) {
    if (!holds(warning.restrictedTo)) continue;
    if (warning.count > 0)
      warnings.push({ ...label(warning), count: warning.count, ...restricted(warning.restrictedTo) });
  }

  // ── Notes ──
  const figureValues = whole.figureValues ?? {};
  if (byMonth) notes.unshift(NOTES.wholePeriodTotal);
  if (input.limit !== undefined && input.limit !== null && input.limit > MAX_GROUPS) notes.push(NOTES.limitCapped);
  if (byMonth && Object.keys(figureValues).length) notes.push(NOTES.figureValuesWholePeriod);
  if (!whole.rows.length) notes.push(NOTES.noRecords);

  return {
    resultId: randomUUID(),
    kind: "figure",
    figureId: definition.id,
    moduleIds: unique([
      definition.moduleId,
      ...measures.flatMap((measure) => (measure.restrictedTo ? [measure.restrictedTo] : [])),
      ...splits.flatMap((split) => (split.requiresModule ? [split.requiresModule] : [])),
    ]),
    reading: {
      figure: label(definition),
      measures: measures.map(label),
      ...(level ? { level: label(level) } : {}),
      filters: readingFilters,
      splits: splits.map(label),
      period,
      ...(bound ? { bound: readingBound(bound) } : {}),
      wholePeriodTotal: byMonth,
    },
    measures: measures.map((measure) => ({
      ...label(measure),
      name: measure.name,
      format: measure.format,
      ...(measure.restrictedTo ? { restrictedTo: measure.restrictedTo } : {}),
    })),
    totals,
    figureValues,
    groups,
    other,
    groupCount,
    rows: resultRows.slice(0, MAX_ROWS).map((row) => ({
      id: row.id,
      type: row.type,
      name: row.name,
      dims: row.dims,
      values: pick(row.values, measureNames),
    })),
    rowCount: resultRows.length,
    ...(rowsLabel ? { rowsLabel } : {}),
    warnings,
    notes,
    currency: whole.currency,
    pageLink: pageCut && definition.pageLink ? (definition.pageLink(base) ?? null) : null,
    ...(definition.pageFor || definition.page
      ? { page: definition.pageFor ? definition.pageFor(base) : definition.page }
      : {}),
    ...(definition.figureValueMeasures ? { figureValueMeasures: definition.figureValueMeasures } : {}),
    asOf: now.toISOString(),
  };
}

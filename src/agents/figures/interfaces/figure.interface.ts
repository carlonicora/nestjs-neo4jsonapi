export const FIGURE_DEFINITIONS = Symbol("FIGURE_DEFINITIONS");

/** "date" and "datetime" values are epoch milliseconds (count_records min/max on a date field, spec C20). */
export type FigureFormat = "money" | "percent" | "days" | "hours" | "count" | "number" | "date" | "datetime";

/** How a measure totals over rows (spec C5). Names refer to row `values` keys, hidden columns included. */
export type FigureTotalRule =
  | { kind: "sum" }
  | { kind: "ratio"; numerator: string; denominator: string; scale: number; subtract?: string } // (Σnum − Σsubtract) ÷ Σden × scale; null when Σden is 0
  | { kind: "weighted"; weight: string } // Σ(value × weight) ÷ Σ weight over rows where both are non-null; null when Σ weight is 0
  | { kind: "none" }; // per row only

export interface FigureLabel {
  key: string;
  label: string;
  /** Values for the translation's placeholders (e.g. { field: "total" } for "Somma di {field}"); `label` is already filled in. */
  params?: Record<string, string>;
} // translation key + English label (C15)

export interface FigureMeasure extends FigureLabel {
  name: string;
  format: FigureFormat;
  total: FigureTotalRule;
  byMonth: boolean;
  restrictedTo?: string; // module id (C10)
  notWithSplits?: string[]; // e.g. ["technician"] (C4)
  onlyWithSplits?: string[]; // left out unless one of these splits is asked, e.g. hours → ["technician"]
  onPage: boolean; // the BI page shows this column; a measure with onPage false blocks the page link (C17)
}

export interface FigureFilter extends FigureLabel {
  name: string;
  type: "id" | "enum" | "string";
  values?: Array<FigureLabel & { value: string }>; // for "enum": each value with its label (reading shows the label)
  required?: boolean;
  recordType?: string | Record<string, string>; // for "id": JSON:API type of the record it names, or one per level (job filter)
  notForLevels?: string[];
  pageFilter: boolean; // the BI page has this filter (C5 page cut, C17)
}

export interface FigureSplit extends FigureLabel {
  name: string; // "month" and "record" are handled by the engine; others group by row dims[name]
  requiresModule?: string; // C4
  notForLevels?: string[]; // C2
}

export interface FigureLevel extends FigureLabel {
  name: string;
  rowType: string;
}

export interface FigureBound {
  type: string;
  id: string;
  name: string;
}

/**
 * The bound record as a reading names it (spec C19, "limited to project Villa Rossi"): the record
 * plus its type's singular label, key `bi_figures.bound_types.<type>`. Absent for a type with no label.
 */
export interface FigureReadingBound extends FigureBound {
  typeLabel?: FigureLabel;
}

export interface FigureBoundRule {
  type: string; // JSON:API type of the bound record
  levels?: string[]; // levels the figure can be asked at in this binding (C19: never above the record)
  defaultLevel?: string; // C1: order binding → "orders", work order binding → "work-orders"
  fillsFilter?: string; // the filter the bound id fills (account binding → "client" / "account")
  pageFilter: boolean; // the page can show this limit (true only when fillsFilter names a pageFilter filter)
}

/** Binding as the tools see it: a record, none, or a bound record the reader cannot read (no figures, C19). */
export type FigureBinding = FigureBound | "unreadable" | null;

export interface FigureRowsInput {
  level?: string;
  filters: Record<string, string>; // after the binding filled its filter
  filterNames: Record<string, string>; // display name of each id filter (resolved by the engine before rows()), e.g. clientName for the page link
  period: { from: string; to: string };
  bound?: FigureBound;
  splits: string[];
}

export interface FigureRow {
  id: string;
  type: string; // JSON:API type of the row's record ("" when none: steps, technicians)
  name: string;
  date?: string; // YYYY-MM-DD, for job-date month grouping
  values: Record<string, number | null>;
  dims: Record<string, string | null>; // split keys, e.g. client, status, rental, technician, equipment_type
  dimLabels?: Record<string, string | null>; // display names for dims (client name …)
  flags: Record<string, boolean>; // rate_missing, costs_incomplete …
}

export interface FigureWarningCount extends FigureLabel {
  count: number;
  restrictedTo?: string; // module id: dropped with the restricted measures (C10, C14)
}

export interface FigureRowsResult {
  rows: FigureRow[];
  currency: string;
  warnings: FigureWarningCount[]; // page-level counts (C22)
  figureValues?: Record<string, number | null>; // e.g. win_rate_pct (C6)
}

export interface FigureDefinition extends FigureLabel {
  id: string;
  description: string; // English, for the model
  moduleId: string;
  levels?: FigureLevel[];
  defaultLevel?: string;
  rowType: string; // when no levels
  measures: FigureMeasure[];
  filters: FigureFilter[];
  splits: FigureSplit[];
  builtInSplit?: FigureLabel & { name: string }; // C6
  boundTo: FigureBoundRule[];
  covers: string[]; // JSON:API types a plain money sum would shadow (C20)
  defaultSort: string;
  hiddenColumns?: string[];
  rowFlagWarnings: Array<FigureLabel & { flag: string; restrictedTo?: string }>; // C22 row flags → warnings
  page?: FigureLabel; // the BI page the page link opens, for "Open in <page>" (C17, §6)
  pageFor?(input: FigureRowsInput): FigureLabel; // when the page a link opens depends on the cut (e.g. one account's Value tab); wins over `page`
  figureValueMeasures?: FigureResultMeasure[]; // label and format of each figure-level value (C6), e.g. win_rate_pct
  monthMode: "rowDate" | "periodRuns"; // rowDate: group rows by FigureRow.date (jobs); periodRuns: call rows()/totals() once per month (C7)
  resolvePeriod(input: { from?: string; to?: string }): { from: string; to: string }; // throws the page's 400
  rows(input: FigureRowsInput): Promise<FigureRowsResult>;
  totals?(input: FigureRowsInput): Promise<Record<string, number | null> | null>; // page totals (C5): called for every page-totals cut, once for the whole period and once per month run
  pageLink?(input: FigureRowsInput): string | null; // C17: called only for a page cut
  /**
   * C19: in a bound thread, whether the record an explicit id filter names lies inside the bound
   * limit (e.g. an order of the bound project). True → the filter passes to rows() with the binding;
   * false → "this assistant is limited to <record>". Absent → every id other than the bound id is refused.
   * Never asked for the filter the binding fills (`FigureBoundRule.fillsFilter`).
   */
  withinBound?(input: { filter: string; id: string; level?: string }, bound: FigureBound): Promise<boolean>;
}

export interface FigureToolInput {
  figure: string;
  level?: string;
  measures?: string[];
  filters?: Record<string, string>;
  splits?: string[];
  from?: string;
  to?: string;
  sort?: string;
  limit?: number;
}

export interface FigureReading {
  figure: FigureLabel;
  measures: FigureLabel[];
  level?: FigureLabel;
  filters: Array<FigureLabel & { value: string; valueKey?: string }>; // value = resolved display name; valueKey = label key of an enum value
  splits: FigureLabel[];
  period: { from: string; to: string };
  bound?: FigureReadingBound;
  wholePeriodTotal: boolean; // C7
}

/**
 * Two cuts decide where totals and the page link come from (spec C5, C17):
 * - page-totals cut: every filter used has pageFilter, and the binding (if any) has pageFilter. Splits do not matter.
 *   When the definition has totals(), result totals = totals(whole period); with a month split each month group = totals(that month).
 *   Otherwise totals follow each measure's FigureTotalRule over the rows.
 * - page cut: a page-totals cut with no split (a built-in split does not count) and every returned measure onPage.
 *   Only a page cut calls pageLink(); otherwise pageLink is null.
 */

export interface FigureGroup {
  dims: Record<string, string>; // split name → key (month "YYYY-MM", client id, …)
  labels: Record<string, string>; // split name → display label
  values: Record<string, number | null>;
  recordType?: string; // record split (C8)
  recordId?: string;
}

export interface FigureResultMeasure extends FigureLabel {
  name: string;
  format: FigureFormat;
  restrictedTo?: string;
}

export interface FigureResult {
  resultId: string; // uuid
  kind: "figure" | "count";
  figureId: string; // "count_records" for counts
  moduleIds: string[]; // modules the reader must hold (C13, C14)
  reading: FigureReading;
  measures: FigureResultMeasure[];
  totals: Record<string, number | null> | null; // null for a built-in split (C6)
  figureValues: Record<string, number | null>;
  groups: FigureGroup[]; // ≤ 50 (C12)
  other: FigureGroup | null; // the rest, summable measures only
  groupCount: number;
  rows: Array<{
    id: string;
    type: string;
    name: string;
    dims: Record<string, string | null>;
    values: Record<string, number | null>;
  }>; // ≤ 500, figures only
  rowCount: number;
  /** "14 orders": the records the figure read over the whole period, key `bi_figures.record_counts.<type>` (§6). */
  rowsLabel?: FigureLabel;
  warnings: FigureWarningCount[];
  notes: FigureLabel[]; // "total is for the whole period", "limit capped at 50", "waiting is as of today, not by month"
  currency: string; // or the per-currency code for counts (C20)
  currencies?: Record<string, Record<string, number | null>>; // counts: per-currency values when records differ
  pageLink: string | null;
  page?: FigureLabel; // the page pageLink opens (from FigureDefinition.page)
  figureValueMeasures?: FigureResultMeasure[]; // from FigureDefinition.figureValueMeasures
  asOf: string; // ISO datetime
}

/** What the model receives: the result without rows, plus display text (C11, C12). */
export interface FigureToolOutput {
  resultId: string;
  reading: string; // one line, built by figure.reading.ts
  totals: Record<string, { value: number | null; display: string }> | null;
  figureValues: Record<string, { value: number | null; display: string; label?: string }>; // label from figureValueMeasures
  groups: Array<{ label: string; values: Record<string, { value: number | null; display: string }> }>;
  other: { values: Record<string, { value: number | null; display: string }> } | null;
  warnings: string[];
  notes: string[];
}

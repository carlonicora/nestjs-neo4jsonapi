import { FigureFormat } from "../interfaces/figure.interface";

/** Shown for a value the code could not compute (a ratio over 0, a missing figure). */
export const FIGURE_EMPTY_DISPLAY = "—";

/**
 * Display text of one figure value (spec C11). Money is stored as integer cents
 * in `currency` and shown with that currency's symbol; percentages, days and
 * hours to one decimal; counts as whole numbers; dates (epoch milliseconds) as calendar dates. Every text goes through `Intl`
 * in the asker's locale, so the model copies it and never formats a number itself.
 */
export function formatFigureValue(
  value: number | null,
  format: FigureFormat,
  currency: string,
  locale: string,
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return FIGURE_EMPTY_DISPLAY;

  switch (format) {
    case "money":
      return new Intl.NumberFormat(locale, { style: "currency", currency }).format(value / 100);
    case "percent":
      return new Intl.NumberFormat(locale, {
        style: "percent",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(value / 100);
    case "days":
      return new Intl.NumberFormat(locale, {
        style: "unit",
        unit: "day",
        unitDisplay: "long",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(value);
    case "hours":
      return new Intl.NumberFormat(locale, {
        style: "unit",
        unit: "hour",
        unitDisplay: "long",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(value);
    case "count":
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
    case "number":
      return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
    case "date":
      return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(value));
    case "datetime":
      return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(
        new Date(value),
      );
  }
}

import { describe, expect, it } from "vitest";
import { formatFigureValue } from "../figure.format";

describe("formatFigureValue", () => {
  it("writes money from integer cents with the currency symbol via Intl", () => {
    expect(formatFigureValue(123456, "money", "EUR", "it")).toBe(
      new Intl.NumberFormat("it", { style: "currency", currency: "EUR" }).format(1234.56),
    );
    expect(formatFigureValue(123456, "money", "USD", "en")).toBe("$1,234.56");
  });

  it("writes percent and days to one decimal", () => {
    expect(formatFigureValue(18.234, "percent", "EUR", "en")).toBe("18.2%");
    expect(formatFigureValue(5, "percent", "EUR", "en")).toBe("5.0%");
    expect(formatFigureValue(12.25, "days", "EUR", "en")).toBe("12.3 days");
    expect(formatFigureValue(3.5, "days", "EUR", "it")).toBe(
      new Intl.NumberFormat("it", {
        style: "unit",
        unit: "day",
        unitDisplay: "long",
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }).format(3.5),
    );
  });

  it("writes hours, counts and plain numbers", () => {
    expect(formatFigureValue(7.5, "hours", "EUR", "en")).toBe("7.5 hours");
    expect(formatFigureValue(1234, "count", "EUR", "en")).toBe("1,234");
    expect(formatFigureValue(1.234, "number", "EUR", "en")).toBe("1.23");
  });

  it("writes date and datetime values (epoch milliseconds) as calendar dates in UTC", () => {
    const at = Date.parse("2026-03-02T15:30:00Z");
    expect(formatFigureValue(at, "date", "", "en")).toBe("Mar 2, 2026");
    expect(formatFigureValue(at, "datetime", "", "en")).toBe(
      new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(at),
    );
  });

  it("writes null as a dash", () => {
    expect(formatFigureValue(null, "money", "EUR", "en")).toBe("—");
    expect(formatFigureValue(null, "percent", "EUR", "it")).toBe("—");
  });
});

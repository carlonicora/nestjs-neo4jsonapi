import { BadRequestException } from "@nestjs/common";
import { buildFilterClauses, temporalFilterValueError } from "../build-filter-clauses";

describe("buildFilterClauses", () => {
  it("returns empty clause and empty params for no filters", () => {
    const { clause, params } = buildFilterClauses({ nodeAlias: "account", filters: [], paramPrefix: "f" });
    expect(clause).toBe("");
    expect(params).toEqual({});
  });

  it("emits parameterised WHERE for eq", () => {
    const { clause, params } = buildFilterClauses({
      nodeAlias: "account",
      filters: [{ field: "status", op: "eq", value: "open" }],
      paramPrefix: "f",
    });
    expect(clause).toBe("account.status = $f_0");
    expect(params).toEqual({ f_0: "open" });
  });

  it("emits case-insensitive CONTAINS for like", () => {
    const { clause, params } = buildFilterClauses({
      nodeAlias: "account",
      filters: [{ field: "name", op: "like", value: "Acme" }],
      paramPrefix: "f",
    });
    expect(clause).toBe("toLower(account.name) CONTAINS toLower($f_0)");
    expect(params).toEqual({ f_0: "Acme" });
  });

  it("emits IN for array value", () => {
    const { clause, params } = buildFilterClauses({
      nodeAlias: "account",
      filters: [{ field: "status", op: "in", value: ["open", "draft"] }],
      paramPrefix: "f",
    });
    expect(clause).toBe("account.status IN $f_0");
    expect(params).toEqual({ f_0: ["open", "draft"] });
  });

  it("emits IS NULL / IS NOT NULL without binding a value", () => {
    const { clause, params } = buildFilterClauses({
      nodeAlias: "account",
      filters: [
        { field: "closedAt", op: "isNull" },
        { field: "name", op: "isNotNull" },
      ],
      paramPrefix: "f",
    });
    expect(clause).toBe("account.closedAt IS NULL AND account.name IS NOT NULL");
    expect(params).toEqual({});
  });

  it("joins multiple filters with AND", () => {
    const { clause, params } = buildFilterClauses({
      nodeAlias: "account",
      filters: [
        { field: "status", op: "eq", value: "open" },
        { field: "createdAt", op: "gte", value: "2026-01-01" },
      ],
      paramPrefix: "f",
    });
    expect(clause).toBe("account.status = $f_0 AND account.createdAt >= datetime($f_1)");
    expect(params).toEqual({ f_0: "open", f_1: "2026-01-01" });
  });

  it("emits parameterised fragments for ne / gt / lt / lte comparisons", () => {
    const { clause, params } = buildFilterClauses({
      nodeAlias: "order",
      filters: [
        { field: "status", op: "ne", value: "cancelled" },
        { field: "total", op: "gt", value: 0 },
        { field: "total", op: "lt", value: 10000 },
        { field: "total", op: "lte", value: 5000 },
      ],
      paramPrefix: "f",
    });
    expect(clause).toBe("order.status <> $f_0 AND order.total > $f_1 AND order.total < $f_2 AND order.total <= $f_3");
    expect(params).toEqual({ f_0: "cancelled", f_1: 0, f_2: 10000, f_3: 5000 });
  });

  it("rejects unsupported operator", () => {
    expect(() =>
      buildFilterClauses({
        nodeAlias: "account",
        filters: [{ field: "x", op: "regex" as any, value: "foo" }],
        paramPrefix: "f",
      }),
    ).toThrow(/Unsupported operator/);
  });

  it("rejects identifiers that are not plain word characters (injection defence)", () => {
    expect(() =>
      buildFilterClauses({
        nodeAlias: "account",
        filters: [{ field: "status; DROP ALL", op: "eq", value: "open" }],
        paramPrefix: "f",
      }),
    ).toThrow(/Invalid field identifier/);
  });

  describe("type-aware temporal comparisons", () => {
    const fieldTypes = {
      dueDate: "date",
      happenedAt: "datetime",
      startsAt: "time",
      title: "string",
    } as const;

    it("casts a date field eq with date(left($p, 10))", () => {
      const { clause, params } = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "dueDate", op: "eq", value: "2026-12-10" }],
        paramPrefix: "f",
        fieldTypes,
      });
      expect(clause).toBe("deadline.dueDate = date(left($f_0, 10))");
      expect(params).toEqual({ f_0: "2026-12-10" });
    });

    it("casts a datetime field gt with datetime($p)", () => {
      const { clause, params } = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "happenedAt", op: "gt", value: "2026-12-10T09:00:00.000Z" }],
        paramPrefix: "f",
        fieldTypes,
      });
      expect(clause).toBe("deadline.happenedAt > datetime($f_0)");
      expect(params).toEqual({ f_0: "2026-12-10T09:00:00.000Z" });
    });

    it("casts a time field lte with localtime($p)", () => {
      const { clause, params } = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "startsAt", op: "lte", value: "09:30" }],
        paramPrefix: "f",
        fieldTypes,
      });
      expect(clause).toBe("deadline.startsAt <= localtime($f_0)");
      expect(params).toEqual({ f_0: "09:30" });
    });

    it("casts every element of an in list on a date field", () => {
      const { clause, params } = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "dueDate", op: "in", value: ["2026-12-10", "2026-12-11"] }],
        paramPrefix: "f",
        fieldTypes,
      });
      expect(clause).toBe("deadline.dueDate IN [x IN $f_0 | date(left(x, 10))]");
      expect(params).toEqual({ f_0: ["2026-12-10", "2026-12-11"] });
    });

    it("leaves isNull on a date field unchanged and binds nothing", () => {
      const { clause, params } = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "dueDate", op: "isNull" }],
        paramPrefix: "f",
        fieldTypes,
      });
      expect(clause).toBe("deadline.dueDate IS NULL");
      expect(params).toEqual({});
    });

    it("leaves a string field and an unknown field unchanged", () => {
      const { clause } = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [
          { field: "title", op: "eq", value: "x" },
          { field: "other", op: "gt", value: 3 },
        ],
        paramPrefix: "f",
        fieldTypes,
      });
      expect(clause).toBe("deadline.title = $f_0 AND deadline.other > $f_1");
    });

    it("keeps updatedAt cast as datetime with or without a type map", () => {
      const withMap = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "updatedAt", op: "gt", value: "2026-12-10T09:00:00.000Z" }],
        paramPrefix: "f",
        fieldTypes,
      });
      const withoutMap = buildFilterClauses({
        nodeAlias: "deadline",
        filters: [{ field: "updatedAt", op: "gt", value: "2026-12-10T09:00:00.000Z" }],
        paramPrefix: "f",
      });
      expect(withMap.clause).toBe("deadline.updatedAt > datetime($f_0)");
      expect(withoutMap.clause).toBe("deadline.updatedAt > datetime($f_0)");
    });
  });

  describe("temporal filter value validation", () => {
    const fieldTypes = { startsOn: "date", happenedAt: "datetime", opensAt: "time", title: "string" } as const;
    const COMPARISONS = ["eq", "ne", "gt", "gte", "lt", "lte"] as const;

    const build = (field: string, op: any, value: any) =>
      buildFilterClauses({ nodeAlias: "event", filters: [{ field, op, value }], paramPrefix: "f", fieldTypes });

    const VALID: Record<string, string[]> = {
      startsOn: ["2024-01-15", "2024-02-29", "2024-01-15T10:30:00Z", "2024-01-15anything", "0000-01-01"],
      happenedAt: [
        "2024-01-15",
        "2024-01-15T10:30",
        "2024-01-15T10:30:00",
        "2024-01-15T10:30:00Z",
        "2024-01-15T10:30:00.123Z",
        "2024-01-15T10:30:00.123456789+01:00",
        "2024-01-15T10:30:00+0100",
        "2024-01-15T10:30:00+01",
        "2024-01-15T10:30:00-18:00",
        "2024-01-15T23:59:59.999+18:00",
      ],
      opensAt: ["00:00", "14:30", "23:59:59", "09:30:15.5", "09:30:15.123456789"],
    };
    const INVALID: Record<string, unknown[]> = {
      startsOn: ["next week", "2024-02-30", "2023-02-29", "2024-13-01", "2024-1-5", "20240115", "", 20240115, true],
      happenedAt: [
        "next week",
        "2024-01-15 10:30:00",
        "2024-01-15T10",
        "2024-01-15T24:00:00Z",
        "2024-01-15T10:60",
        "2024-01-15T10:30:60Z",
        "2024-01-15T10:30:00+18:30",
        "2024-01-15T10:30:00+05:60",
        "2024-01-15T10:30:00.1234567891Z",
        "2024-01-15T10:30:00.Z",
        "2024-01-15Z",
        "2024-02-30T10:00:00Z",
        "2024-01-15T10:30:00Z[Europe/Paris]",
        1705314600000,
      ],
      opensAt: ["noon", "24:00", "10:60", "10:30:60", "10", "1030", "10:30+01:00", "10:30:00Z", "10:30:00.", 1030],
    };
    const EXPECTED: Record<string, string> = {
      startsOn: "Expected a date as YYYY-MM-DD",
      happenedAt: "Expected an ISO 8601 datetime",
      opensAt: "Expected a time as HH:MM[:SS[.fff]] with no offset",
    };

    for (const field of Object.keys(VALID)) {
      for (const op of COMPARISONS) {
        it(`accepts every valid ${field} value with ${op}`, () => {
          for (const value of VALID[field]) expect(() => build(field, op, value)).not.toThrow();
        });
        it(`refuses every malformed ${field} value with ${op} as a 400 naming the field and format`, () => {
          for (const value of INVALID[field]) {
            let thrown: unknown;
            try {
              build(field, op, value);
            } catch (error) {
              thrown = error;
            }
            expect(thrown, `value ${JSON.stringify(value)}`).toBeInstanceOf(BadRequestException);
            const message = (thrown as BadRequestException).message;
            expect(message).toContain(`"${field}"`);
            expect(message).toContain(EXPECTED[field]);
            expect(message).toContain(JSON.stringify(value));
          }
        });
      }

      it(`accepts an in list of valid ${field} values`, () => {
        expect(() => build(field, "in", VALID[field])).not.toThrow();
      });

      it(`refuses an in list on ${field} holding one malformed element, naming that element`, () => {
        const bad = INVALID[field][0];
        expect(() => build(field, "in", [VALID[field][0], bad])).toThrow(BadRequestException);
        expect(() => build(field, "in", [VALID[field][0], bad])).toThrow(
          `Invalid filter value ${JSON.stringify(bad)} in the list for`,
        );
      });

      it(`refuses an in filter on ${field} whose value is not a list`, () => {
        expect(() => build(field, "in", VALID[field][0])).toThrow(/operator "in" expects a list/);
      });

      it(`refuses an array value for a comparison on ${field}`, () => {
        expect(() => build(field, "gte", [VALID[field][0]])).toThrow(BadRequestException);
      });

      it(`does not check isNull, isNotNull or like on ${field}`, () => {
        expect(() => build(field, "isNull", undefined)).not.toThrow();
        expect(() => build(field, "isNotNull", undefined)).not.toThrow();
        expect(() => build(field, "like", "next week")).not.toThrow();
      });
    }

    it("refuses a malformed createdAt / updatedAt value even without a type map", () => {
      for (const field of ["createdAt", "updatedAt"]) {
        expect(() =>
          buildFilterClauses({
            nodeAlias: "event",
            filters: [{ field, op: "gt", value: "yesterday" }],
            paramPrefix: "f",
          }),
        ).toThrow(`Invalid filter value "yesterday" for datetime field "${field}"`);
      }
    });

    it("leaves non-temporal fields unchecked", () => {
      expect(() => build("title", "eq", "next week")).not.toThrow();
      expect(() => build("other", "gt", "next week")).not.toThrow();
    });

    it("temporalFilterValueError returns the message and undefined for a valid value", () => {
      expect(temporalFilterValueError({ field: "startsOn", type: "date", op: "eq", value: "2024-01-15" })).toBe(
        undefined,
      );
      expect(temporalFilterValueError({ field: "startsOn", type: "date", op: "eq", value: "next week" })).toBe(
        'Invalid filter value "next week" for date field "startsOn". Expected a date as YYYY-MM-DD, for example "2024-01-15" (anything after the 10th character is ignored).',
      );
      expect(temporalFilterValueError({ field: "startsOn", type: "date", op: "eq", value: null })).toBe(undefined);
      expect(temporalFilterValueError({ field: "title", type: "string", op: "eq", value: "x" })).toBe(undefined);
    });
  });
});

import { describe, expect, it } from "vitest";
import { loggableQueryParams } from "../loggable-query-params";

describe("loggableQueryParams", () => {
  it("keeps ids, numbers, booleans, dates and empty values, and replaces any other text by its length", () => {
    const id = "5f0c3a52-6f0e-4c0f-8d9a-0f6f6a3f1b11";
    expect(
      loggableQueryParams({
        id,
        ids: [id],
        take: 26,
        flag: false,
        none: null,
        day: "2026-12-27",
        at: "2026-12-27T10:00:00.000Z",
        avatar: "companies/c-1/a.png",
        rows: [{ file: "companies/c-1/b.pdf" }],
      }),
    ).toEqual({
      id,
      ids: [id],
      take: 26,
      flag: false,
      none: null,
      day: "2026-12-27",
      at: "2026-12-27T10:00:00.000Z",
      avatar: "[text, 19 characters]",
      rows: [{ file: "[text, 19 characters]" }],
    });
  });

  it("cuts long lists and deep objects, and accepts no parameters", () => {
    expect(loggableQueryParams({ list: Array.from({ length: 25 }, (_, i) => i) })).toEqual({
      list: [...Array.from({ length: 20 }, (_, i) => i), "[5 more]"],
    });
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(JSON.stringify(loggableQueryParams(loop))).toContain("[nested]");
    expect(loggableQueryParams(undefined)).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { mergePermissionValues } from "../merge-permission-values";

describe("mergePermissionValues", () => {
  it("any true wins", () => expect(mergePermissionValues(["owner", true, false])).toBe(true));
  it("unions, trims, dedupes and sorts alternatives", () =>
    expect(mergePermissionValues([null, "users|owner", " owner | proceeding.users "])).toBe(
      "owner|proceeding.users|users",
    ));
  it("a lone path is kept sorted", () => expect(mergePermissionValues(["users|owner"])).toBe("owner|users"));
  it("drops empty alternatives", () => expect(mergePermissionValues(["owner||", "|"])).toBe("owner"));
  it("no alternatives: the first value, as today", () => {
    expect(mergePermissionValues([false, "|"])).toBe(false);
    expect(mergePermissionValues([])).toBe(false);
    expect(mergePermissionValues([null, false])).toBe(false);
  });
});

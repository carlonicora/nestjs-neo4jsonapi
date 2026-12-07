import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mergeQueryParams } from "../merge-query-params";

const frameworkWins = { source: "extraWhere", onCollision: "frameworkWins" } as const;
const callerWins = { source: "extraWhere", onCollision: "callerWins" } as const;

describe("mergeQueryParams", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([frameworkWins, callerWins])("adds new keys and keeps the existing ones (%o)", (options) => {
    expect(mergeQueryParams({ companyId: "c1", term: null }, { rootId: "p1" }, options)).toEqual({
      companyId: "c1",
      term: null,
      rootId: "p1",
    });
  });

  it("returns a new object and leaves the inputs untouched", () => {
    const existing = { companyId: "c1" };
    const merged = mergeQueryParams(existing, { rootId: "p1" }, frameworkWins);
    expect(merged).not.toBe(existing);
    expect(existing).toEqual({ companyId: "c1" });
  });

  it("accepts undefined additions", () => {
    expect(mergeQueryParams({ companyId: "c1" }, undefined, frameworkWins)).toEqual({ companyId: "c1" });
  });

  it.each(["companyId", "currentUserId", "term", "relatedIds"])(
    "frameworkWins keeps the existing %s and logs an error, never throws",
    (key) => {
      const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      expect(mergeQueryParams({ [key]: "framework" }, { [key]: "caller", other: 1 }, frameworkWins)).toEqual({
        [key]: "framework",
        other: 1,
      });
      expect(error).toHaveBeenCalledWith(expect.stringContaining(`extraWhere param "${key}" collides`));
    },
  );

  it.each(["companyId", "currentUserId", "term", "relatedIds"])(
    "callerWins replaces the existing %s and logs a warning, never throws",
    (key) => {
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      expect(mergeQueryParams({ [key]: "framework" }, { [key]: "caller" }, callerWins)).toEqual({ [key]: "caller" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`extraWhere param "${key}" collides`));
    },
  );

  it("treats an existing null value as a collision", () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    expect(mergeQueryParams({ companyId: null }, { companyId: "other" }, frameworkWins)).toEqual({ companyId: null });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it.each(["companyId", "currentUserId", "term", "cursor", "take"])(
    "treats the reserved framework key %s as a collision even before the framework sets it",
    (key) => {
      const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      expect(mergeQueryParams({}, { [key]: "caller" }, frameworkWins)).toEqual({});
      expect(mergeQueryParams({}, { [key]: "caller" }, callerWins)).toEqual({ [key]: "caller" });
      expect(error).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it("logs nothing without a collision", () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    mergeQueryParams({ companyId: "c1" }, { rootId: "p1" }, frameworkWins);
    mergeQueryParams({ companyId: "c1" }, { rootId: "p1" }, callerWins);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

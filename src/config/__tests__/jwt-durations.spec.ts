import { afterEach, describe, expect, it, vi } from "vitest";
import { createBaseConfig } from "../base.config";
import { parseDuration, validateJwtDurations } from "../jwt-durations";

describe("parseDuration", () => {
  it("parses durations with a unit into seconds", () => {
    expect(parseDuration("JWT_EXPIRES_IN", "15m")).toBe(900);
    expect(parseDuration("JWT_EXPIRES_IN", "30d")).toBe(2592000);
  });

  it("rejects a value without a unit, naming the env variable", () => {
    expect(() => parseDuration("JWT_EXPIRES_IN", "15")).toThrow("JWT_EXPIRES_IN");
  });

  it("rejects an unparseable value, naming the env variable", () => {
    expect(() => parseDuration("JWT_REFRESH_IDLE", "soon")).toThrow("JWT_REFRESH_IDLE");
  });
});

describe("validateJwtDurations", () => {
  const base = { secret: "s", expiresIn: "15m", refreshIdle: "30d", refreshMax: "365d" };

  it("returns the three durations in seconds", () => {
    expect(validateJwtDurations(base)).toEqual({
      expiresInSeconds: 900,
      refreshIdleSeconds: 2592000,
      refreshMaxSeconds: 31536000,
    });
  });

  it("refuses an access token of 5 minutes or less", () => {
    expect(() => validateJwtDurations({ ...base, expiresIn: "5m" })).toThrow("JWT_EXPIRES_IN");
  });

  it("refuses a refresh idle window not longer than the access token", () => {
    expect(() => validateJwtDurations({ ...base, expiresIn: "30d", refreshIdle: "30d" })).toThrow("JWT_REFRESH_IDLE");
  });

  it("refuses a refresh max shorter than the idle window", () => {
    expect(() => validateJwtDurations({ ...base, refreshIdle: "400d", refreshMax: "365d" })).toThrow("JWT_REFRESH_MAX");
  });

  it("refuses a refresh max beyond 365 days", () => {
    expect(() => validateJwtDurations({ ...base, refreshIdle: "30d", refreshMax: "366d" })).toThrow("JWT_REFRESH_MAX");
  });

  it("refuses a missing jwt config", () => {
    expect(() => validateJwtDurations(undefined)).toThrow(
      "jwt config is missing (JWT_SECRET, JWT_EXPIRES_IN, JWT_REFRESH_IDLE, JWT_REFRESH_MAX)",
    );
  });
});

describe("createBaseConfig — jwt defaults", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to 15m / 30d / 365d when the env values are empty or unset", () => {
    vi.stubEnv("JWT_EXPIRES_IN", "");
    vi.stubEnv("JWT_REFRESH_IDLE", undefined);
    vi.stubEnv("JWT_REFRESH_MAX", undefined);

    const config = createBaseConfig();

    expect(config.jwt).toEqual({
      secret: process.env.JWT_SECRET || "",
      expiresIn: "15m",
      refreshIdle: "30d",
      refreshMax: "365d",
    });
  });
});

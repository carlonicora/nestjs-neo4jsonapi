import ms from "ms";
import { ConfigJwtInterface } from "./interfaces/config.jwt.interface";

/**
 * The three JWT lifetimes, in seconds, after the boot check accepted them.
 */
export interface JwtDurations {
  expiresInSeconds: number;
  refreshIdleSeconds: number;
  refreshMaxSeconds: number;
}

const FIVE_MINUTES_SECONDS = 5 * 60;
const COOKIE_LIFETIME_SECONDS = 365 * 86400;

/**
 * Parses a duration with a unit (such as `15m` or `30d`) into seconds.
 * Throws an error naming `envName` when the value has no unit or cannot be parsed.
 */
export function parseDuration(envName: string, value: string): number {
  const milliseconds = /[a-z]/i.test(value) ? ms(value as ms.StringValue) : undefined;
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds <= 0)
    throw new Error(`${envName} must be a duration with a unit, such as 15m or 30d (got "${value}")`);

  return Math.floor(milliseconds / 1000);
}

/**
 * Boot check for the JWT lifetimes. Refuses a missing config, an unparseable value,
 * an access token of 5 minutes or less, an order other than
 * `expiresIn < refreshIdle <= refreshMax`, and a `refreshMax` beyond 365 days.
 */
export function validateJwtDurations(jwt: ConfigJwtInterface | undefined): JwtDurations {
  if (!jwt) throw new Error("jwt config is missing (JWT_SECRET, JWT_EXPIRES_IN, JWT_REFRESH_IDLE, JWT_REFRESH_MAX)");

  const expiresInSeconds = parseDuration("JWT_EXPIRES_IN", jwt.expiresIn);
  const refreshIdleSeconds = parseDuration("JWT_REFRESH_IDLE", jwt.refreshIdle);
  const refreshMaxSeconds = parseDuration("JWT_REFRESH_MAX", jwt.refreshMax);

  if (expiresInSeconds <= FIVE_MINUTES_SECONDS)
    throw new Error(`JWT_EXPIRES_IN must be longer than 5 minutes (got "${jwt.expiresIn}")`);

  if (expiresInSeconds >= refreshIdleSeconds)
    throw new Error(
      `JWT_REFRESH_IDLE must be longer than JWT_EXPIRES_IN (got "${jwt.refreshIdle}" and "${jwt.expiresIn}")`,
    );

  if (refreshIdleSeconds > refreshMaxSeconds)
    throw new Error(
      `JWT_REFRESH_MAX must be at least JWT_REFRESH_IDLE (got "${jwt.refreshMax}" and "${jwt.refreshIdle}")`,
    );

  if (refreshMaxSeconds > COOKIE_LIFETIME_SECONDS)
    throw new Error(
      `JWT_REFRESH_MAX must be at most 365d, the refreshToken cookie's lifetime (got "${jwt.refreshMax}")`,
    );

  return { expiresInSeconds, refreshIdleSeconds, refreshMaxSeconds };
}

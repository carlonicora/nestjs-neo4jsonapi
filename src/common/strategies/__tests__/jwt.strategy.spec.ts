import { vi, describe, it, expect, beforeEach, afterEach, type Mocked } from "vitest";
import { HttpException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ClsService } from "nestjs-cls";
import { BaseConfigInterface } from "../../../config/interfaces";
import { JwtStrategy } from "../jwt.strategy";

describe("JwtStrategy", () => {
  let strategy: JwtStrategy;
  let cls: Mocked<ClsService>;
  const req = {} as Request;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T00:00:00Z"));

    cls = { set: vi.fn() } as unknown as Mocked<ClsService>;
    const configService = {
      get: vi.fn(() => ({ secret: "s", expiresIn: "15m", refreshIdle: "30d", refreshMax: "365d" })),
    } as unknown as ConfigService<BaseConfigInterface>;

    strategy = new JwtStrategy(cls, configService);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a payload without expiration and sets the cls userId", async () => {
    const payload = { userId: "u" };

    await expect(strategy.validate(req, payload)).resolves.toBe(payload);
    expect(cls.set).toHaveBeenCalledWith("userId", "u");
  });

  it("refuses a payload whose expiration is past", async () => {
    const promise = strategy.validate(req, { userId: "u", expiration: "2026-12-13T23:59:59.000Z" });

    await expect(promise).rejects.toBeInstanceOf(HttpException);
    await expect(promise).rejects.toMatchObject({ message: "Token expired", status: 401 });
    expect(cls.set).not.toHaveBeenCalled();
  });

  it("accepts a payload whose expiration is in the future", async () => {
    const payload = { userId: "u", expiration: "2026-12-14T00:00:01.000Z" };

    await expect(strategy.validate(req, payload)).resolves.toBe(payload);
    expect(cls.set).toHaveBeenCalledWith("userId", "u");
  });
});

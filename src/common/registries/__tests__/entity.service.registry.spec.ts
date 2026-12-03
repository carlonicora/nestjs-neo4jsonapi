import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EntityServiceRegistry } from "../entity.service.registry";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";

class FakeAccountService extends (AbstractService as any) {}
class OtherAccountService extends (AbstractService as any) {}

describe("EntityServiceRegistry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function serviceWithType(type: string) {
    // Passes `instance instanceof AbstractService`; the registry only reads `model.type`.
    const svc = Object.create(AbstractService.prototype);
    svc.model = { type, nodeName: type, labelName: type };
    return svc;
  }

  function instanceOf(cls: any, type: string) {
    const svc = Object.create(cls.prototype);
    svc.model = { type, nodeName: type, labelName: type };
    return svc;
  }

  function captureBootstrapLog(registry: EntityServiceRegistry): string {
    const spy = vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    registry.onApplicationBootstrap();
    return spy.mock.calls.map((c) => String(c[0])).join("\n");
  }

  it("returns the registered service by type", () => {
    const registry = new EntityServiceRegistry();
    const a = serviceWithType("accounts");
    registry.register("accounts", a);
    expect(registry.get("accounts")).toBe(a);
    expect(registry.get("widgets")).toBeUndefined();
  });

  it("listTypes returns the registered types", () => {
    const registry = new EntityServiceRegistry();
    registry.register("accounts", serviceWithType("accounts"));
    expect(registry.listTypes()).toEqual(["accounts"]);
  });

  it("accepts the same instance twice", () => {
    const registry = new EntityServiceRegistry();
    const a = serviceWithType("accounts");
    registry.register("accounts", a);
    expect(() => registry.register("accounts", a)).not.toThrow();
    expect(registry.get("accounts")).toBe(a);
    const logged = captureBootstrapLog(registry);
    expect(logged.split("accounts -> ").length - 1).toBe(1);
  });

  it("throws when a different instance is registered for the same type", () => {
    const registry = new EntityServiceRegistry();
    registry.register("accounts", instanceOf(FakeAccountService, "accounts"));
    let message = "";
    try {
      registry.register("accounts", instanceOf(OtherAccountService, "accounts"));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("accounts");
    expect(message).toContain("FakeAccountService");
    expect(message).toContain("OtherAccountService");
  });

  it("throws when the service model type differs from the type", () => {
    const registry = new EntityServiceRegistry();
    expect(() => registry.register("accounts", serviceWithType("persons"))).toThrow(/accounts/);
    expect(() => registry.register("accounts", serviceWithType("persons"))).toThrow(/persons/);
  });

  it("throws when the service is missing or not an AbstractService", () => {
    const registry = new EntityServiceRegistry();
    expect(() => registry.register("accounts", undefined as any)).toThrow(/accounts/);
    expect(() => registry.register("accounts", {} as any)).toThrow(/accounts/);
  });

  it("throws after bootstrap", () => {
    const registry = new EntityServiceRegistry();
    captureBootstrapLog(registry);
    expect(() => registry.register("persons", serviceWithType("persons"))).toThrow(/persons/);
  });

  it("logs the type to class map at bootstrap", () => {
    const registry = new EntityServiceRegistry();
    registry.register("accounts", instanceOf(FakeAccountService, "accounts"));
    const logged = captureBootstrapLog(registry);
    expect(logged).toContain("accounts -> FakeAccountService");
  });
});

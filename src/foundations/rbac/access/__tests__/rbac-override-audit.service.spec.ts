import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import { DiscoveryService } from "@nestjs/core";
import { AbstractRepository } from "../../../../core/neo4j/abstracts/abstract.repository";
import { RBAC_GUARDED_METHODS, RbacOverrideAuditService } from "../rbac-override-audit.service";
import { RbacSafeOverride } from "../rbac-safe-override.decorator";

/**
 * The boot check (spec §5.8): a repository on a label with a path that overrides a guarded
 * AbstractRepository method fails boot, naming the label, the class and the method, unless the
 * override is marked @RbacSafeOverride(). The registry is mocked: Exam has a read path, Note none.
 */
const registry = vi.hoisted(() => ({
  warmUp: vi.fn(),
  pathLabels: vi.fn(() => ["Exam"]),
}));

vi.mock("../rbac-access.registry", () => ({ RbacAccessRegistry: registry }));

/** A repository instance with the given label, without running the DI constructor. */
const instanceOf = (type: abstract new (...args: any[]) => unknown, labelName: string): unknown =>
  Object.assign(Object.create(type.prototype), { descriptor: { model: { labelName } } });

const makeService = (instances: unknown[]) => {
  const discovery: Mocked<Pick<DiscoveryService, "getProviders">> = {
    getProviders: vi.fn(() => instances.map((instance) => ({ instance })) as any),
  };
  return new RbacOverrideAuditService(discovery as unknown as DiscoveryService);
};

/** A subclass of AbstractRepository whose prototype has its own `method`. */
const overriding = (method: string, marked = false) => {
  class ExamRepository extends (AbstractRepository as any) {}
  const fn = function (this: unknown) {
    return undefined;
  };
  Object.defineProperty(ExamRepository.prototype, method, { value: fn, writable: true, configurable: true });
  if (marked) {
    const descriptor = Object.getOwnPropertyDescriptor(ExamRepository.prototype, method)!;
    RbacSafeOverride()(ExamRepository.prototype, method, descriptor);
  }
  return ExamRepository;
};

describe("RbacOverrideAuditService", () => {
  beforeEach(() => {
    registry.warmUp.mockClear();
    registry.pathLabels.mockReturnValue(["Exam"]);
  });

  it("guards the twelve methods the spec names", () => {
    expect([...RBAC_GUARDED_METHODS].sort()).toEqual(
      [
        "buildDefaultMatch",
        "find",
        "findById",
        "findByIds",
        "findByRelated",
        "findByRelatedEdge",
        "create",
        "put",
        "patch",
        "delete",
        "addToRelationship",
        "removeFromRelationship",
      ].sort(),
    );
  });

  for (const method of [
    "buildDefaultMatch",
    "find",
    "findById",
    "findByIds",
    "findByRelated",
    "findByRelatedEdge",
    "create",
    "put",
    "patch",
    "delete",
    "addToRelationship",
    "removeFromRelationship",
  ]) {
    it(`fails boot when a repository on a path label overrides ${method}`, async () => {
      const service = makeService([instanceOf(overriding(method), "Exam")]);

      const promise = service.onApplicationBootstrap();

      await expect(promise).rejects.toThrow(/Exam/);
      await expect(promise).rejects.toThrow(`ExamRepository.${method}`);
    });
  }

  it("accepts an override marked @RbacSafeOverride()", async () => {
    const service = makeService([instanceOf(overriding("put", true), "Exam")]);
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it("accepts an override on a label with no path", async () => {
    const service = makeService([instanceOf(overriding("put"), "Note")]);
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it("reports an override in the middle of a two-level subclass chain", async () => {
    class MiddleRepository extends (AbstractRepository as any) {
      put() {
        return undefined;
      }
    }
    class LeafRepository extends MiddleRepository {}

    const service = makeService([instanceOf(LeafRepository, "Exam")]);

    await expect(service.onApplicationBootstrap()).rejects.toThrow("Exam MiddleRepository.put");
  });

  it("ignores providers that are not repositories", async () => {
    const service = makeService([undefined, { put: () => undefined }, "value"]);
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it("calls RbacAccessRegistry.warmUp", async () => {
    const service = makeService([]);
    await service.onApplicationBootstrap();
    expect(registry.warmUp).toHaveBeenCalledTimes(1);
    expect(registry.warmUp).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(Function), warn: expect.any(Function) }),
    );
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import type { CacheService } from "../../../../core/cache/services/cache.service";
import { RbacCacheInvalidator } from "../rbac-cache.invalidator";

/**
 * Matrix used by these tests (adhstudy shape, D-4):
 * - Topic read path `subject.student` over (Topic)<-[:HAS_TOPIC]-(Subject)<-[:ENROLLED_IN]-(User)
 * - Subject read path `student` over (Subject)<-[:ENROLLED_IN]-(User)
 * User has no path.
 */
const { registry, descriptors } = vi.hoisted(() => {
  const state = {
    pathLabels: ["Topic", "Subject"] as string[],
    hops: [
      { pathLabel: "Topic", relationship: "HAS_TOPIC", ends: ["Topic", "Subject"] },
      { pathLabel: "Topic", relationship: "ENROLLED_IN", ends: ["Subject", "User"] },
      { pathLabel: "Subject", relationship: "ENROLLED_IN", ends: ["Subject", "User"] },
    ],
  };
  const registry = {
    state,
    pathLabels: () => [...state.pathLabels],
    dependentPathLabels: (params: { label: string; relationshipTypes: readonly string[] }) => {
      const result: string[] = [];
      for (const hop of state.hops)
        if (
          hop.ends.includes(params.label) &&
          params.relationshipTypes.includes(hop.relationship) &&
          !result.includes(hop.pathLabel)
        )
          result.push(hop.pathLabel);
      return result;
    },
  };
  const descriptors: Record<string, any[]> = {
    Topic: [{ isProjection: false, model: { endpoint: "topics" } }],
    Subject: [
      { isProjection: false, model: { endpoint: "subjects" } },
      { isProjection: true, model: { endpoint: "subject-lookups" } },
      { isProjection: false, model: { endpoint: "subjects" } },
    ],
    User: [{ isProjection: false, model: { endpoint: "users" } }],
  };
  return { registry, descriptors };
});

vi.mock("../rbac-access.registry", () => ({
  RbacAccessRegistry: {
    pathLabels: vi.fn(() => registry.pathLabels()),
    dependentPathLabels: vi.fn((params: any) => registry.dependentPathLabels(params)),
  },
}));

vi.mock("../../../../common/registries/entity-descriptor.registry", () => ({
  entityDescriptorRegistry: {
    getByLabel: vi.fn((label: string) => descriptors[label] ?? []),
  },
}));

describe("RbacCacheInvalidator", () => {
  let cacheService: Mocked<Pick<CacheService, "invalidateByType">>;
  let invalidator: RbacCacheInvalidator;

  beforeEach(() => {
    registry.state.pathLabels = ["Topic", "Subject"];
    cacheService = { invalidateByType: vi.fn().mockResolvedValue(undefined) };
    invalidator = new RbacCacheInvalidator(cacheService as unknown as CacheService);
  });

  const clearedTypes = () => cacheService.invalidateByType.mock.calls.map(([type]) => type).sort();

  it("clears every dependent path label by type", async () => {
    await invalidator.afterWrite({ label: "Subject", relationshipTypes: ["ENROLLED_IN"] });

    expect(clearedTypes()).toEqual(["subjects", "topics"]);
  });

  it("a property-only write on a path label clears nothing", async () => {
    await invalidator.afterWrite({ label: "Subject", relationshipTypes: [] });

    expect(cacheService.invalidateByType).not.toHaveBeenCalled();
  });

  it("a write of a relationship the written label's path does not start with clears only its dependents", async () => {
    await invalidator.afterWrite({ label: "Subject", relationshipTypes: ["HAS_TOPIC"] });

    expect(clearedTypes()).toEqual(["topics"]);
  });

  it("a User write that changed no relationship clears nothing", async () => {
    await invalidator.afterWrite({ label: "User", relationshipTypes: [] });

    expect(cacheService.invalidateByType).not.toHaveBeenCalled();
  });

  it("no path in the matrix → no call", async () => {
    registry.state.pathLabels = [];
    const saved = registry.state.hops;
    registry.state.hops = [];
    try {
      await invalidator.afterWrite({ label: "Subject", relationshipTypes: ["ENROLLED_IN"] });
    } finally {
      registry.state.hops = saved;
    }

    expect(cacheService.invalidateByType).not.toHaveBeenCalled();
  });

  it("a cache error is logged, not thrown", async () => {
    cacheService.invalidateByType.mockRejectedValueOnce(new Error("redis down"));
    const errorSpy = vi.spyOn((invalidator as any).logger, "error").mockImplementation(() => undefined);

    await expect(
      invalidator.afterWrite({ label: "Subject", relationshipTypes: ["ENROLLED_IN"] }),
    ).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalled();
    expect(cacheService.invalidateByType).toHaveBeenCalledTimes(2);
  });
});

import { describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import type { ClsService } from "nestjs-cls";
import type { RbacPermissionService } from "../rbac-permission.service";
import { ModuleFieldAccessResolver } from "../module-field-access.resolver";

const build = (userId: string | undefined) => {
  const cls = {
    isActive: vi.fn().mockReturnValue(true),
    get: vi.fn().mockReturnValue(userId),
  } as unknown as ClsService;
  const permissions = { can: vi.fn().mockResolvedValue(false) } as unknown as Mocked<RbacPermissionService>;
  return { resolver: new ModuleFieldAccessResolver(permissions, cls), permissions };
};

describe("ModuleFieldAccessResolver", () => {
  it("allows when CLS has no userId", async () => {
    const { resolver, permissions } = build(undefined);

    await expect(resolver.allows({ moduleId: "m-1", action: "read" })).resolves.toBe(true);
    expect(permissions.can).not.toHaveBeenCalled();
  });

  it("delegates to RbacPermissionService.can with the CLS userId", async () => {
    const { resolver, permissions } = build("u");

    await expect(resolver.allows({ moduleId: "m-1", action: "read" })).resolves.toBe(false);
    expect(permissions.can).toHaveBeenCalledWith({ userId: "u", moduleId: "m-1", action: "read" });
  });
});

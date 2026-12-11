import { describe, it, expect, beforeEach, vi } from "vitest";
import { RbacPermissionService } from "./rbac-permission.service";

describe("RbacPermissionService", () => {
  let service: RbacPermissionService;
  const repo = { findEffectivePermissionsForUser: vi.fn() };
  const cls = { isActive: () => true, get: vi.fn(() => "company-cls") };

  beforeEach(() => {
    repo.findEffectivePermissionsForUser.mockReset();
    service = new RbacPermissionService(repo as any);
  });

  it("allows when the effective flag for the action is true", async () => {
    repo.findEffectivePermissionsForUser.mockResolvedValue(
      new Map([["mod-orders", { read: true, create: true, update: false, delete: false }]]),
    );
    await expect(service.can({ userId: "u1", moduleId: "mod-orders", action: "create" })).resolves.toBe(true);
    await expect(service.can({ userId: "u1", moduleId: "mod-orders", action: "update" })).resolves.toBe(false);
  });

  it("denies unknown modules", async () => {
    repo.findEffectivePermissionsForUser.mockResolvedValue(new Map());
    await expect(service.can({ userId: "u1", moduleId: "nope", action: "read" })).resolves.toBe(false);
  });

  it("passes the CLS company to the repository", async () => {
    service = new RbacPermissionService(repo as any, undefined, cls as any, false);
    repo.findEffectivePermissionsForUser.mockResolvedValue(
      new Map([["m1", { read: true, create: false, update: false, delete: false }]]),
    );
    await expect(service.can({ userId: "u1", moduleId: "m1", action: "read" })).resolves.toBe(true);
    expect(repo.findEffectivePermissionsForUser).toHaveBeenCalledWith("u1", "company-cls");
  });

  it("an explicit companyId wins over CLS", async () => {
    service = new RbacPermissionService(repo as any, undefined, cls as any, false);
    repo.findEffectivePermissionsForUser.mockResolvedValue(new Map());
    await service.can({ userId: "u1", moduleId: "m1", action: "read", companyId: "company-run" });
    expect(repo.findEffectivePermissionsForUser).toHaveBeenCalledWith("u1", "company-run");
  });

  it("gate on: an explicit companyId reaches allows", async () => {
    const modulePermissions = { allows: vi.fn().mockResolvedValue(true) };
    service = new RbacPermissionService(repo as any, modulePermissions as any, cls as any, true);
    await service.can({ userId: "u1", moduleId: "m1", action: "update", companyId: "company-run" });
    expect(modulePermissions.allows).toHaveBeenCalledWith({
      userId: "u1",
      companyId: "company-run",
      moduleId: "m1",
      action: "update",
    });
  });

  it("no CLS and no companyId: legacy binding", async () => {
    service = new RbacPermissionService(repo as any);
    repo.findEffectivePermissionsForUser.mockResolvedValue(new Map());
    await service.can({ userId: "u1", moduleId: "m1", action: "read" });
    expect(repo.findEffectivePermissionsForUser).toHaveBeenCalledWith("u1", undefined);
  });
});

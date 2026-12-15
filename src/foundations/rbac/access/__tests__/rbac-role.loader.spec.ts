import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import { ClsService } from "nestjs-cls";
import { RbacPermissionRepository } from "../../repositories/rbac-permission.repository";
import { RbacAccessRegistry } from "../rbac-access.registry";
import { RbacRoleLoader } from "../rbac-role.loader";

const PATH_MATRIX = { "m-exam": { default: [{ action: "read" as const, scope: "student" }] } };
const NO_PATH_MATRIX = {
  "m-exam": { default: [{ action: "read" as const, scope: true as const }], "role-1": [] },
};

describe("RbacRoleLoader", () => {
  let store: Record<string, unknown>;
  let cls: Mocked<Pick<ClsService, "get" | "set">>;
  let repository: Mocked<Pick<RbacPermissionRepository, "findRoleIdsForUser">>;
  let loader: RbacRoleLoader;

  afterEach(() => {
    RbacAccessRegistry.reset();
  });

  beforeEach(() => {
    RbacAccessRegistry.configure({ rbac: PATH_MATRIX, moduleIds: { Exam: "m-exam" } });
    store = {};
    cls = {
      get: vi.fn((key: string) => store[key]) as any,
      set: vi.fn((key: string, value: unknown) => {
        store[key] = value;
      }) as any,
    };
    repository = { findRoleIdsForUser: vi.fn().mockResolvedValue(["r1"]) };
    loader = new RbacRoleLoader(cls as unknown as ClsService, repository as unknown as RbacPermissionRepository);
  });

  it("sets rbacRoles from the repository for the CLS user and company", async () => {
    store.userId = "u1";
    store.companyId = "c1";

    await loader.load();

    expect(repository.findRoleIdsForUser).toHaveBeenCalledWith({ userId: "u1", companyId: "c1" });
    expect(cls.set).toHaveBeenCalledWith("rbacRoles", ["r1"]);
  });

  it("passes companyId null when CLS has none", async () => {
    store.userId = "u1";

    await loader.load();

    expect(repository.findRoleIdsForUser).toHaveBeenCalledWith({ userId: "u1", companyId: null });
  });

  it("uses the x-companyid company a platform Administrator selected", async () => {
    // JwtAuthGuard.handleRequest puts the header's company in CLS for a platform Administrator.
    store.userId = "admin-1";
    store.companyId = "header-company";

    await loader.load();

    expect(repository.findRoleIdsForUser).toHaveBeenCalledWith({ userId: "admin-1", companyId: "header-company" });
  });

  it("uses the OAuth token's company", async () => {
    // OAuthTokenGuard puts tokenData.companyId in CLS.
    store.userId = "u1";
    store.companyId = "oauth-company";

    await loader.load();

    expect(repository.findRoleIdsForUser).toHaveBeenCalledWith({ userId: "u1", companyId: "oauth-company" });
  });

  it("does nothing without a CLS userId", async () => {
    store.companyId = "c1";

    await loader.load();

    expect(repository.findRoleIdsForUser).not.toHaveBeenCalled();
    expect(cls.set).not.toHaveBeenCalled();
  });

  it("does nothing when the matrix has no path", async () => {
    RbacAccessRegistry.configure({ rbac: NO_PATH_MATRIX, moduleIds: { Exam: "m-exam" } });
    store.userId = "u1";
    store.companyId = "c1";

    await loader.load();

    expect(repository.findRoleIdsForUser).not.toHaveBeenCalled();
    expect(cls.set).not.toHaveBeenCalled();
  });
});

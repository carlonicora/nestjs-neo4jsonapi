import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RbacAccessRegistry } from "../access/rbac-access.registry";
import { RbacDevController } from "../controllers/rbac-dev.controller";
import { RbacModule } from "../rbac.module";
import { RBAC_IMPORT_LINES_TOKEN } from "../rbac.tokens";

const IMPORT_LINES = [
  `import { RoleId, ModuleId } from "@your-app/shared";`,
  `import { perm, defineRbac } from "@carlonicora/nestjs-neo4jsonapi";`,
  `import { MODULE_USER_PATHS } from "../features/rbac/module-relationships.map";`,
];

describe("RbacModule.register importLines", () => {
  beforeEach(() => {
    // register() configures a process-wide registry; keep it untouched for other specs.
    vi.spyOn(RbacAccessRegistry, "configure").mockImplementation(() => undefined);
    vi.stubEnv("NODE_ENV", "development");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["missing", undefined],
    ["empty", []],
  ])("throws when devMode is on and importLines is %s", (_label, importLines) => {
    expect(() => RbacModule.register({ moduleUserPaths: {}, devMode: true, importLines })).toThrow(
      /RbacModule\.register: importLines is required when devMode is on/,
    );
  });

  it("mounts the dev controller and provides the import lines when devMode is on", () => {
    const mod = RbacModule.register({ moduleUserPaths: {}, devMode: true, importLines: IMPORT_LINES });
    expect(mod.controllers).toContain(RbacDevController);
    expect(mod.providers).toContainEqual({ provide: RBAC_IMPORT_LINES_TOKEN, useValue: IMPORT_LINES });
  });

  it("does not require importLines when devMode is off", () => {
    const mod = RbacModule.register({ moduleUserPaths: {} });
    expect(mod.controllers).not.toContain(RbacDevController);
  });

  it("does not require importLines in production, where the dev controller is never mounted", () => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = RbacModule.register({ moduleUserPaths: {}, devMode: true });
    expect(mod.controllers).not.toContain(RbacDevController);
  });
});

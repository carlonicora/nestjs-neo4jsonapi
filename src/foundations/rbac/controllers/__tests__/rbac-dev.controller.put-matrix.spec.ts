import { afterEach, describe, expect, it, vi } from "vitest";

const { serializeMatrixToTs, writeFileSync } = vi.hoisted(() => ({
  serializeMatrixToTs: vi.fn(async () => "// generated\n"),
  writeFileSync: vi.fn(),
}));

vi.mock("../../serializer/matrix-to-ts", () => ({ serializeMatrixToTs }));
vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return { ...actual, writeFileSync };
});

import { RbacDevController } from "../rbac-dev.controller";

describe("RbacDevController.putMatrix", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("writes the app's import lines as the file header", async () => {
    const importLines = [`import { RoleId, ModuleId } from "@your-app/shared";`];
    const controller = new RbacDevController(null, null, importLines);

    await controller.putMatrix({
      data: {
        type: "rbac-matrix",
        attributes: {
          matrix: {},
          roleNames: { r: "Role" },
          moduleNames: { m: "Module" },
          outputPath: "apps/api/src/rbac/permissions.ts",
        },
      },
    });

    expect(serializeMatrixToTs).toHaveBeenCalledWith(
      {},
      { roleNames: { r: "Role" }, moduleNames: { m: "Module" }, importLines },
    );
    expect(writeFileSync).toHaveBeenCalledWith(expect.stringMatching(/permissions\.ts$/), "// generated\n");
  });
});

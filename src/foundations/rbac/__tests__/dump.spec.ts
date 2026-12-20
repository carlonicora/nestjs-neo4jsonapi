import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { Driver } from "neo4j-driver";
import { afterEach, describe, expect, it } from "vitest";
import { dumpRbacMatrix } from "../dump";

function fakeDriver(): Driver {
  const record = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });
  return {
    session: () => ({
      run: async (query: string) =>
        query.includes("HAS_PERMISSIONS")
          ? { records: [] }
          : { records: [record({ id: "mod-a", permissions: JSON.stringify([{ type: "read", value: true }]) })] },
      close: async () => undefined,
    }),
  } as unknown as Driver;
}

describe("dumpRbacMatrix", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("writes the supplied import lines, in order, as the file header", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rbac-dump-"));
    const importLines = [
      `import { RoleId, ModuleId } from "@your-app/shared";`,
      `import { perm, defineRbac } from "@carlonicora/nestjs-neo4jsonapi";`,
      `import { MODULE_USER_PATHS } from "../features/rbac/module-relationships.map";`,
    ];

    const result = await dumpRbacMatrix({
      driver: fakeDriver(),
      roleNames: { "role-admin": "Administrator" },
      moduleNames: { "mod-a": "Part" },
      administratorRoleId: "role-admin",
      outputPath: path.join(dir, "permissions.ts"),
      importLines,
    });

    const source = fs.readFileSync(result.path, "utf8");
    const positions = importLines.map((line) => source.indexOf(line));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(source).toContain("[ModuleId.Part]");
  });
});

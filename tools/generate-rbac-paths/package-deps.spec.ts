import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";

// The bin `generate-rbac-paths` requires commander at runtime, so apps that run
// it from the published package need commander installed with the library.
describe("library package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));

  it("declares commander as a runtime dependency", () => {
    expect(pkg.dependencies.commander).toBe("^15.1.0");
  });

  it("does not declare commander as a devDependency", () => {
    expect(pkg.devDependencies).not.toHaveProperty("commander");
  });
});

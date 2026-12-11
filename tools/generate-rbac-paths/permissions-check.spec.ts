import { describe, expect, it } from "vitest";
import { findUnknownPermissionPaths } from "./permissions-check";

describe("findUnknownPermissionPaths", () => {
  const matrix = {
    m1: {
      default: [{ action: "read", scope: "owner | users" }],
      r1: [
        { action: "update", scope: "id" },
        { action: "delete", scope: true as const },
      ],
    },
  };

  it("lists every scoped alternative that is neither id nor in the module's list", () => {
    expect(findUnknownPermissionPaths(matrix, { m1: ["owner"] })).toEqual({ m1: ["users"] });
  });

  it("treats every non-id alternative of a module absent from the map as unknown", () => {
    expect(findUnknownPermissionPaths(matrix, {})).toEqual({ m1: ["owner", "users"] });
  });

  it("drops empty alternatives", () => {
    expect(
      findUnknownPermissionPaths({ m1: { default: [{ action: "read", scope: "owner||" }] } }, { m1: ["owner"] }),
    ).toEqual({});
  });
});

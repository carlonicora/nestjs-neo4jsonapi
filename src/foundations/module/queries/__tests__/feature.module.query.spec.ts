import { describe, expect, it } from "vitest";
import { effectivePermissionCypher, modulePermissionResolutionQuery } from "../feature.module.query";

describe("feature.module.query", () => {
  it("effectivePermissionCypher unions string alternatives", () => {
    const cypher = effectivePermissionCypher("readValues");
    expect(cypher).toContain("any(x IN readValues WHERE x = true)");
    expect(cypher).toContain("split(");
    expect(cypher).toContain("apoc.coll.sort(apoc.coll.toSet(");
    expect(cypher).toContain("apoc.text.join(");
    expect(cypher).toContain("coalesce(head(readValues), false)");
  });

  it("the resolution query uses it for all four actions", () => {
    for (const v of ["createValues", "readValues", "updateValues", "deleteValues"])
      expect(modulePermissionResolutionQuery).toContain(effectivePermissionCypher(v));
    expect(modulePermissionResolutionQuery).not.toContain("THEN head([x IN");
  });
});

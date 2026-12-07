import { describe, expect, it } from "vitest";
import type { CatalogField } from "../../interfaces/graph.catalog.interface";
import { allowedFilterOperators, TYPE_TO_OP_ALLOWED } from "../filter-operators";

const field = (type: string): CatalogField => ({
  name: "f",
  type,
  description: "A field.",
  filterable: true,
  sortable: true,
});

describe("filter-operators — time", () => {
  it("gives a time field the same operators as a date field", () => {
    expect(TYPE_TO_OP_ALLOWED.time).toEqual(TYPE_TO_OP_ALLOWED.date);
  });

  it("allows range operators and refuses like on a time field", () => {
    const allowed = allowedFilterOperators(field("time"), undefined);
    expect(allowed).toEqual(expect.arrayContaining(["eq", "ne", "gt", "gte", "lt", "lte", "isNull", "isNotNull"]));
    expect(allowed).not.toContain("like");
    expect(allowed).not.toContain("in");
  });
});

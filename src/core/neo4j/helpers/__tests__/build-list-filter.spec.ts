import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import type { ListFilterDefinition, ListFilterDefinitions } from "../../types/list.query";
import { buildListFilterCondition } from "../build-list-filter";

const ID_A = "0b8f1d5e-3c1a-4a52-9d3c-1f0a2b3c4d5e";
const ID_B = "1C9F2E6F-4D2B-4B63-8E4D-2A1B3C4D5E6F";

const definitions: ListFilterDefinitions = {
  account: { kind: "record", path: [{ relationship: "FOR", label: "Account" }] },
  status: { kind: "values", field: "status", values: ["draft", "sent", "paid"] },
  active: { kind: "boolean", field: "active" },
  period: { kind: "period", field: "expected_delivery_date" },
  moment: { kind: "period", field: "sent_at" },
  span: { kind: "period", start: "starts_on", end: "ends_at" },
  condition: {
    kind: "condition",
    conditions: {
      overdue: (alias) => `${alias}.due < date() OR ${alias}.late = true`,
      mine: (alias) => `EXISTS { MATCH (${alias})<-[:ASSIGNED]-(:User {id: $currentUserId}) }`,
    },
  },
};

const fieldTypes = {
  status: "string",
  expected_delivery_date: "date",
  sent_at: "datetime",
  starts_on: "date",
  ends_at: "datetime",
  total: "number",
};

const build = (query: unknown, over: ListFilterDefinitions = definitions, nodeAlias = "order") =>
  buildListFilterCondition({ definitions: over, query, nodeAlias, fieldTypes });

/** The same filters as Fastify's flat keys and as a parser that nests them. */
const shapes: [string, (filters: Record<string, unknown>) => Record<string, unknown>][] = [
  [
    "flat keys",
    (filters) => Object.fromEntries(Object.entries(filters).map(([name, value]) => [`filter[${name}]`, value])),
  ],
  ["nested keys", (filters) => ({ filter: Object.fromEntries(Object.entries(filters)) })],
];

describe.each(shapes)("buildListFilterCondition with %s", (_label, shape) => {
  it("binds the values of a status-like field", () => {
    expect(build(shape({ status: "draft,sent" }))).toEqual({
      clause: "order.status IN $listFilter_status",
      params: { listFilter_status: ["draft", "sent"] },
    });
  });

  it.each([
    ["true", true],
    ["false", false],
  ])("binds the boolean %s", (value, bound) => {
    expect(build(shape({ active: value }))).toEqual({
      clause: "order.active = $listFilter_active",
      params: { listFilter_active: bound },
    });
  });

  it("adds no condition when both booleans are named", () => {
    expect(build(shape({ active: "true,false" }))).toBeUndefined();
  });

  it.each([true, false])("counts a missing boolean as the declared %s", (empty) => {
    expect(build(shape({ active: "false" }), { active: { kind: "boolean", field: "active", empty } }, "o")).toEqual({
      clause: `coalesce(o.active, ${empty}) = $listFilter_active`,
      params: { listFilter_active: false },
    });
  });

  it("matches a record one step away", () => {
    expect(build(shape({ account: `${ID_A},${ID_B}` }))).toEqual({
      clause:
        "EXISTS { MATCH (order)-[:FOR]->(listFilterNode:Account) WHERE listFilterNode.id IN $listFilter_account }",
      params: { listFilter_account: [ID_A, ID_B] },
    });
  });

  it("matches a record two steps away", () => {
    const supplier: ListFilterDefinition = {
      kind: "record",
      path: [
        { relationship: "RECEIVES", label: "PurchaseOrder" },
        { relationship: "ORDERED_FROM", direction: "out", label: "Account" },
      ],
    };
    expect(build(shape({ supplier: ID_A }), { supplier }, "gr")?.clause).toBe(
      "EXISTS { MATCH (gr)-[:RECEIVES]->(:PurchaseOrder)-[:ORDERED_FROM]->(listFilterNode:Account) WHERE listFilterNode.id IN $listFilter_supplier }",
    );
  });

  it("turns the arrow of an incoming step", () => {
    const owner: ListFilterDefinition = {
      kind: "record",
      path: [{ relationship: "OWNS", direction: "in", label: "User" }],
    };
    expect(build(shape({ owner: ID_A }), { owner })?.clause).toBe(
      "EXISTS { MATCH (order)<-[:OWNS]-(listFilterNode:User) WHERE listFilterNode.id IN $listFilter_owner }",
    );
  });

  it("compares a date field with both days included", () => {
    expect(build(shape({ period: "2026-01-01,2026-01-31" }))).toEqual({
      clause:
        "order.expected_delivery_date >= date($listFilter_period_from) AND order.expected_delivery_date <= date($listFilter_period_to)",
      params: { listFilter_period_from: "2026-01-01", listFilter_period_to: "2026-01-31" },
    });
  });

  it("accepts a period of one day", () => {
    expect(build(shape({ period: "2028-02-29,2028-02-29" }))?.params).toEqual({
      listFilter_period_from: "2028-02-29",
      listFilter_period_to: "2028-02-29",
    });
  });

  it("compares a datetime field up to the end of the last UTC day", () => {
    expect(build(shape({ moment: "2026-01-01,2026-01-31" }))?.clause).toBe(
      "order.sent_at >= datetime($listFilter_moment_from + 'T00:00:00Z') AND order.sent_at < datetime($listFilter_moment_to + 'T00:00:00Z') + duration({days: 1})",
    );
  });

  it.each(["createdAt", "updatedAt"])("treats %s as a datetime, whatever the field types say", (field) => {
    const input = {
      definitions: { made: { kind: "period", field } } as ListFilterDefinitions,
      query: shape({ made: "2026-01-01,2026-01-31" }),
      nodeAlias: "order",
    };
    const expected = `order.${field} >= datetime($listFilter_made_from + 'T00:00:00Z') AND order.${field} < datetime($listFilter_made_to + 'T00:00:00Z') + duration({days: 1})`;
    expect(buildListFilterCondition({ ...input, fieldTypes: {} })?.clause).toBe(expected);
    expect(buildListFilterCondition({ ...input, fieldTypes: { [field]: "date" } })?.clause).toBe(expected);
  });

  it("overlaps a start and end pair with the period, casting each side by its own type", () => {
    const from = "$listFilter_span_from";
    const to = "$listFilter_span_to";
    expect(build(shape({ span: "2026-01-01,2026-01-31" }), definitions, "wo")).toEqual({
      clause:
        `(wo.starts_on <= date(${to}) OR wo.ends_at < datetime(${to} + 'T00:00:00Z') + duration({days: 1}))` +
        ` AND (wo.starts_on >= date(${from}) OR wo.ends_at >= datetime(${from} + 'T00:00:00Z'))`,
      params: { listFilter_span_from: "2026-01-01", listFilter_span_to: "2026-01-31" },
    });
  });

  it("puts a condition's clause in parentheses and binds nothing", () => {
    expect(build(shape({ condition: "overdue" }))).toEqual({
      clause: "(order.due < date() OR order.late = true)",
      params: {},
    });
  });

  it("joins two filters with AND", () => {
    expect(build(shape({ status: "draft", condition: "overdue" }))).toEqual({
      clause: "order.status IN $listFilter_status AND (order.due < date() OR order.late = true)",
      params: { listFilter_status: ["draft"] },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["an undeclared name", { colour: "red" }],
    ["constructor", { constructor: "draft" }],
    ["__proto__", Object.fromEntries([["__proto__", "draft"]])],
    ["an empty value", { status: "" }],
    ["an unknown status beside a known one", { status: "draft,lost" }],
    ["a repeated key", { status: ["draft", "sent"] }],
    ["a nested object", { status: { eq: "draft" } }],
    ["an empty item", { status: "draft," }],
    ["an unknown boolean", { active: "yes" }],
    ["a malformed id", { account: "not-an-id" }],
    ["a malformed id beside a good one", { account: `${ID_A},x` }],
    ["51 ids", { account: Array.from({ length: 51 }, () => ID_A).join(",") }],
    ["a day that does not exist", { period: "2026-02-01,2026-02-30" }],
    ["a date with a time after it", { period: "2026-01-01T10:00:00Z,2026-01-31" }],
    ["a datetime field given a time", { moment: "2026-01-01T10:00:00Z,2026-01-31" }],
    ["one date", { period: "2026-01-01" }],
    ["three dates", { period: "2026-01-01,2026-01-02,2026-01-03" }],
    ["an end before the start", { period: "2026-01-31,2026-01-01" }],
    ["an unknown condition", { condition: "late" }],
    ["an inherited condition name", { condition: "toString" }],
    ["two conditions", { condition: "overdue,mine" }],
  ])("refuses %s", (_case, filters) => {
    const run = () => build(shape(filters));
    expect(run).toThrow(BadRequestException);
    expect(run).toThrow("Invalid filter");
  });

  it("accepts 50 ids", () => {
    expect(() => build(shape({ account: Array.from({ length: 50 }, () => ID_A).join(",") }))).not.toThrow();
  });

  it.each<[string, ListFilterDefinition, string]>([
    ["a period on a number field", { kind: "period", field: "total" }, "2026-01-01,2026-01-31"],
    ["a period on an unknown field", { kind: "period", field: "nothing" }, "2026-01-01,2026-01-31"],
    ["a pair with one non-date side", { kind: "period", start: "starts_on", end: "total" }, "2026-01-01,2026-01-31"],
    ["a bad field name", { kind: "values", field: "status) OR (1=1", values: ["a"] }, "a"],
    ["a bad boolean field name", { kind: "boolean", field: "is active" }, "true"],
    ["a bad relationship", { kind: "record", path: [{ relationship: "FOR]", label: "Account" }] }, ID_A],
    ["a bad label", { kind: "record", path: [{ relationship: "FOR", label: "Acc ount" }] }, ID_A],
    ["an empty path", { kind: "record", path: [] }, ID_A],
  ])("throws a plain Error for %s in the declaration", (_case, definition, value) => {
    let error: unknown;
    try {
      build(shape({ bad: value }), { bad: definition });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(BadRequestException);
  });
});

describe("buildListFilterCondition", () => {
  it.each([
    ["no query", undefined],
    ["an empty query", {}],
    ["other keys only", { search: "x", "page[size]": "25", filters: "x", filterName: "y" }],
    ["an undefined filter", { filter: undefined }],
    ["an empty filter object", { filter: {} }],
  ])("returns undefined with %s", (_case, query) => {
    expect(build(query)).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ["filter as a plain string", { filter: "draft" }],
    ["filter as a list", { filter: ["draft"] }],
    ["a key with two names", { "filter[status][in]": "draft" }],
    ["a key with an empty name", { "filter[]": "draft" }],
    ["a key that is not closed", { "filter[status": "draft" }],
    ["a name sent both flat and nested", { "filter[status]": "draft", filter: { status: "sent" } }],
  ])("refuses %s", (_case, query) => {
    expect(() => build(query)).toThrow(new BadRequestException("Invalid filter"));
  });

  it("throws a plain Error for a bad alias or a bad filter name", () => {
    expect(() => build({ "filter[status]": "draft" }, definitions, "a b")).toThrow("identifier");
    expect(() => build({ "filter[a-b]": "true" }, { "a-b": { kind: "boolean", field: "active" } })).toThrow(
      "identifier",
    );
  });
});

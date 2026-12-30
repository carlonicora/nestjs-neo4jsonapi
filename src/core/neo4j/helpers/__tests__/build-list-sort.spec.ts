import { describe, expect, it } from "vitest";
import type { ListSortRule, ListSortRules } from "../../types/list.query";
import { buildListSortExpressions } from "../build-list-sort";
import { buildListOrderByClause, codeOrderBy } from "../build-order-by";

const NUMBER_KEY = "CASE WHEN order.number IS NULL OR order.number = '' THEN null ELSE toLower(order.number) END";
const ACCOUNT_KEY =
  "head([(order)-[:FOR]->(listSortNode:Account) WHERE listSortNode.name <> '' | toLower(listSortNode.name)])";
const STATUS_KEY = "CASE order.status WHEN 'draft' THEN 0 WHEN 'sent' THEN 1 WHEN 'in-review_2' THEN 2 ELSE null END";
const LOAN_KEY = "CASE WHEN coalesce(order.is_loan, false) = false THEN 0 ELSE 1 END";

const rules: ListSortRules = {
  account: { kind: "related", path: [{ relationship: "FOR", label: "Account" }], property: "name" },
  status: { kind: "rank", field: "status", values: ["draft", "sent", "in-review_2"] },
  is_loan: { kind: "boolean", field: "is_loan", first: false, empty: false },
};
const sortableFields = { number: "string", subtotal_amount: "number", expected_delivery_date: "date" };

const build = (over: ListSortRules = rules, fields: Record<string, string> = sortableFields, nodeAlias = "order") =>
  buildListSortExpressions({ nodeAlias, rules: over, sortableFields: fields });

const body = (key: string) => `${key} IS NULL, ${key}`;

describe("buildListSortExpressions", () => {
  it("sorts an own text field without case, an empty text counting as no value", () => {
    expect(build().number).toBe(body(NUMBER_KEY));
  });

  it("sorts an own number or date field by its value", () => {
    const expressions = build();
    expect(expressions.subtotal_amount).toBe(body("order.subtotal_amount"));
    expect(expressions.expected_delivery_date).toBe(body("order.expected_delivery_date"));
  });

  it("sorts by a property of a related record", () => {
    expect(build().account).toBe(body(ACCOUNT_KEY));
  });

  it("follows a path of two steps, either way", () => {
    const supplier: ListSortRule = {
      kind: "related",
      path: [
        { relationship: "RECEIVES", label: "PurchaseOrder" },
        { relationship: "SUPPLIES", direction: "in", label: "Account" },
      ],
      property: "name",
    };
    expect(build({ supplier }, {}, "gr").supplier).toBe(
      body(
        "head([(gr)-[:RECEIVES]->(:PurchaseOrder)<-[:SUPPLIES]-(listSortNode:Account) WHERE listSortNode.name <> '' | toLower(listSortNode.name)])",
      ),
    );
  });

  it("ranks declared values in order, anything else as no value", () => {
    expect(build().status).toBe(body(STATUS_KEY));
  });

  it("puts the declared boolean first and counts a missing one as declared", () => {
    expect(build().is_loan).toBe(body(LOAN_KEY));
    expect(build({ active: { kind: "boolean", field: "active", first: true, empty: false } }).active).toBe(
      body("CASE WHEN coalesce(order.active, false) = true THEN 0 ELSE 1 END"),
    );
  });

  it("lets a rule win over a field of the same name", () => {
    expect(build(rules, { status: "string" }).status).toBe(body(STATUS_KEY));
  });

  it("never writes a brace, which would break the total", () => {
    const expressions = Object.values(build());
    expect(expressions).toHaveLength(6);
    for (const expression of expressions) expect(expression).not.toContain("{");
  });

  it("keeps empty values last when descending", () => {
    expect(
      buildListOrderByClause({
        nodeAlias: "order",
        sort: [{ field: "status", direction: "desc" }],
        defaultOrderBy: codeOrderBy("order.updatedAt DESC"),
        expressions: build(),
      }),
    ).toBe(`ORDER BY ${STATUS_KEY} IS NULL, ${STATUS_KEY} DESC, order.id ASC`);
  });

  it.each<[string, ListSortRule]>([
    ["a rank value with a quote", { kind: "rank", field: "status", values: ["draft' THEN 0 //"] }],
    ["an empty rank value", { kind: "rank", field: "status", values: [""] }],
    ["a rank without values", { kind: "rank", field: "status", values: [] }],
    ["a bad rank field", { kind: "rank", field: "status x", values: ["draft"] }],
    ["a bad boolean field", { kind: "boolean", field: "is-loan", first: false, empty: false }],
    ["a bad property", { kind: "related", path: [{ relationship: "FOR", label: "Account" }], property: "a.b" }],
    ["a bad relationship", { kind: "related", path: [{ relationship: "FOR|TO", label: "Account" }], property: "name" }],
    ["an empty path", { kind: "related", path: [], property: "name" }],
  ])("refuses %s", (_case, rule) => {
    expect(() => build({ bad: rule })).toThrow(Error);
  });

  it("refuses a bad alias or a bad own field", () => {
    expect(() => build(rules, sortableFields, "a b")).toThrow("identifier");
    expect(() => build({}, { "a b": "string" })).toThrow("identifier");
  });
});

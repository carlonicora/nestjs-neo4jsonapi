import { describe, expect, it, vi } from "vitest";
import { AbstractRepository } from "../abstract.repository";

class TestRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any;

  constructor(deps: any) {
    super(deps.neo4j, deps.securityService, deps.clsService);
    this.descriptor = deps.descriptor;
  }
}

const buildSut = (rows: Array<Record<string, unknown>> = []) => {
  const captured: { query: string; queryParams: Record<string, unknown> } = { query: "", queryParams: {} };
  const neo4j = {
    initQuery: vi.fn(() => ({ query: "", queryParams: { companyId: "c1", currentUserId: "u1" } })),
    readScalars: vi.fn(async (q: { query: string; queryParams: Record<string, unknown>; map: (r: any) => any }) => {
      captured.query = q.query;
      captured.queryParams = q.queryParams;
      return rows.map(q.map);
    }),
  };
  const securityService = {
    recordAccess: vi.fn(
      (p: { label: string; related?: boolean }) => `/*rbac:${p.label}:${p.related ? "related" : "own"}*/ true`,
    ),
    recordAccessApplies: () => false,
    userHasAccess: () => "WITH order",
  };
  const descriptor = {
    model: { nodeName: "order", type: "orders", labelName: "Order" },
    fields: {
      status: { type: "string" },
      total: { type: "number", kind: { type: "money" } },
      currency: { type: "string" },
      closedOn: { type: "date" },
    },
    relationships: {},
    isCompanyScoped: true,
  };
  const repo = new TestRepo({ neo4j, securityService, descriptor, clsService: { get: () => undefined } });
  (repo as any).buildDefaultMatch = () => "MATCH (order:Order)-[:BELONGS_TO]->(company)";
  return { repo, captured, neo4j, securityService };
};

const link = { cypherLabel: "CLOSED_BY", cypherDirection: "out" as const, relatedLabel: "User" };

describe("AbstractRepository.aggregate", () => {
  it("aggregate starts from buildDefaultMatch and userHasAccess", async () => {
    const { repo, captured, neo4j } = buildSut([{ value: 3, count: 3 }]);
    await repo.aggregate({ operation: "count", filters: [{ field: "status", op: "eq", value: "closed" }] });
    expect(neo4j.initQuery).toHaveBeenCalledWith({ serialiser: expect.objectContaining({ type: "orders" }) });
    expect(captured.query).toMatch(
      /MATCH \(order:Order\)-\[:BELONGS_TO\]->\(company\)\s+WITH order\s+WHERE order\.status = \$filter_0/,
    );
    expect(captured.queryParams).toMatchObject({ companyId: "c1", filter_0: "closed" });
  });

  it("count returns one row", async () => {
    const { repo, captured } = buildSut([{ value: 0, count: 0 }]);
    const rows = await repo.aggregate({ operation: "count" });
    expect(captured.query).toContain("RETURN count(order) AS value, count(*) AS count");
    expect(captured.query).not.toContain("AS key");
    expect(rows).toEqual([{ key: null, label: null, hidden: false, currency: null, value: 0, count: 0 }]);
  });

  it("sum groups by an own field", async () => {
    const { repo, captured } = buildSut([
      { key: "open", label: "open", hidden: false, currency: null, value: 100, count: 2 },
      { key: "closed", label: "closed", hidden: false, currency: null, value: 50, count: 1 },
    ]);
    const rows = await repo.aggregate({ operation: "sum", field: "total", groupBy: { field: "status" } });
    expect(captured.query).toContain("WITH order, toString(order.status) AS aggregateKey, null AS aggregateCurrency");
    expect(captured.query).toContain("sum(order.total) AS value, count(*) AS count");
    expect(rows.map((r) => [r.key, r.value, r.count])).toEqual([
      ["open", 100, 2],
      ["closed", 50, 1],
    ]);
  });

  it("link filter matches the related node by id and applies the related label's recordAccess(related: true)", async () => {
    const { repo, captured, securityService } = buildSut([{ value: 1, count: 1 }]);
    await repo.aggregate({ operation: "count", link: { ...link, relatedId: "user-1" } });
    expect(securityService.recordAccess).toHaveBeenCalledWith({
      label: "User",
      alias: "related",
      action: "read",
      related: true,
    });
    expect(captured.query).toContain("MATCH (order)-[:CLOSED_BY]->(related:User)");
    expect(captured.query).toContain("WHERE related.id = $aggregateRelatedId AND /*rbac:User:related*/ true");
    expect(captured.queryParams.aggregateRelatedId).toBe("user-1");
    // The link match sits between the company match and the access block, as findByRelatedEdge.
    expect(captured.query.indexOf("CLOSED_BY")).toBeLessThan(captured.query.indexOf("WITH order"));
  });

  it("an 'in' link walks the edge towards the record", async () => {
    const { repo, captured } = buildSut([{ value: 1, count: 1 }]);
    await repo.aggregate({ operation: "count", link: { ...link, cypherDirection: "in", relatedId: "user-1" } });
    expect(captured.query).toContain("MATCH (order)<-[:CLOSED_BY]-(related:User)");
  });

  it("link split returns None for records with no link and Not shown for links the reader cannot read", async () => {
    const { repo, captured } = buildSut([
      { key: "user-1", label: "Mario", hidden: false, currency: null, value: 4, count: 4 },
      { key: null, label: null, hidden: false, currency: null, value: 2, count: 2 },
      { key: null, label: null, hidden: true, currency: null, value: 1, count: 1 },
    ]);
    const rows = await repo.aggregate({ operation: "count", link, groupBy: { link: true } });
    expect(captured.query).toContain("OPTIONAL MATCH (order)-[:CLOSED_BY]->(related:User)");
    expect(captured.query).toContain(
      "CASE WHEN related IS NULL THEN false ELSE (/*rbac:User:related*/ true) END AS aggregateReadable",
    );
    expect(captured.query).toContain(
      "collect(DISTINCT CASE WHEN aggregateReadable THEN related END) AS aggregateShown",
    );
    expect(captured.query).toContain("UNWIND CASE WHEN size(aggregateShown) = 0 THEN [null] ELSE aggregateShown END");
    expect(captured.query).toContain(
      "coalesce(aggregateRelated.name, aggregateRelated.code, aggregateRelated.id) AS aggregateLabel",
    );
    expect(captured.query).toContain("(aggregateRelated IS NULL AND aggregateLinked > 0) AS aggregateHidden");
    expect(captured.queryParams).not.toHaveProperty("aggregateRelatedId");
    expect(rows).toEqual([
      { key: "user-1", label: "Mario", hidden: false, currency: null, value: 4, count: 4 },
      { key: null, label: null, hidden: false, currency: null, value: 2, count: 2 },
      { key: null, label: null, hidden: true, currency: null, value: 1, count: 1 },
    ]);
  });

  it("money sum groups by currencyField when given", async () => {
    const { repo, captured } = buildSut([
      { key: null, label: null, hidden: false, currency: "EUR", value: 1000, count: 2 },
      { key: null, label: null, hidden: false, currency: "USD", value: 500, count: 1 },
    ]);
    const rows = await repo.aggregate({ operation: "sum", field: "total", currencyField: "currency" });
    expect(captured.query).toContain("order.currency AS aggregateCurrency");
    expect(captured.query).toContain("aggregateCurrency AS currency, sum(order.total) AS value");
    expect(rows.map((r) => [r.currency, r.value])).toEqual([
      ["EUR", 1000],
      ["USD", 500],
    ]);
  });

  it("min on a date field returns epoch milliseconds", async () => {
    const { repo } = buildSut([{ value: "2026-03-01", count: 3 }]);
    const rows = await repo.aggregate({ operation: "min", field: "closedOn" });
    expect(rows[0].value).toBe(Date.parse("2026-03-01"));
  });

  it("parameters only, field names from the descriptor", async () => {
    const { repo, captured, neo4j } = buildSut([{ value: 1, count: 1 }]);
    await repo.aggregate({ operation: "count", filters: [{ field: "status", op: "eq", value: "x' OR 1=1" }] });
    expect(captured.query).not.toContain("1=1");
    expect(captured.queryParams.filter_0).toBe("x' OR 1=1");

    neo4j.readScalars.mockClear();
    await expect(repo.aggregate({ operation: "sum", field: "nope" })).rejects.toThrow(/Unknown aggregate field "nope"/);
    await expect(repo.aggregate({ operation: "count", groupBy: { field: "total) RETURN 1 //" } })).rejects.toThrow(
      /Unknown group by field/,
    );
    await expect(repo.aggregate({ operation: "sum", field: "total", currencyField: "nope" })).rejects.toThrow(
      /Unknown currency field/,
    );
    await expect(
      repo.aggregate({ operation: "count", filters: [{ field: "nope", op: "eq", value: 1 }] }),
    ).rejects.toThrow(/Unknown filter field/);
    await expect(
      repo.aggregate({
        operation: "count",
        link: { ...link, cypherLabel: "X]->() DETACH DELETE n //", relatedId: "1" },
      }),
    ).rejects.toThrow(/Invalid link/);
    await expect(repo.aggregate({ operation: "drop" as any, field: "total" })).rejects.toThrow(
      /Unknown aggregate operation/,
    );
    await expect(repo.aggregate({ operation: "sum" })).rejects.toThrow(/needs a field/);
    expect(neo4j.readScalars).not.toHaveBeenCalled();
  });
});

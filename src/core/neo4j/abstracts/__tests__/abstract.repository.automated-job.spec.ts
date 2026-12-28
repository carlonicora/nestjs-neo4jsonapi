import { describe, expect, it, vi } from "vitest";
import { AbstractRepository } from "../abstract.repository";

class TestRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any = {
    model: { nodeName: "order", type: "orders", labelName: "Order" },
    fields: { status: { type: "string" } },
    relationships: {
      client: {
        model: { nodeName: "client", labelName: "Account", type: "accounts" },
        direction: "out",
        relationship: "FOR",
        cardinality: "one",
      },
    },
    isCompanyScoped: true,
  };
}

/** `check` is what `SecurityService.userHasAccess` answers: nothing in an automated job. */
const buildSut = (check: string) => {
  const captured = { query: "" };
  const run = vi.fn(async (q: { query: string }) => {
    captured.query = q.query;
    return [];
  });
  const neo4j: any = {
    initQuery: () => ({ query: "", queryParams: {} }),
    readMany: run,
    readScalars: run,
  };
  const security: any = {
    recordAccess: () => "true",
    recordAccessApplies: () => false,
    userHasAccess: () => check,
  };
  const repo: any = new TestRepo(neo4j, security, { get: () => undefined } as any);
  return { repo, captured };
};

/** The clause keywords of the query's own level, in order (sub-queries in braces are dropped). */
const clauses = (query: string): string[] => {
  let text = query;
  while (/\{[^{}]*\}/.test(text)) text = text.replace(/\{[^{}]*\}/g, "");
  return text.match(/\b(OPTIONAL MATCH|MATCH|WHERE|WITH|ORDER BY|RETURN|UNWIND)\b/g) ?? [];
};

const filters = [{ field: "status", op: "eq", value: "open" }];
const edge = { cypherLabel: "FOR", cypherDirection: "out", relatedLabel: "Account" };
const reads: [string, (repo: any, f?: unknown[]) => Promise<unknown>][] = [
  ["find", (r, f) => r.find({ filters: f })],
  ["findByIds", (r) => r.findByIds({ ids: ["1"] })],
  ["findReadableIds", (r) => r.findReadableIds({ ids: ["1"] })],
  ["findByRelated", (r, f) => r.findByRelated({ relationship: "client", id: "1", filters: f })],
  ["findByRelatedEdge", (r, f) => r.findByRelatedEdge({ ...edge, relatedId: "1", id: "1", filters: f })],
  ["aggregate", (r, f) => r.aggregate({ operation: "count", filters: f, link: { ...edge, relatedId: "1" } })],
];

describe("AbstractRepository reads in an automated job", () => {
  it.each(reads)("%s with a filter never writes two WHERE in a row", async (_name, read) => {
    const { repo, captured } = buildSut("");
    await read(repo, filters);
    expect(clauses(captured.query).join(" ")).not.toContain("WHERE WHERE");
  });

  it.each(reads)("%s without a filter orders after a WITH", async (_name, read) => {
    const { repo, captured } = buildSut("");
    await read(repo);
    expect(clauses(captured.query).join(" ")).not.toContain("WHERE ORDER BY");
  });

  it("keeps the company match, the related record's match and every variable", async () => {
    const { repo, captured } = buildSut("");
    await repo.findByRelated({ relationship: "client", id: "1", filters });
    expect(captured.query).toContain("$companyId IS NULL");
    expect(captured.query).toMatch(/WHERE related\.id IN \$relatedIds AND true\s+WITH \*\s+WHERE order\.status/);
  });

  it("builds a user's read from the access check alone", async () => {
    const { repo, captured } = buildSut("WITH order WHERE order.mine WITH order");
    await repo.findByRelated({ relationship: "client", id: "1", filters });
    expect(captured.query).not.toContain("WITH *");
    expect(captured.query).toMatch(/AND true\s+WITH order WHERE order\.mine WITH order\s+WHERE order\.status/);
  });
});

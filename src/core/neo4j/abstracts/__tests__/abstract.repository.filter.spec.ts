import { vi } from "vitest";
import { AbstractRepository } from "../abstract.repository";
import { FilterCriterion, SortCriterion } from "../../types/filter.criterion";

class TestRepo extends AbstractRepository<any, any> {
  public capturedQuery: { query: string; queryParams: Record<string, unknown> } | null = null;
  protected readonly descriptor: any;

  constructor(deps: any) {
    super(deps.neo4j, deps.securityService, deps.clsService);
    this.descriptor = deps.descriptor;
  }
}

describe("AbstractRepository.find with structured filters and multi-key sort", () => {
  const buildSut = () => {
    const capturedRef: any = { query: null };
    const neo4j = {
      initQuery: () => ({ query: "", queryParams: {} }),
      readMany: vi.fn(async (q: any) => {
        capturedRef.query = q;
        return [];
      }),
    };
    const securityService = {
      recordAccess: (p: { label: string }) => `/*rbac:${p.label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: () => "",
    };
    const descriptor = {
      model: { nodeName: "account", type: "accounts", labelName: "Account" },
      defaultOrderBy: "updatedAt DESC",
      fulltextIndexName: undefined,
      isCompanyScoped: true,
    };
    const repo = new TestRepo({ neo4j, securityService, descriptor });
    (repo as any).buildDefaultMatch = () => "MATCH (account:Account)";
    (repo as any).buildReturnStatement = () => "RETURN account";
    return { repo, capturedRef, neo4j };
  };

  it("appends filter WHERE fragments with bound params", async () => {
    const { repo, capturedRef } = buildSut();
    const filters: FilterCriterion[] = [
      { field: "status", op: "eq", value: "open" },
      { field: "name", op: "like", value: "acme" },
    ];
    await repo.find({ filters });
    expect(capturedRef.query.query).toContain(
      "WHERE account.status = $filter_0 AND toLower(account.name) CONTAINS toLower($filter_1)",
    );
    expect(capturedRef.query.queryParams).toMatchObject({ filter_0: "open", filter_1: "acme" });
  });

  it("emits WHERE (not AND) when filters follow a WITH from userHasAccess", async () => {
    const { repo, capturedRef } = buildSut();
    // Swap the no-op securityService stub with one that emits a realistic WITH
    (repo as any).securityService = {
      recordAccess: (p: { label: string }) => `/*rbac:${p.label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: () => "WITH account",
    };
    await repo.find({ filters: [{ field: "status", op: "eq", value: "open" }] });
    // The filter must be prefixed with WHERE (there is no upstream WHERE at this point)
    expect(capturedRef.query.query).toMatch(/WITH account\s+WHERE account\.status = \$filter_0/);
  });

  it("applies multi-key orderByFields overriding legacy orderBy", async () => {
    const { repo, capturedRef } = buildSut();
    const sort: SortCriterion[] = [
      { field: "status", direction: "asc" },
      { field: "createdAt", direction: "desc" },
    ];
    await repo.find({ orderByFields: sort });
    expect(capturedRef.query.query).toContain(
      "ORDER BY CASE WHEN account.status IS :: STRING THEN toLower(account.status) ELSE account.status END ASC, account.createdAt DESC",
    );
  });

  it("falls back to legacy orderBy string when orderByFields is absent (backwards compat)", async () => {
    const { repo, capturedRef } = buildSut();
    await repo.find({ orderBy: "updatedAt DESC" });
    expect(capturedRef.query.query).toContain("ORDER BY account.updatedAt DESC");
  });
});

describe("AbstractRepository.findByRelated with filters and sort", () => {
  it("accepts filters and orderByFields and forwards them into the query", async () => {
    const capturedRef: any = { query: null };
    const neo4j = {
      initQuery: () => ({ query: "", queryParams: {} }),
      readMany: vi.fn(async (q: any) => {
        capturedRef.query = q;
        return [];
      }),
    };
    const securityService = {
      recordAccess: (p: { label: string }) => `/*rbac:${p.label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: () => "",
    };
    const descriptor = {
      model: { nodeName: "order", type: "orders", labelName: "Order" },
      relationships: {
        account: {
          model: { nodeName: "account", labelName: "Account", type: "accounts" },
          direction: "in",
          relationship: "PLACED",
          cardinality: "one",
        },
      },
      defaultOrderBy: "updatedAt DESC",
      isCompanyScoped: true,
    };
    class TraversalTestRepo extends AbstractRepository<any, any> {
      protected readonly descriptor: any;
      constructor(deps: any) {
        super(deps.neo4j, deps.securityService, {} as any);
        this.descriptor = deps.descriptor;
      }
    }
    const repo: any = new TraversalTestRepo({ neo4j, securityService, descriptor });
    repo.buildDefaultMatch = () => "MATCH (order:Order)";
    repo.buildReturnStatement = () => "RETURN order";

    await repo.findByRelated({
      relationship: "account",
      id: "abc-123",
      query: {},
      filters: [{ field: "status", op: "eq", value: "open" }],
      orderByFields: [{ field: "createdAt", direction: "desc" }],
    });

    expect(capturedRef.query.query).toContain("WHERE order.status = $filter_0");
    expect(capturedRef.query.query).toContain("ORDER BY order.createdAt DESC");
    expect(capturedRef.query.queryParams).toMatchObject({ filter_0: "open" });
  });
});

describe("AbstractRepository filters cast by the descriptor field type", () => {
  class TypedFilterRepo extends AbstractRepository<any, any> {
    protected readonly descriptor: any;
    constructor(deps: any) {
      super(deps.neo4j, deps.securityService, {} as any);
      this.descriptor = deps.descriptor;
    }
  }

  const buildSut = () => {
    const capturedRef: any = { query: null };
    const neo4j = {
      initQuery: () => ({ query: "", queryParams: {} }),
      readMany: vi.fn(async (q: any) => {
        capturedRef.query = q;
        return [];
      }),
    };
    const securityService = {
      recordAccess: (p: { label: string }) => `/*rbac:${p.label}*/ true`,
      recordAccessApplies: () => false,
      userHasAccess: () => "",
    };
    const descriptor = {
      model: { nodeName: "task", type: "tasks", labelName: "Task" },
      fields: {
        name: { type: "string" },
        dueDate: { type: "date" },
        happenedAt: { type: "datetime" },
        startsAt: { type: "time" },
      },
      relationships: {
        parent: {
          model: { nodeName: "parent", labelName: "Parent", type: "parents" },
          direction: "out",
          relationship: "FOR",
          cardinality: "one",
        },
      },
      defaultOrderBy: "updatedAt DESC",
      isCompanyScoped: true,
    };
    const repo: any = new TypedFilterRepo({ neo4j, securityService, descriptor });
    repo.buildDefaultMatch = () => "MATCH (task:Task)";
    repo.buildReturnStatement = () => "RETURN task";
    return { repo, capturedRef };
  };

  it("find casts date, datetime, time and in-on-date filters and leaves strings alone", async () => {
    const { repo, capturedRef } = buildSut();
    await repo.find({
      filters: [
        { field: "dueDate", op: "eq", value: "2026-12-10" },
        { field: "happenedAt", op: "gt", value: "2026-12-10T09:00:00.000Z" },
        { field: "startsAt", op: "lte", value: "09:30" },
        { field: "dueDate", op: "in", value: ["2026-12-10", "2026-12-11"] },
        { field: "name", op: "eq", value: "x" },
      ],
    });
    expect(capturedRef.query.query).toContain(
      "WHERE task.dueDate = date(left($filter_0, 10)) AND task.happenedAt > datetime($filter_1) AND task.startsAt <= localtime($filter_2) AND task.dueDate IN [x IN $filter_3 | date(left(x, 10))] AND task.name = $filter_4",
    );
    expect(capturedRef.query.queryParams).toMatchObject({
      filter_0: "2026-12-10",
      filter_1: "2026-12-10T09:00:00.000Z",
      filter_2: "09:30",
      filter_3: ["2026-12-10", "2026-12-11"],
      filter_4: "x",
    });
  });

  it("findByRelated casts a date filter and keeps updatedSince as datetime", async () => {
    const { repo, capturedRef } = buildSut();
    await repo.findByRelated({
      relationship: "parent",
      id: "p-1",
      filters: [{ field: "dueDate", op: "gte", value: "2026-12-10" }],
      updatedSince: "2026-12-01T00:00:00.000Z",
    });
    expect(capturedRef.query.query).toContain(
      "task.dueDate >= date(left($filter_0, 10)) AND task.updatedAt > datetime($filter_1)",
    );
  });

  it("findByRelatedEdge casts a time filter", async () => {
    const { repo, capturedRef } = buildSut();
    await repo.findByRelatedEdge({
      cypherLabel: "FOR",
      cypherDirection: "out",
      relatedLabel: "Parent",
      relatedId: "p-1",
      filters: [{ field: "startsAt", op: "eq", value: "09:30" }],
    });
    expect(capturedRef.query.query).toContain("WHERE task.startsAt = localtime($filter_0)");
  });
});

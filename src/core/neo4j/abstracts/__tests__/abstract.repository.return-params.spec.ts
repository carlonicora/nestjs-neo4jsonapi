import { describe, expect, it } from "vitest";
import { AbstractRepository } from "../abstract.repository";

/**
 * A repository whose return statement needs values declares them in `returnStatementParams()`;
 * every query carrying the return statement (each generic read, and a custom read through
 * `appendReturnStatement`) binds them. A key that collides with a parameter the query already
 * binds throws when the query is built, never silently overwrites.
 */
type Query = { query: string; queryParams: Record<string, unknown> };

class HookRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any;
  hookParams: Record<string, unknown> = { openStatuses: ["unpaid", "partially_paid"] };

  constructor(deps: any) {
    super(deps.neo4j, deps.securityService, { get: () => undefined } as any);
    this.descriptor = deps.descriptor;
  }

  protected buildReturnStatement(): string {
    return "RETURN x, x.status IN $openStatuses AS isOpen";
  }

  protected returnStatementParams(): Record<string, unknown> {
    return this.hookParams;
  }

  async customRead(extra: Record<string, unknown> = {}): Promise<any[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });
    query.queryParams = { ...query.queryParams, ...extra };
    query.query += "MATCH (x:X) WHERE x.flag = true";
    this.appendReturnStatement(query);
    return this.neo4j.readMany(query);
  }

  async customReadWithStatement(): Promise<any[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });
    query.query += "MATCH (x:X) WITH x, 1 AS extra";
    this.appendReturnStatement(query, "LIMIT 1", {
      returnStatement: "RETURN x, extra, x.status IN $openStatuses AS isOpen",
    });
    return this.neo4j.readMany(query);
  }
}

const buildSut = (options: { fulltextIndexName?: string; findOne?: unknown } = {}) => {
  const queries: Query[] = [];
  const capture = async (query: Query) => {
    queries.push({ query: query.query, queryParams: { ...query.queryParams } });
    return query.query.includes("searchValue") && options.findOne === undefined ? null : [];
  };
  const neo4j = {
    initQuery: () => ({ query: "", queryParams: { companyId: "c-1", currentUserId: "u-1" } }),
    readMany: async (query: Query) => {
      await capture(query);
      return [];
    },
    readOne: async (query: Query) => {
      await capture(query);
      return options.findOne ?? null;
    },
  };
  const securityService = {
    recordAccess: () => "true",
    recordAccessApplies: () => false,
    userHasAccess: () => "",
  };
  const descriptor = {
    model: { nodeName: "x", type: "xs", labelName: "X" },
    relationships: {
      project: {
        model: { nodeName: "project", labelName: "Project", type: "projects" },
        direction: "out",
        relationship: "OF_PROJECT",
        cardinality: "one",
      },
    },
    fields: {},
    defaultOrderBy: "updatedAt DESC",
    fulltextIndexName: options.fulltextIndexName ?? "",
    isCompanyScoped: true,
  };
  const repo = new HookRepo({ neo4j, securityService, descriptor });
  (repo as any).buildDefaultMatch = () => "MATCH (x:X)";
  (repo as any).buildExistenceMatch = () => "MATCH (x:X {id: $searchValue})";
  return { repo, queries };
};

const OPEN = ["unpaid", "partially_paid"];

const expectBound = (query: Query) => {
  expect(query.query).toContain("$openStatuses");
  expect(query.queryParams.openStatuses).toEqual(OPEN);
};

describe("AbstractRepository — returnStatementParams", () => {
  it("find binds them", async () => {
    const { repo, queries } = buildSut();
    await repo.find({});
    expectBound(queries[0]);
  });

  it("find with a search term binds them", async () => {
    const { repo, queries } = buildSut({ fulltextIndexName: "x_search_index" });
    await repo.find({ term: "acme" });
    expect(queries[0].query).toContain("db.index.fulltext.queryNodes");
    expectBound(queries[0]);
  });

  it("findById binds them, and so does its existence check", async () => {
    const { repo, queries } = buildSut();
    await repo.findById({ id: "x-1" });
    expect(queries).toHaveLength(2);
    expectBound(queries[0]);
    expectBound(queries[1]);
  });

  it("findByIds binds them", async () => {
    const { repo, queries } = buildSut();
    await repo.findByIds({ ids: ["x-1"] });
    expectBound(queries[0]);
  });

  it("findByRelated binds them", async () => {
    const { repo, queries } = buildSut();
    await repo.findByRelated({ relationship: "project", id: "p-1" });
    expectBound(queries[0]);
  });

  it("findByRelatedEdge binds them", async () => {
    const { repo, queries } = buildSut();
    await repo.findByRelatedEdge({
      cypherLabel: "OF_PROJECT",
      cypherDirection: "out",
      relatedLabel: "Project",
      relatedId: "p-1",
    });
    expectBound(queries[0]);
  });

  it("a custom read through appendReturnStatement gets the statement and its params together", async () => {
    const { repo, queries } = buildSut();
    await repo.customRead({ flag: true });
    expect(queries[0].query).toMatch(/WHERE x\.flag = true\s+RETURN x, x\.status IN \$openStatuses AS isOpen/);
    expect(queries[0].queryParams).toEqual({ companyId: "c-1", currentUserId: "u-1", flag: true, openStatuses: OPEN });
  });

  it("a custom read may pass its own return statement (e.g. carrying extra columns); the params still bind", async () => {
    const { repo, queries } = buildSut();
    await repo.customReadWithStatement();
    expect(queries[0].query).toMatch(
      /WITH x, 1 AS extra\s+RETURN x, extra, x\.status IN \$openStatuses AS isOpen\s+LIMIT 1/,
    );
    expect(queries[0].query).not.toContain("RETURN x, x.status");
    expect(queries[0].queryParams).toEqual({ companyId: "c-1", currentUserId: "u-1", openStatuses: OPEN });
  });

  it("throws when a hook key collides with a parameter the query already binds", async () => {
    const custom = buildSut();
    await expect(custom.repo.customRead({ openStatuses: ["draft"] })).rejects.toThrow(
      'xs: returnStatementParams() key "openStatuses" collides with a parameter the query already binds',
    );

    const extra = buildSut();
    await expect(
      extra.repo.findByRelated({
        relationship: "project",
        id: "p-1",
        extraWhere: { clause: "x.status IN $openStatuses", params: { openStatuses: ["draft"] } },
      }),
    ).rejects.toThrow('key "openStatuses" collides');
  });

  it("throws when a hook key is a parameter the framework binds", async () => {
    for (const key of ["companyId", "searchValue", "cursor", "polyLabels_project"]) {
      const { repo } = buildSut();
      repo.hookParams = { [key]: "x" };
      await expect(repo.findById({ id: "x-1" })).rejects.toThrow(`key "${key}" collides`);
    }
  });

  it("binds nothing more for a repository that declares no params", async () => {
    const { repo, queries } = buildSut();
    repo.hookParams = {};
    await repo.findByIds({ ids: ["x-1"] });
    expect(Object.keys(queries[0].queryParams).sort()).toEqual(["companyId", "currentUserId", "ids"]);
  });
});

import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbstractRepository } from "../abstract.repository";

class TestRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any;

  constructor(deps: any) {
    super(deps.neo4j, deps.securityService, { get: () => undefined } as any);
    this.descriptor = deps.descriptor;
  }
}

const buildSut = (overrides: { fulltextIndexName?: string; initParams?: Record<string, unknown> } = {}) => {
  const captured: { query: { query: string; queryParams: Record<string, unknown> } | null } = { query: null };
  const neo4j = {
    initQuery: () => ({ query: "", queryParams: { ...(overrides.initParams ?? {}) } }),
    readMany: vi.fn(async (q: any) => {
      captured.query = q;
      return [];
    }),
  };
  const securityService = {
    recordAccess: (p: { label: string }) => `/*rbac:${p.label}*/ true`,
    recordAccessApplies: () => false,
    userHasAccess: () => "",
  };
  const descriptor = {
    model: { nodeName: "x", type: "xs", labelName: "X" },
    relationships: {
      campaign: {
        model: { nodeName: "campaign", labelName: "Campaign", type: "campaigns" },
        direction: "out",
        relationship: "BELONGS_TO",
        cardinality: "one",
      },
    },
    defaultOrderBy: "updatedAt DESC",
    fulltextIndexName: overrides.fulltextIndexName,
    isCompanyScoped: true,
  };
  const repo: any = new TestRepo({ neo4j, securityService, descriptor });
  repo.buildDefaultMatch = () => "MATCH (x:X)";
  repo.buildReturnStatement = () => "RETURN x";
  return { repo, captured };
};

const extraWhere = { clause: "x.flag = $extraFlag", params: { extraFlag: true } };

describe("AbstractRepository.findByRelated with extraWhere", () => {
  it("default branch: AND-s extraWhere with filters and merges its params", async () => {
    const { repo, captured } = buildSut();

    await repo.findByRelated({
      relationship: "campaign",
      id: "c-1",
      filters: [{ field: "clueType", op: "eq", value: "clue" }],
      extraWhere,
    });

    const text = captured.query!.query;
    expect(text).toContain("WHERE x.clueType = $filter_0 AND (x.flag = $extraFlag)");
    expect(captured.query!.queryParams.extraFlag).toBe(true);
    expect(text.indexOf("(x.flag = $extraFlag)")).toBeLessThan(text.indexOf("{CURSOR}"));
  });

  it("default branch: extraWhere alone produces a WHERE", async () => {
    const { repo, captured } = buildSut();

    await repo.findByRelated({ relationship: "campaign", id: "c-1", extraWhere });

    expect(captured.query!.query).toContain("WHERE (x.flag = $extraFlag)");
    expect(captured.query!.queryParams.extraFlag).toBe(true);
  });

  it("full-text branch: extraWhere reaches the post-hit WHERE", async () => {
    const { repo, captured } = buildSut({ fulltextIndexName: "idx" });

    await repo.findByRelated({ relationship: "campaign", id: "c-1", term: "foo", extraWhere });

    const text = captured.query!.query;
    const fulltextAt = text.indexOf("CALL db.index.fulltext.queryNodes");
    const clauseAt = text.indexOf("WHERE (x.flag = $extraFlag)");
    const orderAt = text.indexOf("ORDER BY score DESC");
    expect(fulltextAt).toBeGreaterThanOrEqual(0);
    expect(clauseAt).toBeGreaterThan(fulltextAt);
    expect(orderAt).toBeGreaterThan(clauseAt);
    expect(captured.query!.queryParams.extraFlag).toBe(true);
  });

  it("omitted extraWhere builds the same query as before", async () => {
    const without = buildSut();
    await without.repo.findByRelated({
      relationship: "campaign",
      id: "c-1",
      filters: [{ field: "clueType", op: "eq", value: "clue" }],
    });

    const withUndefined = buildSut();
    await withUndefined.repo.findByRelated({
      relationship: "campaign",
      id: "c-1",
      filters: [{ field: "clueType", op: "eq", value: "clue" }],
      extraWhere: undefined,
    });

    expect(withUndefined.captured.query!.query).toBe(without.captured.query!.query);
    expect(withUndefined.captured.query!.queryParams).toEqual(without.captured.query!.queryParams);
  });
});

describe("AbstractRepository.find with extraWhere", () => {
  it("default branch: AND-s extraWhere with filters, before the cursor, and merges its params", async () => {
    const { repo, captured } = buildSut();

    await repo.find({ filters: [{ field: "clueType", op: "eq", value: "clue" }], extraWhere });

    const text = captured.query!.query;
    expect(text).toContain("WHERE x.clueType = $filter_0 AND (x.flag = $extraFlag)");
    expect(text.indexOf("(x.flag = $extraFlag)")).toBeLessThan(text.indexOf("{CURSOR}"));
    expect(captured.query!.queryParams.extraFlag).toBe(true);
  });

  it("default branch: extraWhere alone produces a WHERE", async () => {
    const { repo, captured } = buildSut();

    await repo.find({ extraWhere });

    expect(captured.query!.query).toContain("WHERE (x.flag = $extraFlag)");
    expect(captured.query!.queryParams.extraFlag).toBe(true);
  });

  it("full-text branch: extraWhere reaches the post-hit WHERE with the filters", async () => {
    const { repo, captured } = buildSut({ fulltextIndexName: "idx" });

    await repo.find({ term: "foo", filters: [{ field: "clueType", op: "eq", value: "clue" }], extraWhere });

    const text = captured.query!.query;
    const fulltextAt = text.indexOf("CALL db.index.fulltext.queryNodes");
    const clauseAt = text.indexOf("WHERE x.clueType = $filter_0 AND (x.flag = $extraFlag)");
    const orderAt = text.indexOf("ORDER BY score DESC");
    expect(fulltextAt).toBeGreaterThanOrEqual(0);
    expect(clauseAt).toBeGreaterThan(fulltextAt);
    expect(orderAt).toBeGreaterThan(clauseAt);
    expect(captured.query!.queryParams.extraFlag).toBe(true);
  });

  it("omitted extraWhere builds the same query as before, in both branches", async () => {
    for (const fulltextIndexName of [undefined, "idx"]) {
      const base = {
        term: fulltextIndexName ? "foo" : undefined,
        filters: [{ field: "clueType", op: "eq", value: "clue" }],
      };
      const without = buildSut({ fulltextIndexName });
      await without.repo.find(base);
      const withUndefined = buildSut({ fulltextIndexName });
      await withUndefined.repo.find({ ...base, extraWhere: undefined });

      expect(withUndefined.captured.query!.query).toBe(without.captured.query!.query);
      expect(withUndefined.captured.query!.queryParams).toEqual(without.captured.query!.queryParams);
      expect(without.captured.query!.query).not.toContain("AND (");
    }
  });
});

describe("AbstractRepository extraWhere params that collide with framework params", () => {
  const initParams = { companyId: "c-1", currentUserId: "u-1" };
  const cases: Array<[string, Record<string, unknown>]> = [
    ["companyId", { companyId: "other-company" }],
    ["currentUserId", { currentUserId: "other-user" }],
    ["term", { term: "injected" }],
    ["cursor", { cursor: 999 }],
    ["take", { take: 1000 }],
    ["filter_0", { filter_0: "other" }],
  ];

  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const fulltextIndexName of [undefined, "idx"]) {
    it.each(cases)(
      `find (${fulltextIndexName ? "full-text" : "default"}) keeps the framework value of %s and logs an error`,
      async (key, params) => {
        const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
        const reference = buildSut({ fulltextIndexName, initParams });
        const base = {
          term: fulltextIndexName ? "foo" : undefined,
          filters: [{ field: "clueType", op: "eq", value: "clue" }],
        };
        await reference.repo.find(base);
        const { repo, captured } = buildSut({ fulltextIndexName, initParams });

        await repo.find({ ...base, extraWhere: { clause: "x.flag = true", params } });

        expect(captured.query!.queryParams[key]).toEqual(reference.captured.query!.queryParams[key]);
        expect(captured.query!.queryParams[key]).not.toEqual(params[key]);
        expect(error).toHaveBeenCalledWith(expect.stringContaining(`extraWhere param "${key}" collides`));
      },
    );

    it.each([...cases, ["relatedIds", { relatedIds: ["x"] }] as [string, Record<string, unknown>]])(
      `findByRelated (${fulltextIndexName ? "full-text" : "default"}) lets the caller's %s win, as before, and logs a warning`,
      async (key, params) => {
        const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        const { repo, captured } = buildSut({ fulltextIndexName, initParams });

        await repo.findByRelated({
          relationship: "campaign",
          id: "c-1",
          term: fulltextIndexName ? "foo" : undefined,
          filters: [{ field: "clueType", op: "eq", value: "clue" }],
          extraWhere: { clause: "x.flag = true", params },
        });

        expect(captured.query!.queryParams[key]).toEqual(params[key]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`extraWhere param "${key}" collides`));
      },
    );
  }

  it("keeps the framework params when extraWhere uses its own names, and logs nothing", async () => {
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { repo, captured } = buildSut({ initParams });

    await repo.find({ extraWhere });
    await repo.findByRelated({ relationship: "campaign", id: "c-1", extraWhere });

    expect(captured.query!.queryParams).toMatchObject({ companyId: "c-1", currentUserId: "u-1", extraFlag: true });
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

import { BadRequestException } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCrudHandlers } from "../../../../common/handlers/crud.handlers";
import { createRelationshipHandlers } from "../../../../common/handlers/relationship.handlers";
import { DataModelInterface } from "../../../../common/interfaces/datamodel.interface";
import { EntityDescriptor, RelationshipDef } from "../../../../common/interfaces/entity.schema.interface";
import type { ListFilterDefinitions, ListSortRules } from "../../types/list.query";
import { AbstractService } from "../abstract.service";

type TestEntity = { id: string; name: string; status: string; company?: { id: string } };

const testDescriptor = {
  fieldNames: ["name", "status", "due"],
  fieldDefaults: {},
  relationships: { owner: { model: { labelName: "User" }, direction: "in", relationship: "CREATED" } },
  fields: { name: { type: "string", sortable: true }, status: { type: "string" }, due: { type: "date" } },
  computed: {},
  virtualFields: {},
  isCompanyScoped: true,
  model: { type: "tests", endpoint: "tests", nodeName: "test", labelName: "Test" },
} as unknown as EntityDescriptor<TestEntity, Record<string, RelationshipDef>>;

class PlainService extends AbstractService<TestEntity> {
  protected readonly descriptor = testDescriptor;
}

class DeclaringService extends PlainService {
  protected readonly listFilters: ListFilterDefinitions = {
    status: { kind: "values", field: "status", values: ["draft", "sent"] },
    period: { kind: "period", field: "due" },
  };
  protected readonly listSorts: ListSortRules = {
    account: { kind: "related", path: [{ relationship: "FOR", label: "Account" }], property: "name" },
  };
}

const query = { "filter[status]": "draft" };
const statusWhere = { clause: "test.status IN $listFilter_status", params: { listFilter_status: ["draft"] } };
const related = { relationship: "owner", id: "u-1" };

describe("AbstractService declared list filters and sorts", () => {
  let repository: { find: ReturnType<typeof vi.fn>; findByRelated: ReturnType<typeof vi.fn> };
  let declaring: DeclaringService;
  let plain: PlainService;

  beforeEach(() => {
    repository = { find: vi.fn().mockResolvedValue([]), findByRelated: vi.fn().mockResolvedValue([]) };
    const args = [
      { buildList: vi.fn().mockResolvedValue({ data: [] }) } as any,
      repository as any,
      { get: vi.fn() } as any,
      { type: "tests" } as DataModelInterface<TestEntity>,
    ] as const;
    declaring = new DeclaringService(...args);
    plain = new PlainService(...args);
  });

  describe.each(["find", "findByRelated"] as const)("%s", (method) => {
    const run = (service: PlainService, params: Record<string, unknown>) =>
      method === "find"
        ? service.find({ query: {}, ...params })
        : service.findByRelated({ ...related, query: {}, ...params });
    const received = () => repository[method].mock.calls[0][0];

    it("passes the filter condition, and no sort expressions without a sort", async () => {
      await run(declaring, { query, listFilters: true });

      expect(received().extraWhere).toEqual(statusWhere);
      expect(received()).not.toHaveProperty("sortExpressions");
    });

    it("reads the types of the descriptor's fields for a period", async () => {
      await run(declaring, { query: { "filter[period]": "2026-01-01,2026-01-31" }, listFilters: true });

      expect(received().extraWhere.clause).toBe(
        "test.due >= date($listFilter_period_from) AND test.due <= date($listFilter_period_to)",
      );
    });

    it("accepts a sort that only a rule admits, and passes the expressions", async () => {
      await run(declaring, { sort: "-account" });

      expect(received().orderByFields).toEqual([{ field: "account", direction: "desc" }]);
      expect(Object.keys(received().sortExpressions).sort()).toEqual(["account", "name"]);
      expect(received().sortExpressions.account).toContain("(test)-[:FOR]->(listSortNode:Account)");
    });

    it("refuses that sort without the rule, before any query", async () => {
      await expect(run(plain, { sort: "account" })).rejects.toThrow(BadRequestException);
      expect(repository[method]).not.toHaveBeenCalled();
    });

    it("refuses an unknown sort and a bad filter before any query", async () => {
      await expect(run(declaring, { sort: "status" })).rejects.toThrow(BadRequestException);
      await expect(run(declaring, { query: { "filter[status]": "lost" }, listFilters: true })).rejects.toThrow(
        new BadRequestException("Invalid filter"),
      );
      await expect(run(declaring, { query: { "filter[other]": "x" }, listFilters: true })).rejects.toThrow(
        BadRequestException,
      );
      expect(repository[method]).not.toHaveBeenCalled();
    });

    it.each(["draft", "lost"])("ignores filter[status]=%s without the flag", async (value) => {
      await run(declaring, { query: { "filter[status]": value } });
      await run(declaring, { query: { "filter[other]": value } });

      for (const [params] of repository[method].mock.calls) expect(params.extraWhere).toBeUndefined();
    });

    it("ignores the filter with the flag when nothing is declared", async () => {
      await run(plain, { query: { "filter[status]": "lost" }, listFilters: true });

      expect(received().extraWhere).toBeUndefined();
    });
  });

  it("joins a caller's own condition, each side in parentheses, with both params", async () => {
    await declaring.findByRelated({
      ...related,
      query,
      listFilters: true,
      extraWhere: { clause: "test.a = $a OR test.b = $b", params: { a: 1, b: 2 } },
    });

    expect(repository.findByRelated.mock.calls[0][0].extraWhere).toEqual({
      clause: "(test.a = $a OR test.b = $b) AND (test.status IN $listFilter_status)",
      params: { a: 1, b: 2, listFilter_status: ["draft"] },
    });
  });

  it("passes a caller's own condition unchanged when no filter is set", async () => {
    const extraWhere = { clause: "test.a = $a", params: { a: 1 } };
    await declaring.findByRelated({ ...related, query: {}, listFilters: true, extraWhere });

    expect(repository.findByRelated.mock.calls[0][0].extraWhere).toBe(extraWhere);
  });

  it("calls the repository with exactly today's arguments when nothing is declared", async () => {
    await plain.find({ query: {}, term: "acme", sort: "name" });
    await plain.findByRelated({ ...related, query: {}, sort: "name" });

    expect(repository.find.mock.calls[0][0]).toStrictEqual({
      fetchAll: undefined,
      term: "acme",
      orderBy: undefined,
      orderByFields: [{ field: "name", direction: "asc" }],
      cursor: expect.anything(),
    });
    expect(repository.findByRelated.mock.calls[0][0]).toStrictEqual({
      relationship: "owner",
      id: "u-1",
      fetchAll: undefined,
      term: undefined,
      orderBy: undefined,
      orderByFields: [{ field: "name", direction: "asc" }],
      filters: undefined,
      extraWhere: undefined,
      cursor: expect.anything(),
      updatedSince: undefined,
    });
  });

  describe("handlers", () => {
    const reply = { send: vi.fn() } as any;

    it("createCrudHandlers().findAll passes the flag on", async () => {
      const handlers = createCrudHandlers(() => declaring);
      await handlers.findAll(reply, { query, listFilters: true });
      await handlers.findAll(reply, { query });

      expect(repository.find.mock.calls[0][0].extraWhere).toEqual(statusWhere);
      expect(repository.find.mock.calls[1][0].extraWhere).toBeUndefined();
    });

    it("createRelationshipHandlers().findByRelated passes the flag on", async () => {
      const handlers = createRelationshipHandlers(() => declaring);
      await handlers.findByRelated(reply, { ...related, query, listFilters: true });
      await handlers.findByRelated(reply, { ...related, query });

      expect(repository.findByRelated.mock.calls[0][0].extraWhere).toEqual(statusWhere);
      expect(repository.findByRelated.mock.calls[1][0].extraWhere).toBeUndefined();
    });
  });
});

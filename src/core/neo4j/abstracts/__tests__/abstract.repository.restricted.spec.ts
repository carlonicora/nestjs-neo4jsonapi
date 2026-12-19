import { describe, expect, it, vi } from "vitest";
import { AbstractRepository } from "../abstract.repository";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const meta = (labelName: string, nodeName: string) => ({
  type: `${nodeName}s`,
  endpoint: `${nodeName}s`,
  nodeName,
  labelName,
});

const descriptor: any = {
  model: meta("Job", "job"),
  isCompanyScoped: true,
  fieldNames: ["name", "cost"],
  fields: { name: { type: "string" }, cost: { type: "number", restrictedTo: "m-1" } },
  fieldDefaults: {},
  relationships: {
    workers: {
      model: meta("Worker", "worker"),
      direction: "out",
      relationship: "STAFFED_BY",
      cardinality: "many",
      fields: [
        { name: "rate", type: "number", restrictedTo: "m-1" },
        { name: "qty", type: "number" },
      ],
    },
  },
};

class TestRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any = descriptor;
}

const buildSut = () => {
  const cls: Record<string, string> = { companyId: "c-1", userId: "u-1" };
  const clsService = { get: (key: string) => cls[key], has: (key: string) => cls[key] !== undefined };
  const neo4j = {
    initQuery: vi.fn(() => ({ query: "MATCH (company:Company {id: $companyId})", queryParams: { companyId: "c-1" } })),
    writeOne: vi.fn(async () => null),
    readScalars: vi.fn(async () => [] as any[]),
    validateRelatedNodes: vi.fn(async () => undefined),
    runInWriteTransaction: vi.fn(),
  };
  const securityService = {
    userHasAccess: vi.fn(() => ""),
    recordAccess: vi.fn(() => ""),
    recordAccessApplies: vi.fn(() => false),
  };
  const repo = new TestRepo(neo4j as any, securityService as any, clsService as any);
  (repo as any).rbacCacheInvalidator = { afterWrite: vi.fn(async () => undefined) };
  const written = () => {
    const call = neo4j.writeOne.mock.calls[0] as any[];
    return { query: squash(call[0].query), params: call[0].queryParams };
  };
  return { repo, written };
};

describe("AbstractRepository — restricted fields on writes", () => {
  it("put does not SET a restricted field missing from params", async () => {
    const { repo, written } = buildSut();
    await repo.put({ id: "j-1", name: "Install", workers: [] });
    expect(written().query).not.toContain(".cost =");
    expect(written().query).toContain("job.name = $name");
  });

  it("put SETs a restricted field present in params, an explicit null included", async () => {
    const { repo, written } = buildSut();
    await repo.put({ id: "j-1", name: "Install", cost: null, workers: [] });
    expect(written().query).toContain("job.cost = $cost");
  });

  it("put writes a restricted to-many edge key with CASE WHEN so kept lines keep it", async () => {
    const { repo, written } = buildSut();
    await repo.put({
      id: "j-1",
      name: "Install",
      workers: ["w-1", "w-2"],
      workersEdgeProps: { "w-1": { qty: 1 }, "w-2": { qty: 2, rate: 50 } },
    });
    const { query } = written();
    expect(query).toContain(
      "rel.rate = CASE WHEN 'rate' IN keys($workersPropertiesMap[id]) THEN $workersPropertiesMap[id].rate ELSE rel.rate END",
    );
    expect(query).toContain("rel.qty = $workersPropertiesMap[id].qty");
  });

  it("edge-only patch and addToRelationship keep a restricted edge value when the new value is null", async () => {
    const patchSut = buildSut();
    await patchSut.repo.patch({ id: "j-1", workersEdgePropsUpdate: { "w-1": { qty: 4 } } });
    const patchQuery = patchSut.written().query;
    expect(patchQuery).toContain(
      "rel.rate = CASE WHEN 'rate' IN keys($workersEdgePropsMap[relatedId]) THEN $workersEdgePropsMap[relatedId].rate ELSE rel.rate END",
    );
    expect(patchQuery).toContain("rel.qty = $workersEdgePropsMap[relatedId].qty");
    expect(patchQuery).not.toContain("CASE WHEN 'qty'");

    const addSut = buildSut();
    await addSut.repo.addToRelationship({
      id: "j-1",
      relationship: "workers",
      items: [{ id: "w-1", edgeProps: { qty: 1 } }],
    });
    const addQuery = addSut.written().query;
    expect(addQuery).toContain(
      "r.rate = CASE WHEN 'rate' IN keys(item.edgeProps) THEN item.edgeProps.rate ELSE r.rate END",
    );
    expect(addQuery).toContain("r.qty = item.edgeProps.qty");
    expect(addQuery).not.toContain("CASE WHEN 'qty'");
  });
});

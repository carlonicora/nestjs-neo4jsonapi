import { afterAll, describe, expect, it, vi } from "vitest";
import { defineEntity } from "../../../../common/helpers/define-entity";
import { entityDescriptorRegistry } from "../../../../common/registries/entity-descriptor.registry";
import { entityTenancyRegistry } from "../../../../common/registries/entity-tenancy.registry";
import { AbstractRepository } from "../abstract.repository";

/**
 * A projection (`isProjection: true`) is a read-only view of a label another descriptor owns:
 * it creates no schema at boot and every generic write refuses it, naming the descriptor, its
 * label and the label's owner. Reads are untouched.
 */
const relatedMeta = {
  type: "projection-repo-tags",
  endpoint: "projection-repo-tags",
  nodeName: "projectionRepoTag",
  labelName: "ProjectionRepoTag",
};

const OwnerDescriptor = defineEntity<any>()({
  type: "projection-repo-owners",
  endpoint: "projection-repo-owners",
  nodeName: "projectionRepoOwner",
  labelName: "ProjectionRepoOwner",
  fields: { name: { type: "string" } },
  relationships: {},
});

const ProjectionDescriptor = defineEntity<any>()({
  type: "projection-repo-rows",
  endpoint: "projection-repo-rows",
  nodeName: "projectionRepoRow",
  labelName: "ProjectionRepoOwner",
  isProjection: true,
  fields: { ownerName: { type: "string" }, total: { type: "number", kind: { type: "money" } } },
  relationships: {
    tags: { model: relatedMeta, direction: "out", relationship: "TAGGED", cardinality: "many" },
  },
});

afterAll(() => {
  entityDescriptorRegistry.unregister("projection-repo-owners");
  entityDescriptorRegistry.unregister("projection-repo-rows");
  entityTenancyRegistry.unregister("ProjectionRepoOwner");
});

class ProjectionRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any = ProjectionDescriptor;
}

const buildSut = () => {
  const cls: Record<string, string> = { companyId: "c-1", userId: "u-1" };
  const clsService = { get: (key: string) => cls[key], has: (key: string) => cls[key] !== undefined };
  const neo4j = {
    initQuery: vi.fn(() => ({ query: "MATCH (company:Company {id: $companyId})", queryParams: { companyId: "c-1" } })),
    writeOne: vi.fn(async () => null),
    read: vi.fn(async () => ({ records: [] })),
    readMany: vi.fn(async () => [{ id: "r-1" }]),
    readOne: vi.fn(async () => ({ id: "r-1" })),
    readScalars: vi.fn(async () => [] as any[]),
    validateRelatedNodes: vi.fn(async () => undefined),
    runInWriteTransaction: vi.fn(),
  };
  const securityService = {
    userHasAccess: vi.fn(() => ""),
    recordAccess: vi.fn(() => ""),
    recordAccessApplies: vi.fn(() => false),
  };
  const repo = new ProjectionRepo(neo4j as any, securityService as any, clsService as any);
  (repo as any).rbacCacheInvalidator = { afterWrite: vi.fn(async () => undefined) };
  return { repo, neo4j };
};

const REFUSAL =
  /projection-repo-rows is a projection of ProjectionRepoOwner \(owned by projection-repo-owners\) and takes no writes/;

describe("AbstractRepository — projection descriptor", () => {
  it("creates no constraint and no index at boot", async () => {
    const { repo, neo4j } = buildSut();
    await repo.onModuleInit();
    expect(neo4j.writeOne).not.toHaveBeenCalled();
    expect(neo4j.read).not.toHaveBeenCalled();
  });

  it("creates no schema for a hand-built projection descriptor that still lists some", async () => {
    const { repo, neo4j } = buildSut();
    (repo as any).descriptor = {
      ...ProjectionDescriptor,
      constraints: [{ property: "id", type: "UNIQUE" }],
      indexes: [{ name: "projectionRepoRow_search_index", properties: ["ownerName"], type: "FULLTEXT" }],
    };
    await repo.onModuleInit();
    expect(neo4j.writeOne).not.toHaveBeenCalled();
    expect(neo4j.read).not.toHaveBeenCalled();
  });

  it.each([
    ["create", (repo: ProjectionRepo) => repo.create({ id: "r-1", ownerName: "A" })],
    ["put", (repo: ProjectionRepo) => repo.put({ id: "r-1", ownerName: "A" })],
    ["patch", (repo: ProjectionRepo) => repo.patch({ id: "r-1", ownerName: "A" })],
    ["delete", (repo: ProjectionRepo) => repo.delete({ id: "r-1" })],
    [
      "addToRelationship",
      (repo: ProjectionRepo) => repo.addToRelationship({ id: "r-1", relationship: "tags", items: [{ id: "t-1" }] }),
    ],
    [
      "removeFromRelationship",
      (repo: ProjectionRepo) => repo.removeFromRelationship({ id: "r-1", relationship: "tags", itemIds: ["t-1"] }),
    ],
    [
      "withRecordAccess",
      (repo: ProjectionRepo) => repo.withRecordAccess({ ids: ["r-1"], action: "update" }, async () => undefined),
    ],
  ])("%s refuses a projection before touching the database", async (_name, call) => {
    const { repo, neo4j } = buildSut();
    await expect(call(repo)).rejects.toThrow(REFUSAL);
    expect(neo4j.writeOne).not.toHaveBeenCalled();
    expect(neo4j.runInWriteTransaction).not.toHaveBeenCalled();
    expect(neo4j.validateRelatedNodes).not.toHaveBeenCalled();
  });

  it("still reads", async () => {
    const { repo, neo4j } = buildSut();
    await expect(repo.find({})).resolves.toEqual([{ id: "r-1" }]);
    expect(neo4j.readMany).toHaveBeenCalledTimes(1);
  });

  it("does not search a projection through a fulltext index", async () => {
    const { repo, neo4j } = buildSut();
    await repo.find({ term: "acme" });
    const query = (neo4j.readMany.mock.calls[0] as any[])[0].query as string;
    expect(query).not.toContain("db.index.fulltext.queryNodes");
  });
});

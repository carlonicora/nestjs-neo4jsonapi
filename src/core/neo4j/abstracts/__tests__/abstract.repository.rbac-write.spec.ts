import { BadRequestException, NotFoundException } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import type { SecurityService } from "../../../security/services/security.service";
import type { Neo4jService } from "../../services/neo4j.service";
import { AbstractRepository } from "../abstract.repository";

/**
 * The path rule in the library writes (spec §5.6): `withRecordAccess` runs the write as today when
 * no rule applies, checks links only when only links apply, and otherwise runs before-check, link
 * check, write and after-check in one retried write transaction. `create` reads the new record
 * back with the creator's read rule. Every committed write tells the cache invalidator (§5.10).
 */
const { descriptorsByLabel } = vi.hoisted(() => ({ descriptorsByLabel: {} as Record<string, any[]> }));

vi.mock("../../../../foundations/rbac/access/rbac-access.constants", () => ({
  RBAC_LINKED_MARKER: "/*rbac:linked*/",
  rbacMarker: (label: string, kind?: string) => (kind ? `/*rbac:${label} ${kind}*/` : `/*rbac:${label}*/`),
  rbacExempt: (reason: string) => `/*rbac:exempt ${reason}*/`,
}));
vi.mock("../../../../foundations/rbac/access/rbac-cache.invalidator", () => ({
  RbacCacheInvalidator: class RbacCacheInvalidator {},
}));
vi.mock("../../../../common/registries/entity-descriptor.registry", () => ({
  entityDescriptorRegistry: { getByLabel: (label: string) => descriptorsByLabel[label] ?? [] },
}));

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const meta = (labelName: string, nodeName: string) => ({
  type: `${nodeName}s`,
  endpoint: `${nodeName}s`,
  nodeName,
  labelName,
});

const examDescriptor: any = {
  model: meta("Exam", "exam"),
  isCompanyScoped: true,
  fieldNames: ["name"],
  fields: { name: { type: "string" } },
  fieldDefaults: {},
  relationships: {
    student: { model: meta("User", "user"), direction: "in", relationship: "TAKEN_BY", cardinality: "one" },
  },
};

const subjectDescriptor: any = {
  model: meta("Subject", "subject"),
  isCompanyScoped: true,
  fieldNames: ["name"],
  fields: { name: { type: "string" } },
  fieldDefaults: {},
  relationships: {},
};

const topicDescriptor: any = {
  model: meta("Topic", "topic"),
  isCompanyScoped: true,
  fieldNames: ["name"],
  fields: { name: { type: "string" } },
  fieldDefaults: {},
  relationships: {
    subject: { model: meta("Subject", "subject"), direction: "in", relationship: "HAS_TOPIC", cardinality: "one" },
    tags: { model: meta("Tag", "tag"), direction: "out", relationship: "TAGGED", cardinality: "many" },
  },
};

class TestRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any;

  constructor(deps: { neo4j: any; securityService: any; clsService: any; descriptor: any }) {
    super(deps.neo4j, deps.securityService, deps.clsService);
    this.descriptor = deps.descriptor;
  }
}

const buildSut = (descriptor: any, applies: string[] = [], refused: string[] = []) => {
  const cls: Record<string, string> = { companyId: "c-1", userId: "u-1" };
  const clsService = { get: (key: string) => cls[key], has: (key: string) => cls[key] !== undefined };
  const events: string[] = [];
  const txRun = vi.fn(async (_query: string, _params?: Record<string, unknown>) => [] as any[]);
  const neo4j = {
    initQuery: vi.fn(() => ({
      query: "MATCH (company:Company {id: $companyId})",
      queryParams: { companyId: "c-1", currentUserId: "u-1" },
    })),
    writeOne: vi.fn(async () => {
      events.push("writeOne");
      return null;
    }),
    readScalars: vi.fn(async (_params: { map: (row: any) => any }) => [] as any[]),
    validateRelatedNodes: vi.fn(async () => {
      events.push("validateRelatedNodes");
    }),
    runInWriteTransaction: vi.fn(async (work: (tx: any) => Promise<any>, _options?: { retry?: boolean }) => {
      try {
        const result = await work({ run: txRun });
        events.push("commit");
        return result;
      } catch (error) {
        events.push("rollback");
        throw error;
      }
    }),
  } as unknown as Mocked<Neo4jService> & { runInWriteTransaction: any };
  const securityService = {
    userHasAccess: vi.fn(() => ""),
    // `refused`: the user's rule is `false`, which only a related read turns into a refusal.
    recordAccess: vi.fn((params: { label: string; action: string; related?: boolean }) =>
      params.related && refused.includes(`${params.label}|${params.action}`)
        ? `/*rbac:${params.label}*/ false`
        : `/*rbac:${params.label}*/ (P)`,
    ),
    recordAccessApplies: vi.fn(
      (params: { label: string; action: string; related?: boolean }) =>
        applies.includes(`${params.label}|${params.action}`) ||
        (!!params.related && refused.includes(`${params.label}|${params.action}`)),
    ),
  } as unknown as Mocked<SecurityService>;
  const repo = new TestRepo({ neo4j, securityService, clsService, descriptor });
  const rbacCacheInvalidator = {
    afterWrite: vi.fn(async (_params: { label: string; relationshipTypes: readonly string[] }) => undefined),
  };
  (repo as any).rbacCacheInvalidator = rbacCacheInvalidator;
  return { repo, neo4j, securityService, txRun, events, rbacCacheInvalidator };
};

/** readScalars returning the given ids (mapped through the caller's `map`). */
const scalarIds = (ids: string[]) => async (params: { map: (row: any) => any }) => ids.map((id) => params.map({ id }));

beforeEach(() => {
  for (const key of Object.keys(descriptorsByLabel)) delete descriptorsByLabel[key];
  descriptorsByLabel.Subject = [subjectDescriptor];
  descriptorsByLabel.Exam = [examDescriptor];
});

describe("AbstractRepository writes — path rule", () => {
  it("no rule: put runs exactly as today through writeOne", async () => {
    const { repo, neo4j, txRun } = buildSut(examDescriptor);
    await repo.put({ id: "e-1", name: "Maths", student: "u-1" });
    expect(neo4j.runInWriteTransaction).not.toHaveBeenCalled();
    expect(txRun).not.toHaveBeenCalled();
    expect(neo4j.readScalars).not.toHaveBeenCalled();
    expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
    const query = squash((neo4j.writeOne.mock.calls[0][0] as any).query);
    expect(query).toContain("MATCH (exam:Exam {id: $id})-[:BELONGS_TO]->(company) SET exam.updatedAt = datetime()");
    expect(query).not.toContain("rbac");
  });

  it("links only: assertLinkable runs, then writeOne", async () => {
    const { repo, neo4j } = buildSut(topicDescriptor, ["Subject|read"]);
    neo4j.readScalars.mockImplementationOnce(scalarIds(["s-1"]) as any);
    await repo.put({ id: "t-1", name: "Algebra", subject: "s-1" });
    expect(neo4j.runInWriteTransaction).not.toHaveBeenCalled();
    expect(neo4j.readScalars).toHaveBeenCalledTimes(1);
    expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
    expect(neo4j.validateRelatedNodes.mock.invocationCallOrder[0]).toBeLessThan(
      neo4j.readScalars.mock.invocationCallOrder[0],
    );
    expect(neo4j.readScalars.mock.invocationCallOrder[0]).toBeLessThan(neo4j.writeOne.mock.invocationCallOrder[0]);
    const check = neo4j.readScalars.mock.calls[0][0] as any;
    expect(squash(check.query)).toContain("MATCH (n:Subject)");
    expect(squash(check.query)).toContain("AND /*rbac:Subject*/ (P) WITH n, company, currentUser WHERE n.id IN $ids");
    expect(check.queryParams.ids).toEqual(["s-1"]);
  });

  it("links only: a subject the user cannot read is 403 and nothing is written", async () => {
    const { repo, neo4j } = buildSut(topicDescriptor, ["Subject|read"]);
    await expect(repo.put({ id: "t-1", name: "Algebra", subject: "s-9" })).rejects.toMatchObject({ status: 403 });
    expect(neo4j.writeOne).not.toHaveBeenCalled();
  });

  it("before-check refuses another's record with 403 and writes nothing", async () => {
    const { repo, txRun, events, neo4j } = buildSut(examDescriptor, ["Exam|update"]);
    txRun.mockResolvedValueOnce([]); // ids check: the rule hides it
    txRun.mockResolvedValueOnce([{ id: "e-1" }]); // existence probe: it exists
    await expect(repo.put({ id: "e-1", name: "Maths" })).rejects.toMatchObject({ status: 403 });
    expect(txRun).toHaveBeenCalledTimes(2);
    expect(squash(txRun.mock.calls[0][0])).toContain("AND /*rbac:Exam*/ (P)");
    expect(squash(txRun.mock.calls[0][0])).toContain("WHERE exam.id IN $ids RETURN exam.id AS id");
    expect(txRun.mock.calls[1][0]).toContain("/*rbac:Exam existence*/");
    // The probe looks in the caller's company only: another company's record is not found (404).
    expect(squash(txRun.mock.calls[1][0])).toMatch(/^MATCH \(company:Company \{id: \$companyId\}\) MATCH \(exam:Exam/);
    expect(txRun.mock.calls[1][1]).toMatchObject({ companyId: "c-1", currentUserId: null, searchValue: "e-1" });
    expect(events).toContain("rollback");
    expect(events).not.toContain("commit");
    expect(neo4j.writeOne).not.toHaveBeenCalled();
  });

  it("missing id is 404 before the write", async () => {
    const { repo, txRun } = buildSut(examDescriptor, ["Exam|update"]);
    await expect(repo.put({ id: "nope", name: "Maths" })).rejects.toBeInstanceOf(NotFoundException);
    expect(txRun).toHaveBeenCalledTimes(2);
  });

  it("after-check refuses an update that leaves the path, rolled back", async () => {
    const { repo, txRun, events } = buildSut(examDescriptor, ["Exam|update"]);
    txRun.mockResolvedValueOnce([{ id: "e-1" }]); // before-check
    txRun.mockResolvedValueOnce([]); // the write
    txRun.mockResolvedValueOnce([]); // after-check: no longer reachable
    await expect(repo.put({ id: "e-1", name: "Maths", student: "u-2" })).rejects.toMatchObject({ status: 403 });
    expect(txRun).toHaveBeenCalledTimes(3);
    expect(squash(txRun.mock.calls[1][0])).toContain("SET exam.updatedAt = datetime()");
    expect(squash(txRun.mock.calls[2][0])).toContain("WHERE exam.id IN $ids RETURN exam.id AS id");
    expect(events).toContain("rollback");
    expect(events).not.toContain("commit");
  });

  it("delete has no after-check", async () => {
    const { repo, txRun, events, securityService } = buildSut(examDescriptor, ["Exam|delete"]);
    txRun.mockResolvedValueOnce([{ id: "e-1" }]);
    await repo.delete({ id: "e-1" });
    expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "Exam", alias: "exam", action: "delete" });
    expect(txRun).toHaveBeenCalledTimes(2);
    expect(squash(txRun.mock.calls[1][0])).toContain("DETACH DELETE exam");
    expect(events).toContain("commit");
  });

  it("delete runs companionStatements inside the record-access transaction, before the delete", async () => {
    const { repo, txRun, events } = buildSut(examDescriptor, ["Exam|delete"]);
    txRun.mockResolvedValueOnce([{ id: "e-1" }]);
    await repo.delete({ id: "e-1", companionStatements: [{ query: "MATCH (o:Owned) DETACH DELETE o", params: {} }] });
    expect(txRun).toHaveBeenCalledTimes(3);
    expect(txRun.mock.calls[1][0]).toBe("MATCH (o:Owned) DETACH DELETE o");
    expect(squash(txRun.mock.calls[2][0])).toContain("DETACH DELETE exam");
    expect(events).toContain("commit");
  });

  it("removeFromRelationship has the after-check and no relatedIds", async () => {
    const { repo, txRun, events, neo4j, securityService } = buildSut(topicDescriptor, ["Topic|update", "Tag|read"]);
    txRun.mockResolvedValueOnce([{ id: "t-1" }]);
    txRun.mockResolvedValueOnce([]);
    txRun.mockResolvedValueOnce([{ id: "t-1" }]);
    await repo.removeFromRelationship({ id: "t-1", relationship: "tags", itemIds: ["g-1"] });
    expect(txRun).toHaveBeenCalledTimes(3);
    expect(squash(txRun.mock.calls[1][0])).toContain("DELETE r");
    expect(squash(txRun.mock.calls[2][0])).toContain("WHERE topic.id IN $ids RETURN topic.id AS id");
    expect(securityService.recordAccessApplies).not.toHaveBeenCalledWith(expect.objectContaining({ label: "Tag" }));
    expect(neo4j.readScalars).not.toHaveBeenCalled();
    expect(events).toContain("commit");
  });

  it("addToRelationship passes the added ids as relatedIds", async () => {
    const { repo } = buildSut(topicDescriptor);
    const spy = vi.spyOn(repo, "withRecordAccess");
    await repo.addToRelationship({ id: "t-1", relationship: "tags", items: [{ id: "g-1" }, { id: "g-2" }] });
    expect(spy).toHaveBeenCalledWith(
      {
        ids: ["t-1"],
        action: "update",
        relatedIds: [{ label: "Tag", ids: ["g-1", "g-2"] }],
        afterCheck: true,
        relationshipTypes: ["TAGGED"],
      },
      expect.any(Function),
    );
  });

  it("assertLinkable runs after assertRelatedInCompany", async () => {
    const { repo, neo4j } = buildSut(topicDescriptor, ["Subject|read"]);
    neo4j.readScalars.mockImplementationOnce(scalarIds(["s-1"]) as any);
    await repo.patch({ id: "t-1", subject: "s-1" });
    expect(neo4j.readScalars).toHaveBeenCalledTimes(1);
    expect(neo4j.validateRelatedNodes.mock.invocationCallOrder[0]).toBeLessThan(
      neo4j.readScalars.mock.invocationCallOrder[0],
    );
  });

  it("assertLinkable: a missing related id stays 400", async () => {
    const { repo, neo4j } = buildSut(topicDescriptor, ["Subject|read"]);
    neo4j.validateRelatedNodes.mockRejectedValueOnce(
      new BadRequestException("One or more related nodes do not exist."),
    );
    await expect(repo.patch({ id: "t-1", subject: "s-x" })).rejects.toBeInstanceOf(BadRequestException);
    expect(neo4j.readScalars).not.toHaveBeenCalled();
    expect(neo4j.writeOne).not.toHaveBeenCalled();
  });

  it("assertLinkable skips a label with no registered descriptor", async () => {
    const { repo, neo4j } = buildSut(topicDescriptor, ["Tag|read"]);
    await repo.addToRelationship({ id: "t-1", relationship: "tags", items: [{ id: "g-1" }] });
    expect(neo4j.readScalars).not.toHaveBeenCalled();
    expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
  });

  it("linking to a label whose read rule is false reads nothing and is 403; nothing is written", async () => {
    const { repo, neo4j, securityService } = buildSut(topicDescriptor, [], ["Subject|read"]);
    await expect(repo.put({ id: "t-1", name: "Algebra", subject: "s-1" })).rejects.toMatchObject({ status: 403 });
    expect(securityService.recordAccessApplies).toHaveBeenCalledWith({
      label: "Subject",
      action: "read",
      related: true,
    });
    const check = neo4j.readScalars.mock.calls[0][0] as any;
    expect(squash(check.query)).toContain("AND /*rbac:Subject*/ false WITH n");
    expect(neo4j.writeOne).not.toHaveBeenCalled();
  });

  it("create linking to a label whose read rule is false is 403 before the write", async () => {
    const { repo, neo4j, txRun } = buildSut(topicDescriptor, [], ["Subject|read"]);
    await expect(repo.create({ id: "t-1", name: "Algebra", subject: "s-1" })).rejects.toMatchObject({ status: 403 });
    expect(neo4j.writeOne).not.toHaveBeenCalled();
    expect(txRun).not.toHaveBeenCalled();
  });

  it("the repository's own label with read false is not refused by the link check", async () => {
    descriptorsByLabel.Topic = [topicDescriptor];
    const { repo, neo4j, securityService } = buildSut(topicDescriptor, [], ["Topic|read"]);
    await expect(repo.assertLinkable([{ label: "Topic", ids: ["t-2"] }])).resolves.toBeUndefined();
    expect(securityService.recordAccessApplies).toHaveBeenCalledWith({ label: "Topic", action: "read" });
    expect(neo4j.readScalars).not.toHaveBeenCalled();
  });

  it("withRecordAccess asks for retry", async () => {
    const { repo, txRun, neo4j } = buildSut(examDescriptor, ["Exam|update"]);
    txRun.mockResolvedValueOnce([{ id: "e-1" }]);
    txRun.mockResolvedValueOnce([]);
    txRun.mockResolvedValueOnce([{ id: "e-1" }]);
    await repo.patch({ id: "e-1", name: "Maths" });
    expect(neo4j.runInWriteTransaction).toHaveBeenCalledWith(expect.any(Function), { retry: true });
  });

  it("create read-back: missing row is 403 and rolled back", async () => {
    const { repo, txRun, events, neo4j } = buildSut(examDescriptor, ["Exam|read"]);
    txRun.mockResolvedValueOnce([]); // create
    txRun.mockResolvedValueOnce([]); // read-back: not readable
    await expect(repo.create({ id: "e-1", name: "Maths" })).rejects.toMatchObject({ status: 403 });
    expect(squash(txRun.mock.calls[0][0])).toContain("CREATE (exam:Exam {");
    expect(squash(txRun.mock.calls[1][0])).toContain("MATCH (exam:Exam {id: $searchValue})");
    expect(squash(txRun.mock.calls[1][0])).toContain("AND /*rbac:Exam*/ (P)");
    expect(txRun.mock.calls[1][1]).toMatchObject({ searchValue: "e-1" });
    expect(events).toContain("rollback");
    expect(neo4j.runInWriteTransaction).toHaveBeenCalledWith(expect.any(Function), { retry: true });
    expect(neo4j.writeOne).not.toHaveBeenCalled();
  });

  it("create read-back: present row commits", async () => {
    const { repo, txRun, events } = buildSut(examDescriptor, ["Exam|read"]);
    txRun.mockResolvedValueOnce([]);
    txRun.mockResolvedValueOnce([{ id: "e-1" }]);
    await repo.create({ id: "e-1", name: "Maths" });
    expect(events).toContain("commit");
  });

  it("create: read rule not a path writes through writeOne as today", async () => {
    const { repo, neo4j, txRun } = buildSut(examDescriptor);
    await repo.create({ id: "e-1", name: "Maths" });
    expect(neo4j.writeOne).toHaveBeenCalledTimes(1);
    expect(neo4j.runInWriteTransaction).not.toHaveBeenCalled();
    expect(txRun).not.toHaveBeenCalled();
  });

  it("assertRecordAccess with several ids: one missing and existing is 403", async () => {
    const { repo, neo4j } = buildSut(examDescriptor, ["Exam|update"]);
    neo4j.readScalars.mockImplementationOnce(scalarIds(["a"]) as any);
    neo4j.readScalars.mockImplementationOnce(scalarIds(["b"]) as any);
    await expect(repo.assertRecordAccess({ ids: ["a", "b"], action: "update" })).rejects.toMatchObject({
      status: 403,
    });
    const check = neo4j.readScalars.mock.calls[0][0] as any;
    expect(check.queryParams.ids).toEqual(["a", "b"]);
    const probe = neo4j.readScalars.mock.calls[1][0] as any;
    expect(probe.query).toContain("/*rbac:Exam existence*/");
    expect(squash(probe.query)).toMatch(/^MATCH \(company:Company \{id: \$companyId\}\) MATCH \(exam:Exam/);
    expect(probe.queryParams).toMatchObject({ companyId: "c-1", currentUserId: null, searchValue: "b" });
  });

  it("assertRecordAccess: a record only another company holds is 404, never 403", async () => {
    const { repo, neo4j } = buildSut(examDescriptor, ["Exam|update"]);
    neo4j.readScalars.mockImplementationOnce(scalarIds([]) as any); // the rule hides it
    neo4j.readScalars.mockImplementationOnce(scalarIds([]) as any); // the company-bound probe finds nothing
    await expect(repo.assertRecordAccess({ ids: ["x-1"], action: "update" })).rejects.toMatchObject({ status: 404 });
    const probe = neo4j.readScalars.mock.calls[1][0] as any;
    expect(probe.queryParams.companyId).toBe("c-1");
  });

  it("assertRecordAccess with no company in the context probes every company", async () => {
    const { repo, neo4j } = buildSut(examDescriptor, ["Exam|update"]);
    (repo as any).clsService = { get: () => undefined, has: () => false };
    neo4j.readScalars.mockImplementationOnce(scalarIds([]) as any);
    neo4j.readScalars.mockImplementationOnce(scalarIds(["x-1"]) as any);
    await expect(repo.assertRecordAccess({ ids: ["x-1"], action: "update" })).rejects.toMatchObject({ status: 403 });
    const probe = neo4j.readScalars.mock.calls[1][0] as any;
    expect(probe.query).not.toContain("MATCH (company:Company");
    expect(probe.queryParams.companyId).toBeNull();
  });

  it("buildCompanyExistenceProbe returns the company-bound match and its company, or neither", () => {
    const { repo } = buildSut(examDescriptor);
    const bound = (repo as any).buildCompanyExistenceProbe({ searchField: "id" });
    expect(bound.companyId).toBe("c-1");
    expect(squash(bound.query)).toMatch(
      /^MATCH \(company:Company \{id: \$companyId\}\) MATCH \(exam:Exam \{id: \$searchValue\}\).*\/\*rbac:Exam existence\*\/ true WITH exam$/,
    );

    (repo as any).clsService = { get: () => undefined, has: () => false };
    const unbound = (repo as any).buildCompanyExistenceProbe({ searchField: "id" });
    expect(unbound.companyId).toBeNull();
    expect(unbound.query).not.toContain("MATCH (company:Company");
  });

  it("assertRecordAccess returns at once when recordAccessApplies is false", async () => {
    const { repo, neo4j } = buildSut(examDescriptor);
    await repo.assertRecordAccess({ ids: ["a", "b"], action: "update" });
    expect(neo4j.readScalars).not.toHaveBeenCalled();
  });

  it("cache invalidation after commit", async () => {
    const { repo, rbacCacheInvalidator } = buildSut(examDescriptor);
    await repo.put({ id: "e-1", name: "Maths", student: "u-2" });
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenCalledWith({ label: "Exam", relationshipTypes: ["TAKEN_BY"] });
  });

  it("cache invalidation is skipped when the write threw", async () => {
    const { repo, neo4j, rbacCacheInvalidator } = buildSut(examDescriptor);
    neo4j.writeOne.mockRejectedValueOnce(new Error("boom"));
    await expect(repo.put({ id: "e-1", name: "Maths", student: "u-2" })).rejects.toThrow("boom");
    expect(rbacCacheInvalidator.afterWrite).not.toHaveBeenCalled();
  });

  it("cache invalidation names the written relationships per write", async () => {
    const { repo, rbacCacheInvalidator } = buildSut(topicDescriptor);
    await repo.patch({ id: "t-1", name: "x" });
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenLastCalledWith({ label: "Topic", relationshipTypes: [] });
    await repo.addToRelationship({ id: "t-1", relationship: "tags", items: [{ id: "g-1" }] });
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenLastCalledWith({ label: "Topic", relationshipTypes: ["TAGGED"] });
    await repo.delete({ id: "t-1" });
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenLastCalledWith({
      label: "Topic",
      relationshipTypes: ["HAS_TOPIC", "TAGGED"],
    });
  });

  it("cache invalidation after an app write through withRecordAccess", async () => {
    const { repo, rbacCacheInvalidator } = buildSut(topicDescriptor);
    await repo.withRecordAccess({ ids: ["t-1"], action: "update" }, async () => undefined);
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenLastCalledWith({ label: "Topic", relationshipTypes: [] });
    await repo.withRecordAccess(
      { ids: ["t-1"], action: "update", relationshipTypes: ["HAS_TOPIC"] },
      async () => undefined,
    );
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenLastCalledWith({
      label: "Topic",
      relationshipTypes: ["HAS_TOPIC"],
    });
    await repo.withRecordAccess({ ids: ["t-1"], action: "delete" }, async () => undefined);
    expect(rbacCacheInvalidator.afterWrite).toHaveBeenLastCalledWith({
      label: "Topic",
      relationshipTypes: ["HAS_TOPIC", "TAGGED"],
    });
  });

  it("cache invalidation after an app write is skipped when the write threw", async () => {
    const { repo, rbacCacheInvalidator } = buildSut(topicDescriptor);
    await expect(
      repo.withRecordAccess({ ids: ["t-1"], action: "update" }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(rbacCacheInvalidator.afterWrite).not.toHaveBeenCalled();
  });
});

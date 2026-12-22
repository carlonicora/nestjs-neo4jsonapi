import { HttpException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import type { SecurityService } from "../../../security/services/security.service";
import type { Neo4jService } from "../../services/neo4j.service";
import { AbstractRepository } from "../abstract.repository";

/**
 * The path rule in the library reads (spec §5.5): every branch of buildDefaultMatch() ends its
 * WHERE with the rule from SecurityService.recordAccess, `_validateForbidden` skips it with the
 * existence marker, findByRelated / findByRelatedEdge apply the related label's read rule, and
 * the default return statement starts with the linked-records marker (SC-13).
 */
vi.mock("../../../../foundations/rbac/access/rbac-access.constants", () => ({
  RBAC_LINKED_MARKER: "/*rbac:linked*/",
  rbacMarker: (label: string, kind?: string) => (kind ? `/*rbac:${label} ${kind}*/` : `/*rbac:${label}*/`),
  rbacExempt: (reason: string) => `/*rbac:exempt ${reason}*/`,
}));
vi.mock("../../../../foundations/rbac/access/rbac-cache.invalidator", () => ({
  RbacCacheInvalidator: class RbacCacheInvalidator {},
}));

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

const userMeta = { type: "users", endpoint: "users", nodeName: "user", labelName: "User" };

const companyDescriptor: any = {
  model: { nodeName: "exam", type: "exams", labelName: "Exam" },
  isCompanyScoped: true,
  fulltextIndexName: "exam_search_index",
  defaultOrderBy: "updatedAt DESC",
  fieldNames: ["name"],
  fields: { name: { type: "string" } },
  fieldDefaults: {},
  relationships: {
    student: { model: userMeta, direction: "in", relationship: "TAKEN_BY", cardinality: "one" },
  },
};

const tenancyDescriptor: any = {
  model: { nodeName: "exam", type: "exams", labelName: "Exam" },
  isCompanyScoped: false,
  tenancy: { via: "student" },
  fieldNames: [],
  fields: {},
  fieldDefaults: {},
  relationships: {
    student: { model: userMeta, direction: "in", relationship: "TAKEN_BY", cardinality: "one" },
  },
};

const genericDescriptor: any = {
  model: { nodeName: "exam", type: "exams", labelName: "Exam" },
  isCompanyScoped: false,
  fieldNames: [],
  fields: {},
  fieldDefaults: {},
  relationships: {},
};

class TestRepo extends AbstractRepository<any, any> {
  protected readonly descriptor: any;

  constructor(deps: { neo4j: any; securityService: any; clsService: any; descriptor: any }) {
    super(deps.neo4j, deps.securityService, deps.clsService);
    this.descriptor = deps.descriptor;
  }

  public defaultMatch(options?: {
    searchField?: string;
    blockCompanyAndUser?: boolean;
    action?: "read" | "update" | "delete";
    skipRule?: { reason: string };
  }): string {
    return this.buildDefaultMatch(options);
  }

  public returnStatement(): string {
    return this.buildReturnStatement();
  }
}

const buildSut = (descriptor: any, options?: { readOne?: any }) => {
  const cls: Record<string, string> = { companyId: "c-1", userId: "u-1" };
  const clsService = { get: (key: string) => cls[key], has: (key: string) => cls[key] !== undefined };
  const captured: string[] = [];
  const neo4j = {
    initQuery: vi.fn(() => ({ query: "", queryParams: { companyId: "c-1", currentUserId: "u-1" } })),
    readMany: vi.fn(async (q: any) => {
      captured.push(q.query);
      return [];
    }),
    readOne: vi.fn(async (q: any) => {
      captured.push(q.query);
      return options?.readOne ? options.readOne(q) : { id: "x" };
    }),
  } as unknown as Mocked<Neo4jService>;
  const securityService = {
    userHasAccess: vi.fn(() => ""),
    recordAccess: vi.fn((params: { label: string }) => `/*rbac:${params.label}*/ (P)`),
    recordAccessApplies: vi.fn(() => true),
  } as unknown as Mocked<SecurityService>;
  const repo = new TestRepo({ neo4j, securityService, clsService, descriptor });
  return { repo, neo4j, securityService, captured };
};

describe("AbstractRepository reads — path rule", () => {
  it("company-scoped branch", () => {
    const { repo, securityService } = buildSut(companyDescriptor);
    const cypher = squash(repo.defaultMatch());
    expect(cypher).toContain("WHERE ($companyId IS NULL OR EXISTS {");
    expect(cypher).toContain("}) AND /*rbac:Exam*/ (P)");
    expect(cypher).toContain("WITH exam, company, currentUser");
    expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "Exam", alias: "exam", action: "read" });
  });

  it("tenancy branch is parenthesised", () => {
    const { repo } = buildSut(tenancyDescriptor);
    const cypher = squash(repo.defaultMatch());
    expect(cypher).toContain(
      "WHERE ($companyId IS NULL OR EXISTS { MATCH (exam)<-[:TAKEN_BY]-(:User)-[:BELONGS_TO]->(company) }) AND /*rbac:",
    );
  });

  it("generic branch", () => {
    const { repo } = buildSut(genericDescriptor);
    const cypher = squash(repo.defaultMatch());
    expect(cypher).toBe("MATCH (exam:Exam) WHERE /*rbac:Exam*/ (P) WITH exam");
    expect(cypher.indexOf("WHERE /*rbac:")).toBeLessThan(cypher.indexOf("WITH exam"));
  });

  it("action is passed through", () => {
    const { repo, securityService } = buildSut(companyDescriptor);
    repo.defaultMatch({ action: "update" });
    expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "Exam", alias: "exam", action: "update" });
  });

  it("skipRule replaces the rule with the exempt marker and keeps the company match", () => {
    const { repo, securityService } = buildSut(companyDescriptor);
    const cypher = squash(repo.defaultMatch({ skipRule: { reason: "document numbering" } }));
    expect(cypher).toContain("WHERE ($companyId IS NULL OR EXISTS { MATCH (exam)-[:BELONGS_TO]-(company) })");
    expect(cypher).toContain("AND /*rbac:exempt document numbering*/ true");
    expect(cypher).not.toContain("(P)");
    expect(cypher).toContain("WITH exam, company, currentUser");
    expect(securityService.recordAccess).not.toHaveBeenCalled();
  });

  it("skipRule keeps the tenancy predicate", () => {
    const { repo } = buildSut(tenancyDescriptor);
    const cypher = squash(repo.defaultMatch({ skipRule: { reason: "document numbering" } }));
    expect(cypher).toContain(
      "WHERE ($companyId IS NULL OR EXISTS { MATCH (exam)<-[:TAKEN_BY]-(:User)-[:BELONGS_TO]->(company) }) AND /*rbac:exempt document numbering*/ true",
    );
  });

  it("without skipRule no exempt marker is emitted", () => {
    const { repo } = buildSut(companyDescriptor);
    expect(repo.defaultMatch()).not.toContain("rbac:exempt");
  });

  it("blockCompanyAndUser keeps the rule", () => {
    const { repo, securityService } = buildSut(companyDescriptor);
    const cypher = squash(repo.defaultMatch({ blockCompanyAndUser: true }));
    expect(cypher).toContain("AND /*rbac:Exam*/ (P)");
    expect(cypher).toMatch(/WITH exam$/);
    expect(securityService.recordAccess).toHaveBeenCalledTimes(1);
  });

  it("_validateForbidden skips the rule and marks existence", async () => {
    // First readOne (the filtered read) finds nothing, the existence probe finds the record.
    let call = 0;
    const { repo, securityService, captured } = buildSut(companyDescriptor, {
      readOne: () => (call++ === 0 ? null : { id: "e-1" }),
    });
    await expect(repo.findById({ id: "e-1" })).rejects.toMatchObject({ status: 403 });
    expect(captured).toHaveLength(2);
    expect(captured[1]).toContain("/*rbac:Exam existence*/");
    expect(captured[1]).not.toContain("(P)");
    // recordAccess ran once, for the filtered read only.
    expect(securityService.recordAccess).toHaveBeenCalledTimes(1);
  });

  it("_validateForbidden probes the caller's company only, so another company's record is not found", async () => {
    const probes: any[] = [];
    let call = 0;
    const { repo } = buildSut(companyDescriptor, {
      readOne: (q: any) => {
        if (call++ === 0) return null; // the filtered read
        probes.push(q);
        return null; // the company-bound probe: the id exists only in another company
      },
    });
    await expect(repo.findById({ id: "e-other" })).resolves.toBeNull();
    expect(probes).toHaveLength(1);
    expect(squash(probes[0].query)).toMatch(/^MATCH \(company:Company \{id: \$companyId\}\) MATCH \(exam:Exam/);
    expect(probes[0].queryParams).toMatchObject({ companyId: "c-1", currentUserId: null, searchValue: "e-other" });
  });

  it("_validateForbidden with no company in the context probes every company", async () => {
    const probes: any[] = [];
    let call = 0;
    const { repo } = buildSut(companyDescriptor, {
      readOne: (q: any) => {
        if (call++ === 0) return null;
        probes.push(q);
        return { id: "e-1" };
      },
    });
    (repo as any).clsService = { get: () => undefined, has: () => false };
    await expect(repo.findById({ id: "e-1" })).rejects.toMatchObject({ status: 403 });
    expect(probes[0].query).not.toContain("MATCH (company:Company");
    expect(probes[0].queryParams.companyId).toBeNull();
  });

  it("_validateForbidden answers null when the record does not exist", async () => {
    const { repo } = buildSut(companyDescriptor, { readOne: () => null });
    await expect(repo.findById({ id: "missing" })).resolves.toBeNull();
  });

  it("findById, find, findByIds, findByRelated, findByRelatedEdge and the fulltext branch all contain the rule", async () => {
    const { repo, captured } = buildSut(companyDescriptor);
    await repo.findById({ id: "e-1" });
    await repo.find({});
    await repo.find({ term: "maths" });
    await repo.findByIds({ ids: ["e-1"] });
    await repo.findByRelated({ relationship: "student", id: "u-2" });
    await repo.findByRelated({ relationship: "student", id: "u-2", term: "maths" });
    await repo.findByRelatedEdge({
      cypherLabel: "TAKEN_BY",
      cypherDirection: "in",
      relatedLabel: "User",
      relatedId: "u-2",
    });
    expect(captured).toHaveLength(7);
    for (const query of captured) expect(query).toContain("AND /*rbac:Exam*/ (P)");
  });

  it("buildReturnStatement starts with /*rbac:linked*/", () => {
    const { repo } = buildSut(companyDescriptor);
    expect(repo.returnStatement().trimStart().startsWith("/*rbac:linked*/")).toBe(true);
  });

  it("findByRelated applies the related label's read rule", async () => {
    const { repo, securityService, captured } = buildSut(companyDescriptor);
    await repo.findByRelated({ relationship: "student", id: "u-2" });
    await repo.findByRelated({ relationship: "student", id: "u-2", term: "maths" });
    expect(securityService.recordAccess).toHaveBeenCalledWith({
      label: "User",
      alias: "related",
      action: "read",
      related: true,
    });

    const plain = squash(captured[0]);
    expect(plain).toContain("WHERE related.id IN $relatedIds AND /*rbac:User*/ (P)");

    const fulltext = squash(captured[1]);
    expect(fulltext).toContain(
      "EXISTS { MATCH (node)<-[:TAKEN_BY]-(related:User) WHERE related.id IN $relatedIds AND /*rbac:User*/ (P) }",
    );
  });

  it("findByRelatedEdge applies params.relatedLabel's read rule", async () => {
    const { repo, securityService, captured } = buildSut(companyDescriptor);
    await repo.findByRelatedEdge({
      cypherLabel: "SUPERVISED_BY",
      cypherDirection: "out",
      relatedLabel: "Teacher",
      relatedId: ["t-1"],
    });
    expect(securityService.recordAccess).toHaveBeenCalledWith({
      label: "Teacher",
      alias: "related",
      action: "read",
      related: true,
    });
    expect(squash(captured[0])).toContain(
      "MATCH (exam)-[:SUPERVISED_BY]->(related:Teacher) WHERE related.id IN $relatedIds AND /*rbac:Teacher*/ (P)",
    );
  });

  it("a related label that is the repository's own keeps the own-label rule (no related flag)", async () => {
    const { repo, securityService } = buildSut(companyDescriptor);
    await repo.findByRelatedEdge({
      cypherLabel: "FOLLOWS",
      cypherDirection: "out",
      relatedLabel: "Exam",
      relatedId: ["e-0"],
    });
    expect(securityService.recordAccess).toHaveBeenCalledWith({ label: "Exam", alias: "related", action: "read" });
  });

  it("a refused related label filters to nothing, with its marker", async () => {
    const { repo, securityService, captured } = buildSut(companyDescriptor);
    securityService.recordAccess.mockImplementation((params: any) =>
      params.related ? `/*rbac:${params.label}*/ false` : `/*rbac:${params.label}*/ true`,
    );
    await repo.findByRelated({ relationship: "student", id: "u-2" });
    expect(squash(captured[0])).toContain("WHERE related.id IN $relatedIds AND /*rbac:User*/ false");
  });

  it("a 403 from the existence probe is an HttpException", async () => {
    let call = 0;
    const { repo } = buildSut(companyDescriptor, { readOne: () => (call++ === 0 ? null : { id: "e-1" }) });
    await expect(repo.findById({ id: "e-1" })).rejects.toBeInstanceOf(HttpException);
  });

  it("findReadableIds: company, the entity's own rule and the related permission rule", async () => {
    const { repo, neo4j, securityService } = buildSut(companyDescriptor);
    (securityService.userHasAccess as any).mockReturnValue("WITH exam WHERE OWN_RULE");
    (securityService.recordAccess as any).mockImplementation((params: any) => (params.related ? "RELATED" : "OPEN"));
    (neo4j as any).readScalars = vi.fn(async ({ map }: any) => [map({ id: "e-1" })]);

    await expect(repo.findReadableIds({ ids: ["e-1", "e-2"] })).resolves.toEqual(["e-1"]);

    const call = (neo4j as any).readScalars.mock.calls[0][0];
    const cypher = squash(call.query);
    expect(cypher).toContain("WHERE ($companyId IS NULL OR EXISTS {");
    expect(cypher).toMatch(
      /WITH exam WHERE OWN_RULE WITH exam WHERE exam\.id IN \$ids AND RELATED RETURN DISTINCT exam\.id AS id$/,
    );
    expect(call.queryParams).toMatchObject({ companyId: "c-1", currentUserId: "u-1", ids: ["e-1", "e-2"] });
  });

  it("findReadableIds with no id reads nothing", async () => {
    const { repo, neo4j } = buildSut(companyDescriptor);
    (neo4j as any).readScalars = vi.fn();
    await expect(repo.findReadableIds({ ids: [] })).resolves.toEqual([]);
    expect((neo4j as any).readScalars).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach } from "vitest";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { RbacPermissionRepository } from "./rbac-permission.repository";

describe("RbacPermissionRepository.findEffectivePermissionsForUser", () => {
  let neo4j: { read: ReturnType<typeof vi.fn> };
  let repository: RbacPermissionRepository;

  beforeEach(() => {
    neo4j = { read: vi.fn().mockResolvedValue({ records: [] }) };
    repository = new RbacPermissionRepository(neo4j as unknown as Neo4jService);
  });

  it("binds the given company by id", async () => {
    await repository.findEffectivePermissionsForUser("u1", "c1");
    const [query, params] = neo4j.read.mock.calls[0];
    expect(query).toContain("MATCH (company:Company {id: $companyId})");
    expect(query).not.toContain("BELONGS_TO");
    expect(params).toEqual({ userId: "u1", companyId: "c1" });
  });

  it("without a company keeps the legacy BELONGS_TO binding", async () => {
    await repository.findEffectivePermissionsForUser("u1");
    expect(neo4j.read.mock.calls[0][0]).toContain("-[:BELONGS_TO]->(company:Company)");
  });
});

describe("RbacPermissionRepository.findModuleNames", () => {
  it("maps module id to name through readMany, and skips the query for no ids", async () => {
    const neo4j = {
      initQuery: vi.fn(() => ({ query: "", queryParams: {} })),
      readMany: vi.fn().mockResolvedValue([{ id: "m1", name: "Opportunity" }]),
    };
    const repository = new RbacPermissionRepository(neo4j as unknown as Neo4jService);

    await expect(repository.findModuleNames(["m1"])).resolves.toEqual(new Map([["m1", "Opportunity"]]));
    const query = neo4j.readMany.mock.calls[0][0];
    expect(query.query).toContain("WHERE module.id IN $ids");
    expect(query.queryParams).toEqual({ ids: ["m1"] });

    await expect(repository.findModuleNames([])).resolves.toEqual(new Map());
    expect(neo4j.readMany).toHaveBeenCalledTimes(1);
  });
});

describe("RbacPermissionRepository.findRoleIdsForUser", () => {
  let neo4j: { readScalars: ReturnType<typeof vi.fn> };
  let repository: RbacPermissionRepository;

  beforeEach(() => {
    neo4j = {
      readScalars: vi.fn(async (params: { map: (row: any) => unknown }) =>
        [{ id: "r1" }, { id: "r2" }].map((row) => params.map(row)),
      ),
    };
    repository = new RbacPermissionRepository(neo4j as unknown as Neo4jService);
  });

  it("reads the memberships in the company plus platform memberships", async () => {
    await expect(repository.findRoleIdsForUser({ userId: "u1", companyId: "c1" })).resolves.toEqual(["r1", "r2"]);
    const { query, queryParams } = neo4j.readScalars.mock.calls[0][0];
    expect(query).toContain("HAS_MEMBERSHIP");
    expect(query).toContain("IN_COMPANY");
    expect(query).toContain("NOT (ms)-[:IN_COMPANY]->(:Company)");
    expect(queryParams).toEqual({ userId: "u1", companyId: "c1" });
  });

  it("reads platform memberships only without a company", async () => {
    await repository.findRoleIdsForUser({ userId: "u1", companyId: null });
    await repository.findRoleIdsForUser({ userId: "u1", companyId: "c1" });
    const [withoutCompany, withCompany] = neo4j.readScalars.mock.calls.map((call) => call[0]);
    expect(withoutCompany.queryParams).toEqual({ userId: "u1", companyId: null });
    expect(withoutCompany.query).toBe(withCompany.query);
    expect(withoutCompany.query).toContain("$companyId IS NOT NULL AND");
  });

  it("carries the exempt marker", async () => {
    await repository.findRoleIdsForUser({ userId: "u1", companyId: "c1" });
    expect(neo4j.readScalars.mock.calls[0][0].query).toContain("/*rbac:exempt role loading*/");
  });
});

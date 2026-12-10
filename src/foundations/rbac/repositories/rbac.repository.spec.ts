import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Mocked } from "vitest";
import { RbacRepository } from "./rbac.repository";
import { SystemRoles } from "../../../common/constants/system.roles";
import { Neo4jScalarRow, Neo4jService } from "../../../core/neo4j/services/neo4j.service";

/**
 * The repository reads scalar rows through `Neo4jService.readScalars` (03-repositories.md § "Scalar rows"),
 * never raw `result.records`. The mock runs the repository's own `map` over the given rows, as the real
 * service does after converting driver values.
 */
const scalarRows = (rows: Neo4jScalarRow[]) =>
  vi.fn(async (params: { map: (row: Neo4jScalarRow) => unknown }) => rows.map((row) => params.map(row)));

describe("RbacRepository", () => {
  let repository: RbacRepository;
  let mockNeo4j: Mocked<Pick<Neo4jService, "read" | "readScalars">>;

  beforeEach(() => {
    mockNeo4j = {
      read: vi.fn(),
      readScalars: vi.fn(),
    } as Mocked<Pick<Neo4jService, "read" | "readScalars">>;
  });

  afterEach(() => vi.clearAllMocks());

  const build = (paths: Record<string, string[]> = {}) =>
    new RbacRepository(mockNeo4j as unknown as Neo4jService, paths);

  describe("findPermissionMappings", () => {
    it("reads scalar rows of roles with HAS_PERMISSIONS, excluding Administrator, and never raw records", async () => {
      mockNeo4j.readScalars.mockImplementation(
        scalarRows([{ roleId: "role-1", moduleId: "mod-1", permissions: '[{"type":"read","value":true}]' }]),
      );

      repository = build();
      const result = await repository.findPermissionMappings();

      expect(mockNeo4j.read).not.toHaveBeenCalled();
      expect(mockNeo4j.readScalars).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.stringContaining("HAS_PERMISSIONS"),
          queryParams: { administratorRoleId: SystemRoles.Administrator },
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0].roleId).toBe("role-1");
      expect(result[0].moduleId).toBe("mod-1");
      expect(result[0].permissions).toEqual({ read: true });
    });

    it("returns an empty array when no permission mappings exist", async () => {
      mockNeo4j.readScalars.mockImplementation(scalarRows([]));

      repository = build();
      expect(await repository.findPermissionMappings()).toEqual([]);
    });

    it("builds the composite id roleId:moduleId and treats null permissions as none", async () => {
      mockNeo4j.readScalars.mockImplementation(
        scalarRows([
          { roleId: "r1", moduleId: "m1", permissions: "[]" },
          { roleId: "r2", moduleId: "m2", permissions: null },
        ]),
      );

      repository = build();
      const result = await repository.findPermissionMappings();

      expect(result.map((r) => r.id)).toEqual(["r1:m1", "r2:m2"]);
      expect(result[1].permissions).toEqual({});
    });

    it("propagates a read failure instead of returning an empty list", async () => {
      mockNeo4j.readScalars.mockRejectedValue(new Error("db down"));

      repository = build();
      await expect(repository.findPermissionMappings()).rejects.toThrow("db down");
    });
  });

  describe("findModuleRelationshipPaths", () => {
    it("reads module ids as scalar rows and looks paths up by module id, never raw records", async () => {
      mockNeo4j.readScalars.mockImplementation(scalarRows([{ moduleId: "mod-1" }, { moduleId: "mod-2" }]));

      repository = build({ "mod-1": ["owner", "company.user"], "mod-2": ["owner"], pipelines: ["must-not-be-used"] });
      const result = await repository.findModuleRelationshipPaths();

      expect(mockNeo4j.read).not.toHaveBeenCalled();
      expect(mockNeo4j.readScalars).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.stringContaining("MATCH (m:Module)") }),
      );
      expect(result.map((r) => [r.moduleId, r.paths])).toEqual([
        ["mod-1", ["owner", "company.user"]],
        ["mod-2", ["owner"]],
      ]);
    });

    it("falls back to the lower-cased module name, without spaces, for a map keyed by name", async () => {
      mockNeo4j.readScalars.mockImplementation(
        scalarRows([
          { moduleId: "mod-1", moduleName: "Document Folder" },
          { moduleId: "mod-2", moduleName: "Account" },
        ]),
      );

      repository = build({ documentfolder: ["owner"], "mod-2": ["company.user"], account: ["must-not-be-used"] });
      const result = await repository.findModuleRelationshipPaths();

      expect(result.map((r) => [r.moduleId, r.paths])).toEqual([
        ["mod-1", ["owner"]],
        ["mod-2", ["company.user"]],
      ]);
    });

    it("returns empty paths when the module has no entry in MODULE_USER_PATHS", async () => {
      mockNeo4j.readScalars.mockImplementation(scalarRows([{ moduleId: "mod-1", moduleName: "Pipelines" }]));

      repository = build();
      const result = await repository.findModuleRelationshipPaths();

      expect(result[0].paths).toEqual([]);
    });

    it("returns an empty array when there are no modules", async () => {
      mockNeo4j.readScalars.mockImplementation(scalarRows([]));

      repository = build({ "mod-1": ["owner"] });
      expect(await repository.findModuleRelationshipPaths()).toEqual([]);
    });
  });
});

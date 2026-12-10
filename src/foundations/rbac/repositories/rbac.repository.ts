import { Injectable, Inject, Optional } from "@nestjs/common";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { PermissionMapping } from "../entities/permission-mapping.entity";
import { ModuleRelationshipPaths } from "../entities/module-paths.entity";
import { mapPermissionMappingFromRow } from "../entities/permission-mapping.map";
import { mapModulePathsFromRow } from "../entities/module-paths.map";
import { MODULE_USER_PATHS_TOKEN } from "../rbac.constants";
import { SystemRoles } from "../../../common/constants/system.roles";

@Injectable()
export class RbacRepository {
  constructor(
    private readonly neo4j: Neo4jService,
    @Optional()
    @Inject(MODULE_USER_PATHS_TOKEN)
    private readonly moduleUserPaths: Record<string, string[]> = {},
  ) {}

  async findPermissionMappings(): Promise<PermissionMapping[]> {
    // Rows are HAS_PERMISSIONS edges, not nodes: read them as scalar rows (03-repositories.md § "Scalar rows").
    return this.neo4j.readScalars({
      query: `
      MATCH (role:Role)-[perm:HAS_PERMISSIONS]->(module:Module)
      WHERE role.id <> $administratorRoleId
      RETURN
        role.id AS roleId,
        module.id AS moduleId,
        perm.permissions AS permissions
      ORDER BY role.name ASC, module.name ASC
      `,
      queryParams: { administratorRoleId: SystemRoles.Administrator },
      map: (row) =>
        mapPermissionMappingFromRow({
          roleId: String(row.roleId),
          moduleId: String(row.moduleId),
          permissions: typeof row.permissions === "string" ? row.permissions : null,
        }),
    });
  }

  async findModuleRelationshipPaths(): Promise<ModuleRelationshipPaths[]> {
    // MODULE_USER_PATHS is keyed by module id (generate-rbac-paths writes it from module-id.map.json).
    // An older map keyed by the lower-cased module name without spaces is still read, as a fallback.
    return this.neo4j.readScalars({
      query: `
      MATCH (m:Module)
      RETURN m.id AS moduleId, m.name AS moduleName
      `,
      queryParams: {},
      map: (row) => {
        const moduleId = String(row.moduleId);
        const moduleName = String(row.moduleName ?? "")
          .toLowerCase()
          .replace(/\s+/g, "");
        const paths = this.moduleUserPaths[moduleId] ?? this.moduleUserPaths[moduleName] ?? [];
        return mapModulePathsFromRow({ moduleId, paths });
      },
    });
  }
}

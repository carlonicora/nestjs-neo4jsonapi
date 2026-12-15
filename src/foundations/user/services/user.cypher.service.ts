import { Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { CypherService } from "../../../core/neo4j/services/cypher.service";
import { SecurityService } from "../../../core/security/services/security.service";
import type { RbacRecordAction } from "../../rbac/access/rbac-access.constants";
import { userMeta } from "../../user/entities/user.meta";

@Injectable()
export class UserCypherService {
  constructor(
    private readonly cypherService: CypherService,
    private readonly clsService: ClsService,
    private readonly securityService: SecurityService,
  ) {}

  /**
   * The caller's User match: tenant scope (company in context) plus the
   * caller's record rule for `action` (default `read`, spec 5.5).
   */
  default(params?: { searchField?: string; action?: RbacRecordAction }): string {
    return `
      MATCH (${userMeta.nodeName}:${userMeta.labelName}${params?.searchField ? ` {${params.searchField}: $searchValue}` : ``})
      WHERE ($companyId IS NULL
      OR EXISTS {
        MATCH (user)-[:BELONGS_TO]-(company)
      })
      AND ${this.securityService.recordAccess({ label: userMeta.labelName, alias: userMeta.nodeName, action: params?.action ?? "read" })}
    `;
  }

  userHasAccess = (): string => {
    return ``;
  };

  returnStatement = (): string => {
    return `
        RETURN ${userMeta.nodeName}
    `;
  };
}

import { Inject, Injectable, Optional } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { RbacPermissionRepository } from "../repositories/rbac-permission.repository";
import { PERMISSIONS_ENFORCE } from "../rbac.tokens";
import { ModulePermissionService } from "./module-permission.service";

/**
 * The four permission flags resolved per module by the RBAC permission model.
 *
 * String-literal union (not the `Action` enum from `common/enums/action.ts`)
 * so it can be re-exported from the library root without a name collision —
 * same reasoning as the rbac DSL's non-exported `Action` type.
 */
export type RbacAction = "read" | "create" | "update" | "delete";

/**
 * Answers `can(userId, moduleId, action, companyId?)` using the same
 * `featureModuleQuery` permission resolution as the rest of the app
 * (AuthRepository at login, UserModulesRepository for the chatbot catalog).
 *
 * Consumed by the MCP layer and the operator agent to gate reads and writes
 * per tool call.
 *
 * The company judged is the explicit `companyId` when given, else the
 * request's company from CLS, else (no CLS company) the legacy
 * `(User)-[:BELONGS_TO]->(Company)` edge.
 *
 * With `permissions.enforce` on, it delegates to `ModulePermissionService`
 * with that company, so tool calls and HTTP routes never disagree: a record
 * path allows at section level. With it off, only `true` allows; a record
 * path refuses.
 */
@Injectable()
export class RbacPermissionService {
  constructor(
    private readonly repository: RbacPermissionRepository,
    @Optional() @Inject(ModulePermissionService) private readonly modulePermissions?: ModulePermissionService,
    @Optional() @Inject(ClsService) private readonly cls?: ClsService,
    @Optional() @Inject(PERMISSIONS_ENFORCE) private readonly enforce?: boolean,
  ) {}

  /**
   * Whether the user may perform `action` on the module in a company.
   *
   * @param params.companyId - The company to judge. When absent, the request's
   *   company from CLS is used; with no CLS company, the gate-off check falls
   *   back to the legacy `BELONGS_TO` edge. Pass it for checks made outside a
   *   request (for example at the end of an agent run).
   * @returns Gate on: `ModulePermissionService.allows` (`true` or a record
   *   path allows at section level). Gate off: true iff the effective flag
   *   resolves to `true` (a record path refuses). Unknown modules always deny.
   */
  async can(params: { userId: string; moduleId: string; action: RbacAction; companyId?: string }): Promise<boolean> {
    const companyId: string | undefined =
      params.companyId ?? (this.cls?.isActive() ? (this.cls.get("companyId") ?? undefined) : undefined);

    if (this.enforce === true && this.modulePermissions) {
      return this.modulePermissions.allows({
        userId: params.userId,
        companyId,
        moduleId: params.moduleId,
        action: params.action,
      });
    }

    const perms = await this.repository.findEffectivePermissionsForUser(params.userId, companyId);
    return perms.get(params.moduleId)?.[params.action] === true;
  }
}

import { Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { RbacPermissionRepository } from "../repositories/rbac-permission.repository";
import { RBAC_ROLES_CLS_KEY } from "./rbac-access.constants";
import { RbacAccessRegistry } from "./rbac-access.registry";

/**
 * Loads the role ids the record rule is evaluated against, once per request.
 *
 * Reads CLS `userId` and `companyId` (already resolved by the guard: the
 * `x-companyid` company of a platform Administrator, the OAuth token's company,
 * or none for `AnyScopeAuthGuard`) and sets CLS `rbacRoles` to the role ids of
 * the user's memberships in that company plus the platform memberships.
 *
 * A no-op without a CLS user, and when the app's matrix holds no path at all:
 * then no rule reads `rbacRoles` and the query is skipped.
 *
 * CLS `roles` (from the token) is left as it is.
 */
@Injectable()
export class RbacRoleLoader {
  constructor(
    private readonly cls: ClsService,
    private readonly repository: RbacPermissionRepository,
  ) {}

  async load(): Promise<void> {
    const userId = this.cls.get<string | undefined>("userId");
    if (!userId) return;
    if (!RbacAccessRegistry.hasAnyPath()) return;

    const companyId = this.cls.get<string | undefined>("companyId") ?? null;
    const roleIds = await this.repository.findRoleIdsForUser({ userId, companyId });
    this.cls.set(RBAC_ROLES_CLS_KEY, roleIds);
  }
}

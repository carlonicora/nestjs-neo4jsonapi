import { Inject, Injectable, Optional } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { FieldAccessResolver } from "../../../common/interfaces/field-access.interface";
import { RbacPermissionService } from "./rbac-permission.service";

/**
 * Field access by module permission: the CLS user may see (Read) or write (Update) a field
 * marked `restrictedTo: <module id>` when `RbacPermissionService.can` allows that action on
 * the module, so it honours `permissions.enforce` like every other library check. With no
 * user in CLS (workers, crons, migrations) nothing is restricted.
 */
@Injectable()
export class ModuleFieldAccessResolver implements FieldAccessResolver {
  constructor(
    private readonly permissions: RbacPermissionService,
    @Optional() @Inject(ClsService) private readonly cls?: ClsService,
  ) {}

  async allows(params: { moduleId: string; action: "read" | "update" }): Promise<boolean> {
    const userId: string | undefined = this.cls?.isActive() ? (this.cls.get("userId") ?? undefined) : undefined;
    if (!userId) return true;
    return this.permissions.can({ userId, moduleId: params.moduleId, action: params.action });
  }
}

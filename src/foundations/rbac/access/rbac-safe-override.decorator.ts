import { SetMetadata } from "@nestjs/common";
import { RBAC_SAFE_OVERRIDE_METADATA } from "./rbac-access.constants";

/**
 * Marks a repository method that overrides a guarded `AbstractRepository` method (see
 * `RBAC_GUARDED_METHODS`) and still applies the record rule, usually by calling the library's
 * method or its helpers (`buildDefaultMatch`, `withRecordAccess`). A no-op at runtime: the boot
 * check `RbacOverrideAuditService` reads it and accepts the override.
 */
export function RbacSafeOverride(): MethodDecorator {
  return SetMetadata(RBAC_SAFE_OVERRIDE_METADATA, true);
}

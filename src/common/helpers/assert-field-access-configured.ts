import { EntityDescriptor } from "../interfaces/entity.schema.interface";
import { FieldAccessResolver } from "../interfaces/field-access.interface";
import { restrictedFieldsOf } from "./restricted-fields";

/**
 * Field-level restriction fails closed. Throws when any of `descriptors` (projections included)
 * declares a field or an edge field `restrictedTo` a module and no `resolver` is registered:
 * without one those fields would be sent to, and written by, every user. Returns when a resolver
 * is registered or nothing is restricted.
 *
 * Run once at boot by `JsonApiService.onApplicationBootstrap` over every descriptor
 * `defineEntity()` registered.
 */
export function assertFieldAccessConfigured(params: {
  descriptors: EntityDescriptor<any, any>[];
  resolver: FieldAccessResolver | undefined;
}): void {
  if (params.resolver) return;

  const restricted: string[] = [];
  for (const descriptor of params.descriptors) {
    const type = descriptor?.model?.type ?? "(unknown type)";
    const { fields, edgeFields } = restrictedFieldsOf(descriptor);
    for (const [name, moduleId] of Object.entries(fields))
      restricted.push(`${type}.${name} (restrictedTo ${moduleId})`);
    for (const [relationship, names] of Object.entries(edgeFields))
      for (const [name, moduleId] of Object.entries(names))
        restricted.push(`${type}.${relationship}.${name} (restrictedTo ${moduleId})`);
  }
  if (restricted.length === 0) return;

  throw new Error(
    `Field access is not configured: ${restricted.join(", ")} are restricted, but no FIELD_ACCESS_RESOLVER is registered, ` +
      `so every user would read and write them. Register one (bootstrap() imports RbacPermissionModule, which provides ` +
      `ModuleFieldAccessResolver) or remove restrictedTo.`,
  );
}

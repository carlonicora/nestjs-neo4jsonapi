/** DI token of the resolver that decides whether the CLS user may see or write a restricted field. */
export const FIELD_ACCESS_RESOLVER = Symbol("FIELD_ACCESS_RESOLVER");

/**
 * Decides access to fields marked `restrictedTo` on an entity descriptor.
 * Consumers inject it with `@Optional() @Inject(FIELD_ACCESS_RESOLVER)`: when none is
 * registered, nothing is restricted.
 */
export interface FieldAccessResolver {
  /** true when the CLS user may perform `action` on `moduleId`; true when no user is in CLS. */
  allows(params: { moduleId: string; action: "read" | "update" }): Promise<boolean>;
}

/** DI token of the resolver that decides whether the CLS user may see or write a restricted field. */
export const FIELD_ACCESS_RESOLVER = Symbol("FIELD_ACCESS_RESOLVER");

/**
 * Decides access to fields marked `restrictedTo` on an entity descriptor.
 *
 * Read it through `JsonApiService.fieldAccessResolver`, which is never undefined. An app that
 * declares any `restrictedTo` field must register one under FIELD_ACCESS_RESOLVER (bootstrap()
 * does, through RbacPermissionModule): `JsonApiService` refuses to start otherwise. An app
 * with no restricted field may register none, and then reads `UNRESTRICTED_FIELD_ACCESS`.
 */
export interface FieldAccessResolver {
  /** true when the CLS user may perform `action` on `moduleId`; true when no user is in CLS. */
  allows(params: { moduleId: string; action: "read" | "update" }): Promise<boolean>;
}

/**
 * The resolver `JsonApiService.fieldAccessResolver` returns when the app registers none. It
 * allows everything, and is reachable only in an app where no descriptor declares
 * `restrictedTo`: `JsonApiService` refuses to start otherwise.
 */
export const UNRESTRICTED_FIELD_ACCESS: FieldAccessResolver = Object.freeze({
  allows: async (): Promise<boolean> => true,
});

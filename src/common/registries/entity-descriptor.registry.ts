import { EntityDescriptor } from "../interfaces/entity.schema.interface";

/**
 * JSON:API type → entity descriptor, filled by `defineEntity()` at import time (projections
 * excluded). Lets type-generic code read a descriptor from the type a request names, e.g. the
 * offline change-set merge finding the rich-text fields (`kind: { type: "richtext" }`) of a record.
 *
 * NOT @Injectable: populated before NestJS bootstraps, like `modelRegistry`. The first
 * descriptor registered for a type is kept.
 *
 * Also keeps label → every descriptor of the label (projections included), in registration
 * order: the RBAC path compiler reads a label's relationships from them.
 */
export class EntityDescriptorRegistry {
  private readonly entries = new Map<string, EntityDescriptor<any, any>>();
  private readonly byLabel = new Map<string, EntityDescriptor<any, any>[]>();

  register(descriptor: EntityDescriptor<any, any>): void {
    const type = descriptor.model?.type;
    if (!type || this.entries.has(type)) return;
    this.entries.set(type, descriptor);
  }

  /** Adds a descriptor, projections included, to its label's list (registration order). */
  registerLabel(descriptor: EntityDescriptor<any, any>): void {
    const label = descriptor.model?.labelName;
    if (!label) return;
    const descriptors = this.byLabel.get(label) ?? [];
    if (descriptors.includes(descriptor)) return;
    descriptors.push(descriptor);
    this.byLabel.set(label, descriptors);
  }

  /** Every descriptor registered for `label` (projections included), in registration order; `[]` when none. */
  getByLabel(label: string): EntityDescriptor<any, any>[] {
    return this.byLabel.get(label) ?? [];
  }

  /**
   * Every descriptor `defineEntity()` registered, projections included, each once, in label
   * registration order. Read at boot by checks that must see every declared field (the
   * field-access check of `JsonApiService`).
   */
  all(): EntityDescriptor<any, any>[] {
    const seen = new Set<EntityDescriptor<any, any>>();
    for (const descriptors of this.byLabel.values()) for (const descriptor of descriptors) seen.add(descriptor);
    for (const descriptor of this.entries.values()) seen.add(descriptor);
    return Array.from(seen);
  }

  get(type: string): EntityDescriptor<any, any> | undefined {
    return this.entries.get(type);
  }

  /** The descriptor whose model answers on `endpoint` (first path segment), if any. */
  getByEndpoint(endpoint: string): EntityDescriptor<any, any> | undefined {
    for (const descriptor of this.entries.values()) if (descriptor.model?.endpoint === endpoint) return descriptor;
    return undefined;
  }

  /** Names of the descriptor fields declared `kind: { type: "richtext" }` (empty for an unknown type). */
  richTextFields(type: string): string[] {
    const descriptor = this.entries.get(type);
    if (!descriptor) return [];
    return Object.entries(descriptor.fields ?? {})
      .filter(([, def]: [string, any]) => def?.kind?.type === "richtext")
      .map(([name]) => name);
  }

  /** Test helper: removes one type (or every type) from the registry, label lists included. */
  unregister(type?: string): void {
    if (type === undefined) {
      this.entries.clear();
      this.byLabel.clear();
      return;
    }
    this.entries.delete(type);
    for (const [label, descriptors] of this.byLabel) {
      const kept = descriptors.filter((descriptor) => descriptor.model?.type !== type);
      if (kept.length) this.byLabel.set(label, kept);
      else this.byLabel.delete(label);
    }
  }
}

export const entityDescriptorRegistry = new EntityDescriptorRegistry();

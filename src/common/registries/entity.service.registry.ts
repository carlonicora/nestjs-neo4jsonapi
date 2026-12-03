import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { AbstractService } from "../../core/neo4j/abstracts/abstract.service";

/**
 * Maps an entity `model.type` to the service that owns that entity.
 *
 * Filled only through `GraphDescriptorRegistry.register({ descriptor, moduleId, service })`
 * during module init, and sealed at application bootstrap. Read it with `get()` from
 * `onApplicationBootstrap` or later.
 */
@Injectable()
export class EntityServiceRegistry implements OnApplicationBootstrap {
  private readonly logger = new Logger(EntityServiceRegistry.name);
  private readonly byType = new Map<string, AbstractService<any, any>>();
  private sealed = false;

  /**
   * @internal Called only by GraphDescriptorRegistry.register. Throws when the service is
   * missing or not an AbstractService, when its model type differs from `type`, when `type`
   * already has a different service, or when called after application bootstrap.
   */
  register(type: string, service: AbstractService<any, any>): void {
    const className = (service as any)?.constructor?.name;

    if (!(service instanceof AbstractService)) {
      throw new Error(
        `EntityServiceRegistry: the service registered for type "${type}" is missing or not an AbstractService` +
          (className ? ` (received ${className}).` : "."),
      );
    }

    if (this.sealed) {
      throw new Error(
        `EntityServiceRegistry: cannot register ${className} for type "${type}" after application bootstrap.`,
      );
    }

    const serviceType = (service as any).model?.type;
    if (serviceType !== type) {
      throw new Error(
        `EntityServiceRegistry: ${className} serves type "${serviceType}" but was registered for type "${type}".`,
      );
    }

    const existing = this.byType.get(type);
    if (existing) {
      if (existing === service) return;
      throw new Error(
        `EntityServiceRegistry: type "${type}" is already registered with ${existing.constructor?.name}; ` +
          `cannot register ${className} as well.`,
      );
    }

    this.byType.set(type, service);
  }

  onApplicationBootstrap(): void {
    this.sealed = true;
    const pairs = Array.from(this.byType.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([type, service]) => `${type} -> ${service.constructor?.name}`);
    this.logger.log(`Registered ${pairs.length} entity services: ${pairs.join(", ")}`);
  }

  get(type: string): AbstractService<any, any> | undefined {
    return this.byType.get(type);
  }

  listTypes(): string[] {
    return Array.from(this.byType.keys());
  }
}

import { Injectable, Logger } from "@nestjs/common";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { AbstractService } from "../../../core/neo4j/abstracts/abstract.service";
import { DescriptorSource } from "./graph.catalog.service";

interface RegisteredEntry {
  descriptor: any; // EntityDescriptor<any, any>
  moduleId: string;
}

@Injectable()
export class GraphDescriptorRegistry implements DescriptorSource {
  private readonly logger = new Logger(GraphDescriptorRegistry.name);
  private readonly entries: RegisteredEntry[] = [];
  private logged = false;

  constructor(private readonly entityServices: EntityServiceRegistry) {}

  /**
   * Register a feature-module's descriptor with the chatbot graph catalog.
   *
   * `moduleId` must be the stable UUID of the `(Module)` node seeded in the
   * host app's Neo4j migrations. Matching the ID — not the name — means the
   * catalog continues to work after module renames and is decoupled from the
   * host app's naming conventions.
   *
   * `service` is the `AbstractService` that owns the entity (the one carrying its
   * `*FromDTO` / `delete` overrides). The AI read and write tools resolve the entity's
   * service through `EntityServiceRegistry`, which holds exactly this service under
   * `descriptor.model.type`. Throws when the service is missing, serves another type,
   * or the type is already registered with a different service.
   */
  register(params: { descriptor: any; moduleId: string; service: AbstractService<any, any> }): void {
    this.entityServices.register(params.descriptor.model.type, params.service);
    this.entries.push({ descriptor: params.descriptor, moduleId: params.moduleId });
  }

  loadAll(): any[] {
    const out = this.entries.map((e) => ({
      model: e.descriptor.model,
      description: e.descriptor.description,
      moduleId: e.moduleId,
      isCompanyScoped: e.descriptor.isCompanyScoped !== false,
      tenancy: e.descriptor.tenancy,
      isProjection: e.descriptor.isProjection === true,
      fields: e.descriptor.fields ?? {},
      relationships: e.descriptor.relationships ?? {},
      chat: e.descriptor.chat,
      bridge: e.descriptor.bridge,
    }));
    if (!this.logged) {
      this.logged = true;
      this.logger.log(
        `loadAll: ${out.length} descriptors: ` +
          JSON.stringify(
            out.map((d) => ({
              type: d.model.type,
              moduleId: d.moduleId,
              hasDescription: !!d.description,
              hasBridge: !!d.bridge,
            })),
          ),
      );
    }
    return out;
  }
}

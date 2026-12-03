import { describe, expect, it } from "vitest";
import { EntityServiceRegistry } from "../../../../common/registries/entity.service.registry";
import { AbstractService } from "../../../../core/neo4j/abstracts/abstract.service";
import { GraphDescriptorRegistry } from "../descriptor.source";

describe("GraphDescriptorRegistry", () => {
  function serviceWithType(type: string) {
    const svc = Object.create(AbstractService.prototype);
    svc.model = { type, nodeName: type, labelName: type };
    return svc;
  }

  it("register forwards the service under descriptor.model.type", () => {
    const entityServices = new EntityServiceRegistry();
    const graphRegistry = new GraphDescriptorRegistry(entityServices);
    const service = serviceWithType("npcs");

    graphRegistry.register({ descriptor: { model: { type: "npcs" } }, moduleId: "module-npc", service });

    expect(entityServices.get("npcs")).toBe(service);
    const all = graphRegistry.loadAll();
    expect(all).toHaveLength(1);
    expect(all[0].moduleId).toBe("module-npc");
  });

  it("register throws when the service belongs to another type", () => {
    const entityServices = new EntityServiceRegistry();
    const graphRegistry = new GraphDescriptorRegistry(entityServices);

    expect(() =>
      graphRegistry.register({
        descriptor: { model: { type: "npcs" } },
        moduleId: "module-npc",
        service: serviceWithType("campaigns"),
      }),
    ).toThrow();
    expect(graphRegistry.loadAll()).toEqual([]);
  });
});

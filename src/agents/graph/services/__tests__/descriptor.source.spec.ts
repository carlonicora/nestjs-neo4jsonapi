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
    const service = serviceWithType("articles");

    graphRegistry.register({ descriptor: { model: { type: "articles" } }, moduleId: "module-article", service });

    expect(entityServices.get("articles")).toBe(service);
    const all = graphRegistry.loadAll();
    expect(all).toHaveLength(1);
    expect(all[0].moduleId).toBe("module-article");
  });

  it("register throws when the service belongs to another type", () => {
    const entityServices = new EntityServiceRegistry();
    const graphRegistry = new GraphDescriptorRegistry(entityServices);

    expect(() =>
      graphRegistry.register({
        descriptor: { model: { type: "articles" } },
        moduleId: "module-article",
        service: serviceWithType("projects"),
      }),
    ).toThrow();
    expect(graphRegistry.loadAll()).toEqual([]);
  });
});

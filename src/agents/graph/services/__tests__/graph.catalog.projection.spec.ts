import { describe, expect, it } from "vitest";
import { EntityServiceRegistry } from "../../../../common/registries/entity.service.registry";
import { AbstractService } from "../../../../core/neo4j/abstracts/abstract.service";
import { GraphDescriptorRegistry } from "../descriptor.source";
import { GraphCatalogService } from "../graph.catalog.service";

/**
 * A projection's `fields` are columns a custom query returns, not properties of the label, so a
 * projection never describes the label to the assistant: it is left out of the catalog (and so
 * of the graph indexes and the AI read/write tools that read it), even when it carries a
 * description and is registered with the graph registry.
 */
const MODULE = "11111111-1111-1111-1111-111111111111";

const owner = {
  model: { type: "accounts", nodeName: "account", labelName: "Account" },
  description: "A customer account.",
  isCompanyScoped: true,
  fields: { name: { type: "string", description: "Account name." } },
  relationships: {},
};

const projection = {
  model: { type: "account-reports", nodeName: "accountReport", labelName: "Account" },
  description: "Per-request report rows.",
  isCompanyScoped: true,
  isProjection: true,
  fields: { client_name: { type: "string", description: "Client name column." } },
  relationships: {},
};

function serviceFor(type: string) {
  const service = Object.create(AbstractService.prototype);
  service.model = { type, nodeName: type, labelName: type };
  return service;
}

describe("GraphCatalogService — projections", () => {
  it("passes isProjection through the graph registry and leaves projections out of the catalog", () => {
    const registry = new GraphDescriptorRegistry(new EntityServiceRegistry());
    registry.register({ descriptor: owner, moduleId: MODULE, service: serviceFor("accounts") });
    registry.register({ descriptor: projection, moduleId: MODULE, service: serviceFor("account-reports") });

    expect(registry.loadAll().map((d) => [d.model.type, d.isProjection])).toEqual([
      ["accounts", false],
      ["account-reports", true],
    ]);

    const catalog = new GraphCatalogService(registry);
    catalog.buildCatalog();

    expect(catalog.getAllEntities().map((e) => e.type)).toEqual(["accounts"]);
    expect(catalog.getEntityDetail("account-reports", [MODULE])).toBeNull();
    expect(catalog.getMapFor([MODULE])).not.toContain("client_name");
  });
});

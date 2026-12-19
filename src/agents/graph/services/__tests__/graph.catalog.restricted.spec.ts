import { describe, expect, it } from "vitest";
import { GraphCatalogService } from "../graph.catalog.service";

const MODULE = "11111111-1111-1111-1111-111111111111";
const COST_MODULE = "99999999-9999-9999-9999-999999999999";

function descriptor(opts: Partial<any>): any {
  return {
    model: { type: opts.type, nodeName: opts.type, labelName: opts.type },
    description: opts.description,
    moduleId: opts.moduleId,
    isCompanyScoped: true,
    fields: opts.fields ?? {},
    relationships: opts.relationships ?? {},
    chat: opts.chat,
  };
}

const entries = descriptor({
  type: "entries",
  moduleId: MODULE,
  description: "A logged entry.",
  fields: {
    name: { type: "string", description: "Display name." },
    rate: { type: "number", description: "Hourly rate in cents.", restrictedTo: COST_MODULE },
  },
  relationships: {
    lines: {
      model: { type: "lines", nodeName: "line", labelName: "Line" },
      direction: "out",
      relationship: "HAS_LINE",
      cardinality: "many",
      description: "Lines of this entry.",
      fields: [
        { name: "quantity", type: "number" },
        { name: "unitCost", type: "number", restrictedTo: COST_MODULE },
      ],
    },
  },
});

const lines = descriptor({
  type: "lines",
  moduleId: MODULE,
  description: "A line.",
  fields: { label: { type: "string", description: "Label." } },
});

function catalog(): GraphCatalogService {
  const svc = new GraphCatalogService({ loadAll: () => [entries, lines] } as any);
  svc.buildCatalog();
  return svc;
}

describe("GraphCatalogService restricted fields", () => {
  it("getEntityDetail drops a restricted field for a user without the module", () => {
    const detail = catalog().getEntityDetail("entries", [MODULE]);
    expect(detail?.fields.map((f) => f.name)).toEqual(["name"]);
  });

  it("keeps it for a user with the module", () => {
    const detail = catalog().getEntityDetail("entries", [MODULE, COST_MODULE]);
    expect(detail?.fields.map((f) => f.name)).toEqual(["name", "rate"]);
    expect(detail?.fields.find((f) => f.name === "rate")?.restrictedTo).toBe(COST_MODULE);
  });

  it("drops restricted edge fields the same way", () => {
    const svc = catalog();
    const without = svc.getEntityDetail("entries", [MODULE])!.relationships.find((r) => r.name === "lines");
    expect(without?.edgeFields?.map((f) => f.name)).toEqual(["quantity"]);
    const withModule = svc
      .getEntityDetail("entries", [MODULE, COST_MODULE])!
      .relationships.find((r) => r.name === "lines");
    expect(withModule?.edgeFields?.map((f) => f.name)).toEqual(["quantity", "unitCost"]);
  });

  it("the pre-rendered map text never names a restricted field", () => {
    const svc = catalog();
    const map = svc.getMapFor([MODULE, COST_MODULE]);
    expect(map).toContain("- name (");
    expect(map).not.toContain("rate");
  });
});

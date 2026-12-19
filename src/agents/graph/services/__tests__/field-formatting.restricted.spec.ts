import { describe, expect, it } from "vitest";
import { BlockNoteService } from "../../../../core/blocknote/services/blocknote.service";
import { CatalogEntity } from "../../interfaces/graph.catalog.interface";
import { ToolFieldFormatterService } from "../field-formatting";

const COST_MODULE = "cost-module";

const entity: CatalogEntity = {
  type: "entries",
  moduleId: "m1",
  description: "d",
  nodeName: "entry",
  labelName: "Entry",
  relationships: [],
  personal: false,
  generatedFields: [],
  fields: [
    { name: "name", type: "string", description: "d", filterable: true, sortable: true },
    {
      name: "rate",
      type: "number",
      description: "d",
      filterable: true,
      sortable: true,
      kind: { type: "money", minorUnits: 2 },
      restrictedTo: COST_MODULE,
    },
  ],
};

const record = { name: "Entry one", rate: 4500 };

function service(): ToolFieldFormatterService {
  return new ToolFieldFormatterService(new BlockNoteService());
}

describe("ToolFieldFormatterService restricted fields", () => {
  it("build skips a restricted field not in userModuleIds", () => {
    const result = service().build({ entity, record, stage: "detail", userModuleIds: ["m1"] });
    expect(result.fields).toEqual({ name: "Entry one" });
  });

  it("build keeps it when userModuleIds contains the module", () => {
    const result = service().build({ entity, record, stage: "detail", userModuleIds: ["m1", COST_MODULE] });
    expect(result.fields).toEqual({ name: "Entry one", rate: 4500, rate_formatted: "45.00" });
  });
});

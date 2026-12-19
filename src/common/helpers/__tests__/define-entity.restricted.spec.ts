import { describe, expect, it } from "vitest";
import { defineEntity } from "../define-entity";
import { restrictedFieldsOf } from "../restricted-fields";

describe("defineEntity — restrictedTo", () => {
  const descriptor = defineEntity<{ name: string; secret: string; cost: number }>()({
    type: "widgets",
    endpoint: "widgets",
    nodeName: "widget",
    labelName: "Widget",
    fields: {
      name: { type: "string", required: true },
      secret: { type: "string", restrictedTo: "m-1" },
      cost: { type: "number", restrictedTo: "m-2" },
    },
    relationships: {},
  });

  it("leaves restricted string fields out of stringFields", () => {
    expect(descriptor.stringFields).toEqual(["name"]);
  });

  it("lists restricted fields with their module ids", () => {
    expect(restrictedFieldsOf(descriptor)).toEqual({ fields: { secret: "m-1", cost: "m-2" }, edgeFields: {} });
  });
});

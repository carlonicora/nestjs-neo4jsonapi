import { describe, expect, it, vi } from "vitest";
import type { JsonApiDTOData } from "../../../core/neo4j/abstracts/abstract.service";
import type { FieldAccessResolver } from "../../interfaces/field-access.interface";
import { stripRestrictedWrites } from "../strip-restricted-writes";

const meta = (labelName: string, nodeName: string) => ({
  type: `${nodeName}s`,
  endpoint: `${nodeName}s`,
  nodeName,
  labelName,
});

const descriptor: any = {
  model: meta("Job", "job"),
  fieldNames: ["name", "cost"],
  fields: { name: { type: "string" }, cost: { type: "number", restrictedTo: "m-1" } },
  fieldDefaults: {},
  relationships: {
    workers: {
      model: meta("Worker", "worker"),
      direction: "out",
      relationship: "STAFFED_BY",
      cardinality: "many",
      dtoKey: "staff",
      fields: [
        { name: "rate", type: "number", restrictedTo: "m-1" },
        { name: "qty", type: "number" },
      ],
    },
    lead: {
      model: meta("Worker", "worker"),
      direction: "out",
      relationship: "LED_BY",
      cardinality: "one",
      fields: [
        { name: "rate", type: "number", restrictedTo: "m-1" },
        { name: "qty", type: "number" },
      ],
    },
  },
};

const dto = (): JsonApiDTOData => ({
  id: "j-1",
  type: "jobs",
  attributes: { name: "Install", cost: 1200 },
  relationships: {
    staff: {
      data: [
        { id: "w-1", type: "workers", meta: { rate: 50, qty: 1 } },
        { id: "w-2", type: "workers" },
      ],
    },
    lead: { data: { id: "w-3", type: "workers", meta: { rate: 70, qty: 2 } }, meta: { rate: 70 } },
  },
});

const resolver = (allowed: boolean): FieldAccessResolver => ({ allows: vi.fn(async () => allowed) });

describe("stripRestrictedWrites", () => {
  it("strips restricted attributes and edge meta keys when update is denied", async () => {
    const deny = resolver(false);
    const input = dto();
    const result = await stripRestrictedWrites({ descriptor, data: input, resolver: deny });

    expect(result.attributes).toEqual({ name: "Install" });
    const staff = result.relationships!.staff.data as any[];
    expect(staff[0].meta).toEqual({ qty: 1 });
    expect(staff[1]).toEqual({ id: "w-2", type: "workers" });
    const lead = result.relationships!.lead;
    expect((lead.data as any).meta).toEqual({ qty: 2 });
    expect(lead.meta).toEqual({});
    expect(deny.allows).toHaveBeenCalledTimes(1);
    expect(deny.allows).toHaveBeenCalledWith({ moduleId: "m-1", action: "update" });
    // input untouched
    expect(input.attributes!.cost).toBe(1200);
  });

  it("strips items wrapped under the relationship key", async () => {
    const result = await stripRestrictedWrites({
      descriptor,
      data: {
        id: "j-1",
        type: "jobs",
        relationships: { workers: { data: [{ id: "w-1", type: "workers", meta: { rate: 5, qty: 1 } }] } },
      },
      resolver: resolver(false),
    });
    expect((result.relationships!.workers.data as any[])[0].meta).toEqual({ qty: 1 });
  });

  it("keeps them when update is allowed", async () => {
    const input = dto();
    const result = await stripRestrictedWrites({ descriptor, data: input, resolver: resolver(true) });
    expect(result).toEqual(dto());
  });

  it("returns data unchanged without asking the resolver when nothing is restricted", async () => {
    const input = dto();
    const ask = resolver(false);
    const unrestricted = { ...descriptor, fields: { name: { type: "string" } }, relationships: {} } as any;
    const result = await stripRestrictedWrites({ descriptor: unrestricted, data: input, resolver: ask });
    expect(result).toBe(input);
    expect(ask.allows).not.toHaveBeenCalled();
  });
});

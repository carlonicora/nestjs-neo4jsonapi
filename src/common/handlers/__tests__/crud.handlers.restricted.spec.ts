import { describe, expect, it, vi } from "vitest";
import { stripRestrictedWrites } from "../../helpers/strip-restricted-writes";
import { createCrudHandlers } from "../crud.handlers";

const descriptor: any = {
  fieldNames: ["name", "cost"],
  fields: { name: { type: "string" }, cost: { type: "number", restrictedTo: "m-1" } },
  fieldDefaults: {},
  relationships: {},
};

const createService = () => {
  const resolver = { allows: vi.fn(async () => false) };
  return {
    restrictWrites: vi.fn((data: any) => stripRestrictedWrites({ descriptor, data, resolver })),
    createFromDTO: vi.fn().mockResolvedValue({ data: {} }),
    putFromDTO: vi.fn().mockResolvedValue({ data: {} }),
    patchFromDTO: vi.fn().mockResolvedValue({ data: {} }),
  };
};

const body = () => ({ data: { id: "j-1", type: "jobs", attributes: { name: "Install", cost: 1200 } } });

describe("createCrudHandlers — restricted fields", () => {
  it("create, update and patch pass the stripped DTO to the service", async () => {
    const service = createService();
    const handlers = createCrudHandlers(() => service as any);
    const reply = { send: vi.fn() };

    await handlers.create(reply as any, body());
    await handlers.update(reply as any, body());
    await handlers.patch(reply as any, body());

    for (const mock of [service.createFromDTO, service.putFromDTO, service.patchFromDTO]) {
      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock.mock.calls[0][0].data.attributes).toEqual({ name: "Install" });
    }
    expect(service.restrictWrites).toHaveBeenCalledTimes(3);
  });
});

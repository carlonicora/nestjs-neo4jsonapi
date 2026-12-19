import { describe, expect, it, vi } from "vitest";
import { AbstractService } from "../abstract.service";

const meta = (labelName: string, nodeName: string) => ({
  type: `${nodeName}s`,
  endpoint: `${nodeName}s`,
  nodeName,
  labelName,
});

const descriptor: any = {
  model: meta("Job", "job"),
  isCompanyScoped: true,
  fieldNames: ["name", "notes", "cost"],
  fields: { name: { type: "string" }, notes: { type: "string" }, cost: { type: "number", restrictedTo: "m-1" } },
  fieldDefaults: {},
  computed: {},
  virtualFields: {},
  relationships: {
    workers: {
      model: meta("Worker", "worker"),
      direction: "out",
      relationship: "STAFFED_BY",
      cardinality: "many",
      fields: [
        { name: "rate", type: "number", restrictedTo: "m-1", default: 0 },
        { name: "qty", type: "number", default: 1 },
      ],
    },
    lead: {
      model: meta("Worker", "worker"),
      direction: "out",
      relationship: "LED_BY",
      cardinality: "one",
      fields: [
        { name: "leadRate", type: "number", restrictedTo: "m-1", default: 0 },
        { name: "leadQty", type: "number", default: 1 },
      ],
    },
  },
};

class TestService extends AbstractService<any, any> {
  protected readonly descriptor = descriptor;
}

const buildSut = () => {
  const repository = { put: vi.fn(), addToRelationship: vi.fn(), findById: vi.fn(async () => ({ id: "j-1" })) };
  const jsonApiService = { buildSingle: vi.fn(() => ({ data: {} })) };
  const clsService = { get: vi.fn() };
  const service = new TestService(jsonApiService as any, repository as any, clsService as any, descriptor.model);
  return { service, repository };
};

describe("AbstractService — restricted fields on writes", () => {
  it("put leaves an absent restricted field out of params", async () => {
    const { service } = buildSut();
    const params = (service as any).mapDTOToParams({ id: "j-1", type: "jobs", attributes: { name: "Install" } }, "put");
    expect(params).not.toHaveProperty("cost");
    expect(params.notes).toBeNull();
    expect(params.name).toBe("Install");

    const withCost = (service as any).mapDTOToParams(
      { id: "j-1", type: "jobs", attributes: { name: "Install", cost: null } },
      "put",
    );
    expect(withCost).toHaveProperty("cost", null);

    const created = (service as any).mapDTOToParams({ id: "j-1", type: "jobs", attributes: { name: "Install" } });
    expect(created).toHaveProperty("cost", null);
  });

  it("put leaves an absent restricted edge key out of to-many EdgeProps", () => {
    const { service } = buildSut();
    const params = (service as any).mapDTOToParams(
      {
        id: "j-1",
        type: "jobs",
        attributes: {},
        relationships: {
          workers: {
            data: [
              { id: "w-1", type: "workers", meta: { qty: 3 } },
              { id: "w-2", type: "workers", meta: { rate: 40, qty: 2 } },
              { id: "w-3", type: "workers" },
            ],
          },
          lead: { data: { id: "w-9", type: "workers", meta: {} } },
        },
      },
      "put",
    );
    expect(params.workersEdgeProps).toEqual({
      "w-1": { qty: 3 },
      "w-2": { rate: 40, qty: 2 },
      "w-3": { qty: 1 },
    });
    expect(params).not.toHaveProperty("leadRate");
    expect(params.leadQty).toBe(1);
  });

  it("addToRelationshipFromDTO leaves an absent restricted edge key out", async () => {
    const { service, repository } = buildSut();
    await service.addToRelationshipFromDTO({
      id: "j-1",
      relationship: "workers",
      data: [
        { id: "w-1", type: "workers", meta: { qty: 3 } },
        { id: "w-2", type: "workers", meta: { rate: null } },
      ],
    });
    expect(repository.addToRelationship).toHaveBeenCalledWith({
      id: "j-1",
      relationship: "workers",
      items: [
        { id: "w-1", edgeProps: { qty: 3 } },
        { id: "w-2", edgeProps: { rate: null, qty: 1 } },
      ],
    });
  });

  it("restrictWrites strips with the descriptor and the JsonApiService resolver", async () => {
    const repository = { put: vi.fn() };
    const resolver = { allows: vi.fn(async () => false) };
    const jsonApiService = { fieldAccessResolver: resolver };
    const service = new TestService(
      jsonApiService as any,
      repository as any,
      { get: vi.fn() } as any,
      descriptor.model,
    );
    const result = await service.restrictWrites({ id: "j-1", type: "jobs", attributes: { name: "A", cost: 9 } });
    expect(result.attributes).toEqual({ name: "A" });
  });
});

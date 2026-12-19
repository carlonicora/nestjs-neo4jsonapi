import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelRegistry } from "../../../../common/registries/registry";
import type { FieldAccessResolver } from "../../../../common/interfaces/field-access.interface";
import { DescriptorBasedSerialiser } from "../../serialisers/descriptor.based.serialiser";
import { JsonApiService } from "../jsonapi.service";

/**
 * A field or edge field marked `restrictedTo` is sent only when the resolver allows Read on
 * its module. Serialisers are the real descriptor-based ones, so the test covers the
 * descriptor → serialiser → service path.
 */
const MODULE = "m-1";
const configService = { get: vi.fn().mockReturnValue({ url: "https://api.example.com" }) } as any;

const lineMeta = { type: "lines", endpoint: "lines", nodeName: "line", labelName: "Line" };
const jobMeta = { type: "jobs", endpoint: "jobs", nodeName: "job", labelName: "Job" };

const edgeFields = [
  { name: "rate", type: "number", restrictedTo: MODULE },
  { name: "qty", type: "number" },
];

const lineDescriptor = {
  model: lineMeta,
  fields: { name: { type: "string" }, cost: { type: "number", restrictedTo: MODULE } },
  computed: {},
  virtualFields: {},
  relationships: {},
} as any;

const jobDescriptor = {
  model: jobMeta,
  fields: { name: { type: "string" }, cost: { type: "number", restrictedTo: MODULE } },
  computed: {},
  virtualFields: {},
  relationships: {
    line: { model: lineMeta, direction: "out", relationship: "HAS_LINE", cardinality: "one", fields: edgeFields },
    lines: { model: lineMeta, direction: "out", relationship: "HAS_LINES", cardinality: "many", fields: edgeFields },
  },
} as any;

const instances = new Map<any, DescriptorBasedSerialiser>();
const serialiserFactory = { create: vi.fn((model: any) => instances.get(model.serialiser)) } as any;

class LineSerialiser extends DescriptorBasedSerialiser {
  constructor() {
    super(serialiserFactory, {} as any, configService);
    this.setDescriptor(lineDescriptor);
  }
}
class JobSerialiser extends DescriptorBasedSerialiser {
  constructor() {
    super(serialiserFactory, {} as any, configService);
    this.setDescriptor(jobDescriptor);
  }
}
instances.set(LineSerialiser, new LineSerialiser());
instances.set(JobSerialiser, new JobSerialiser());

const lineModel = { ...lineMeta, serialiser: LineSerialiser } as any;
const jobModel = { ...jobMeta, serialiser: JobSerialiser } as any;

const job = (id = "j1") => ({
  id,
  name: "Job",
  cost: 1200,
  line: { id: `${id}-l1`, name: "Line one", cost: 500 },
  rate: 10,
  qty: 2,
  lines: [{ id: `${id}-l2`, name: "Line two", cost: 70 }],
  linesEdgeProps: { [`${id}-l2`]: { rate: 3, qty: 4 } },
});

const resolver = (allowed: boolean): FieldAccessResolver & { allows: ReturnType<typeof vi.fn> } => ({
  allows: vi.fn().mockResolvedValue(allowed),
});

const service = (fieldAccess?: FieldAccessResolver) =>
  new JsonApiService(serialiserFactory, { get: vi.fn() } as any, configService, fieldAccess);

describe("JsonApiService restricted fields", () => {
  beforeEach(() => {
    vi.spyOn(modelRegistry, "getByType").mockImplementation((type: string) =>
      type === "lines" ? lineModel : undefined,
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it("omits a restricted attribute when the resolver denies read", async () => {
    const result = await service(resolver(false)).buildSingle(jobModel, job());

    expect(result.data.attributes).toHaveProperty("name", "Job");
    expect(result.data.attributes).not.toHaveProperty("cost");
  });

  it("keeps a restricted attribute when the resolver allows read", async () => {
    const result = await service(resolver(true)).buildSingle(jobModel, job());

    expect(result.data.attributes.cost).toBe(1200);
    expect(result.data.relationships.line.meta).toEqual({ rate: 10, qty: 2 });
  });

  it("omits restricted edge meta on to-one and to-many relationships", async () => {
    const result = await service(resolver(false)).buildSingle(jobModel, job());

    expect(result.data.relationships.line.meta).toEqual({ qty: 2 });
    expect(result.data.relationships.lines.data[0].meta).toEqual({ qty: 4 });
  });

  it("filters included resources with the related descriptor's restrictions", async () => {
    const result = await service(resolver(false)).buildSingle(jobModel, job());

    const included = result.included.filter((resource: any) => resource.type === "lines");
    expect(included).toHaveLength(2);
    for (const resource of included) {
      expect(resource.attributes).toHaveProperty("name");
      expect(resource.attributes).not.toHaveProperty("cost");
    }
  });

  it("restricts nothing when no resolver is registered", async () => {
    const result = await service().buildSingle(jobModel, job());

    expect(result.data.attributes.cost).toBe(1200);
    expect(result.data.relationships.lines.data[0].meta).toEqual({ rate: 3, qty: 4 });
  });

  it("asks the resolver once per module per serialisation", async () => {
    const fieldAccess = resolver(false);

    const result = await service(fieldAccess).buildList(jobModel, [job("a"), job("b"), job("c")]);

    expect(result.data).toHaveLength(3);
    expect(fieldAccess.allows).toHaveBeenCalledTimes(1);
    expect(fieldAccess.allows).toHaveBeenCalledWith({ moduleId: MODULE, action: "read" });
  });
});

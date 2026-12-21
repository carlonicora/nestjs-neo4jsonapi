import { afterEach, describe, expect, it, vi } from "vitest";
import { assertFieldAccessConfigured } from "../../../../common/helpers/assert-field-access-configured";
import type { FieldAccessResolver } from "../../../../common/interfaces/field-access.interface";
import { entityDescriptorRegistry } from "../../../../common/registries/entity-descriptor.registry";
import { JsonApiService } from "../jsonapi.service";

/**
 * Field-level restriction fails closed: an app whose descriptors declare `restrictedTo` and that
 * registers no FIELD_ACCESS_RESOLVER refuses to start, instead of sending and writing those
 * fields for every user. An app with no restricted field starts without a resolver, and
 * `fieldAccessResolver` is always a resolver after boot.
 */
const plain = { model: { type: "notes" }, fields: { title: { type: "string" } }, relationships: {} } as any;
const restrictedField = {
  model: { type: "jobs" },
  fields: { name: { type: "string" }, cost: { type: "number", restrictedTo: "m-cost" } },
  relationships: {},
} as any;
const restrictedEdge = {
  model: { type: "orders" },
  fields: {},
  relationships: {
    lines: {
      fields: [
        { name: "qty", type: "number" },
        { name: "rate", type: "number", restrictedTo: "m-rate" },
      ],
    },
  },
} as any;
const restrictedProjection = {
  model: { type: "job-reports" },
  isProjection: true,
  fields: { margin: { type: "number", kind: { type: "money" }, restrictedTo: "m-cost" } },
  relationships: {},
} as any;

const resolver: FieldAccessResolver = { allows: vi.fn(async () => false) };
const configService = { get: vi.fn().mockReturnValue({ url: "https://api.example.com" }) } as any;
const service = (fieldAccess?: FieldAccessResolver) =>
  new JsonApiService({} as any, { get: vi.fn() } as any, configService, fieldAccess);

describe("assertFieldAccessConfigured", () => {
  it("passes when no descriptor declares a restricted field, resolver or not", () => {
    expect(() => assertFieldAccessConfigured({ descriptors: [plain], resolver: undefined })).not.toThrow();
    expect(() => assertFieldAccessConfigured({ descriptors: [], resolver: undefined })).not.toThrow();
  });

  it("passes when a resolver is registered", () => {
    expect(() =>
      assertFieldAccessConfigured({ descriptors: [restrictedField, restrictedEdge], resolver }),
    ).not.toThrow();
  });

  it("refuses restricted fields, edge fields and projection fields without a resolver, naming each", () => {
    expect(() =>
      assertFieldAccessConfigured({
        descriptors: [plain, restrictedField, restrictedEdge, restrictedProjection],
        resolver: undefined,
      }),
    ).toThrow(
      "Field access is not configured: jobs.cost (restrictedTo m-cost), orders.lines.rate (restrictedTo m-rate), " +
        "job-reports.margin (restrictedTo m-cost) are restricted, but no FIELD_ACCESS_RESOLVER is registered, so every " +
        "user would read and write them. Register one (bootstrap() imports RbacPermissionModule, which provides " +
        "ModuleFieldAccessResolver) or remove restrictedTo.",
    );
  });
});

describe("JsonApiService field access at boot", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses to start when a registered descriptor is restricted and no resolver is registered", () => {
    vi.spyOn(entityDescriptorRegistry, "all").mockReturnValue([plain, restrictedField]);
    expect(() => service().onApplicationBootstrap()).toThrow(/jobs\.cost \(restrictedTo m-cost\)/);
  });

  it("starts with a resolver", () => {
    vi.spyOn(entityDescriptorRegistry, "all").mockReturnValue([plain, restrictedField]);
    expect(() => service(resolver).onApplicationBootstrap()).not.toThrow();
  });

  it("starts without a resolver when nothing is restricted", () => {
    vi.spyOn(entityDescriptorRegistry, "all").mockReturnValue([plain]);
    expect(() => service().onApplicationBootstrap()).not.toThrow();
  });

  it("always exposes a resolver: the registered one, else one that restricts nothing", async () => {
    expect(service(resolver).fieldAccessResolver).toBe(resolver);
    const fallback: FieldAccessResolver = service().fieldAccessResolver;
    await expect(fallback.allows({ moduleId: "m-any", action: "update" })).resolves.toBe(true);
  });
});

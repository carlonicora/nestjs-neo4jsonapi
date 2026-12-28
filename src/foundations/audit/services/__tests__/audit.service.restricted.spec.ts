import { vi, describe, it, expect, beforeEach, afterEach, MockedObject, Mocked } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { JsonApiPaginator } from "../../../../core/jsonapi/serialisers/jsonapi.paginator";
import { AuditService } from "../audit.service";
import { AuditRepository } from "../../repositories/audit.repository";
import { JsonApiService } from "../../../../core/jsonapi/services/jsonapi.service";
import { EntityDescriptor } from "../../../../common/interfaces/entity.schema.interface";
import { FieldAccessResolver, UNRESTRICTED_FIELD_ACCESS } from "../../../../common/interfaces/field-access.interface";
import { entityDescriptorRegistry } from "../../../../common/registries/entity-descriptor.registry";
import { AppLoggingService } from "../../../../core/logging/services/logging.service";

describe("AuditService — restricted fields", () => {
  const MODULE_ID = "module-restricted";
  const LABEL = "RestrictedAuditThing";
  const TEST_IDS = {
    userId: "550e8400-e29b-41d4-a716-446655440000",
    companyId: "660e8400-e29b-41d4-a716-446655440001",
    entityId: "770e8400-e29b-41d4-a716-446655440002",
  };

  const descriptor = {
    model: { type: "restricted-audit-things", labelName: LABEL },
    fieldNames: ["name", "cost"],
    fields: {
      name: { type: "string" },
      cost: { type: "number", restrictedTo: MODULE_ID },
    },
    relationships: {
      owner: {
        model: { type: "users", labelName: "User" },
        direction: "in",
        relationship: "OWNS",
        cardinality: "one",
        fields: [{ name: "costSnapshot", type: "number", restrictedTo: MODULE_ID }],
      },
    },
  } as unknown as EntityDescriptor<any, any>;

  // A projection of the same label that declares another restricted field: the union counts.
  const projection = {
    model: { type: "restricted-audit-thing-projections", labelName: LABEL },
    fieldNames: ["margin"],
    fields: { margin: { type: "number", restrictedTo: MODULE_ID } },
    relationships: {},
  } as unknown as EntityDescriptor<any, any>;

  let service: AuditService;
  let auditRepository: MockedObject<AuditRepository>;
  let jsonApiService: { buildList: ReturnType<typeof vi.fn>; fieldAccessResolver: FieldAccessResolver };
  let resolver: Mocked<FieldAccessResolver>;
  let clsValues: Record<string, unknown>;

  beforeEach(async () => {
    clsValues = { userId: TEST_IDS.userId, companyId: TEST_IDS.companyId, ipAddress: "127.0.0.1", roles: [] };
    resolver = { allows: vi.fn<FieldAccessResolver["allows"]>().mockResolvedValue(false) };
    jsonApiService = { buildList: vi.fn().mockReturnValue({ data: [] }), fieldAccessResolver: resolver };

    vi.spyOn(entityDescriptorRegistry, "getByLabel").mockImplementation((label: string) =>
      label === LABEL ? [descriptor, projection] : [],
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditService,
        {
          provide: AuditRepository,
          useValue: {
            createEntry: vi.fn(),
            findByEntity: vi.fn(),
            findByUser: vi.fn(),
            isRecordReadable: vi.fn().mockResolvedValue(true),
          },
        },
        { provide: JsonApiService, useValue: jsonApiService },
        { provide: ClsService, useValue: { get: vi.fn((key: string) => clsValues[key] as any) } },
        { provide: AppLoggingService, useValue: { error: vi.fn() } },
      ],
    }).compile();

    service = module.get(AuditService);
    auditRepository = module.get(AuditRepository) as MockedObject<AuditRepository>;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const historyRows = () => [
    { id: "a1", action: "update", entity_type: LABEL, field_name: "name", old_value: "A", new_value: "B" },
    { id: "a2", action: "update", entity_type: LABEL, field_name: "cost", old_value: "100", new_value: "200" },
    { id: "a3", action: "update", entity_type: LABEL, field_name: "margin", old_value: "1", new_value: "2" },
    { id: "a4", action: "update", entity_type: "Other", field_name: "cost", old_value: "5", new_value: "6" },
    {
      id: "a5",
      action: "delete",
      entity_type: LABEL,
      field_name: null,
      old_value: JSON.stringify({ name: "B", cost: 200, margin: 2 }),
      new_value: null,
    },
  ];

  it("logUpdate writes no row for a restricted field", async () => {
    await service.logUpdate({
      entityType: LABEL,
      entityId: TEST_IDS.entityId,
      before: { name: "A", cost: 100, owner: { id: "u1" } },
      after: { name: "B", cost: 200, owner: { id: "u2" } },
      descriptor,
    });

    const fields = auditRepository.createEntry.mock.calls.map(([params]) => params.fieldName);
    expect(fields).toEqual(["name", "owner"]);
  });

  it("logDelete's snapshot omits restricted fields", async () => {
    await service.logDelete({
      entityType: LABEL,
      entityId: TEST_IDS.entityId,
      snapshot: { name: "A", cost: 100 },
      descriptor,
    });

    const [params] = auditRepository.createEntry.mock.calls[0];
    expect(JSON.parse(params.oldValue as string)).toEqual({ name: "A" });
  });

  it("findByEntity drops a restricted field's rows for a user without read", async () => {
    auditRepository.findByEntity.mockResolvedValue(historyRows() as any);

    await service.findByEntity({ entityType: LABEL, entityId: TEST_IDS.entityId, query: {} });

    expect(resolver.allows).toHaveBeenCalledWith({ moduleId: MODULE_ID, action: "read" });
    const rows = jsonApiService.buildList.mock.calls[0][1] as any[];
    expect(rows.map((row) => row.id)).toEqual(["a1", "a4", "a5"]);
  });

  it("findByEntity strips restricted keys from a delete snapshot for a user without read", async () => {
    auditRepository.findByEntity.mockResolvedValue(historyRows() as any);

    await service.findByEntity({ entityType: LABEL, entityId: TEST_IDS.entityId, query: {} });

    const rows = jsonApiService.buildList.mock.calls[0][1] as any[];
    const deleted = rows.find((row) => row.id === "a5");
    expect(JSON.parse(deleted.old_value)).toEqual({ name: "B" });
  });

  it("findByUser applies the same filter", async () => {
    auditRepository.findByUser.mockResolvedValue(historyRows() as any);

    await service.findByUser({ userId: TEST_IDS.userId, query: {} });

    const rows = jsonApiService.buildList.mock.calls[0][1] as any[];
    expect(rows.map((row) => row.id)).toEqual(["a1", "a4", "a5"]);
    expect(JSON.parse(rows[2].old_value)).toEqual({ name: "B" });
  });

  it("hideRestrictedValues keeps a comment and drops a restricted field's row for a user without read", async () => {
    const comment = { id: "c1", kind: "comment", content: "Called the customer" };
    const cost = { id: "a2", action: "update", entity_type: LABEL, field_name: "cost", old_value: "1", new_value: "2" };

    const visible = await service.hideRestrictedValues([comment, cost] as any);

    expect(visible).toEqual([comment]);
  });

  it("a user with read sees them", async () => {
    resolver.allows.mockResolvedValue(true);
    auditRepository.findByEntity.mockResolvedValue(historyRows() as any);

    await service.findByEntity({ entityType: LABEL, entityId: TEST_IDS.entityId, query: {} });

    const rows = jsonApiService.buildList.mock.calls[0][1] as any[];
    expect(rows.map((row) => row.id)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
    expect(JSON.parse(rows[4].old_value)).toEqual({ name: "B", cost: 200, margin: 2 });
  });

  it("with the unrestricted fallback (no resolver registered) nothing is filtered", async () => {
    jsonApiService.fieldAccessResolver = UNRESTRICTED_FIELD_ACCESS;
    auditRepository.findByEntity.mockResolvedValue(historyRows() as any);

    await service.findByEntity({ entityType: LABEL, entityId: TEST_IDS.entityId, query: {} });

    const rows = jsonApiService.buildList.mock.calls[0][1] as any[];
    expect(rows).toHaveLength(5);
  });

  describe.each(["findByEntity", "findByUser"] as const)(
    "%s pages on what was read, not on what is shown",
    (method) => {
      const costRow = (id: string) => ({ id, action: "update", entity_type: LABEL, field_name: "cost" });
      const nameRow = (id: string) => ({ id, action: "update", entity_type: LABEL, field_name: "name" });

      const read = async (rows: unknown[], query: Record<string, string> = { "page[size]": "2" }) => {
        auditRepository[method].mockResolvedValue(rows as any);
        if (method === "findByEntity")
          await service.findByEntity({ entityType: LABEL, entityId: TEST_IDS.entityId, query });
        else await service.findByUser({ userId: TEST_IDS.userId, query });

        const [, shown, paginator] = jsonApiService.buildList.mock.calls[0] as [unknown, any[], JsonApiPaginator];
        return { ids: shown.map((row) => row.id), links: paginator.generateLinks(shown, "https://api.test/history") };
      };

      it("keeps next when an entry of a full page is hidden, and does not show the extra row", async () => {
        const { ids, links } = await read([nameRow("a1"), costRow("a2"), nameRow("a3")]);

        expect(ids).toEqual(["a1"]);
        expect(links.next).toContain("page[offset]=2");
      });

      it("keeps next when every entry of a full page is hidden", async () => {
        const { ids, links } = await read([costRow("a1"), costRow("a2"), nameRow("a3")]);

        expect(ids).toEqual([]);
        expect(links.next).toContain("page[offset]=2");
      });

      it("gives the last page no next", async () => {
        const { ids, links } = await read([nameRow("a1"), costRow("a2")]);

        expect(ids).toEqual(["a1"]);
        expect(links.next).toBeUndefined();
      });

      it("reads and shows every entry with fetchAll", async () => {
        const { ids, links } = await read([nameRow("a1"), nameRow("a2"), nameRow("a3")], {
          "page[size]": "2",
          fetchAll: "true",
        });

        expect(ids).toEqual(["a1", "a2", "a3"]);
        expect(links.next).toBeUndefined();
        expect(auditRepository[method]).toHaveBeenCalledWith(
          expect.objectContaining({ fetchAll: true, cursor: undefined }),
        );
      });
    },
  );
});

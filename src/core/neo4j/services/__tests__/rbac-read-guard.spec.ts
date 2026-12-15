import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { AppLoggingService } from "../../../logging/services/logging.service";
import { EntityFactory } from "../../factories/entity.factory";
import { Neo4jService } from "../neo4j.service";
import { assertRbacMarked } from "../rbac-read-guard";

/**
 * The dev/test read guard (spec §5.8, D-6): a read whose top-level MATCH binds a variable of a
 * label the user reads through a path must carry that label's marker or an exempt marker.
 */
const registry = vi.hoisted(() => ({
  hasAnyPath: vi.fn(() => true),
  pathLabels: vi.fn(() => ["Exam", "Note"]),
  // Exam: a read path; Note: read for everybody (true)
  rule: vi.fn((params: { label: string }) => (params.label === "Exam" ? ["student"] : true)),
}));

vi.mock("../../../../foundations/rbac/access/rbac-access.registry", () => ({ RbacAccessRegistry: registry }));

const driverSession = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("neo4j-driver", async () => {
  const actual = await vi.importActual<typeof import("neo4j-driver")>("neo4j-driver");
  return {
    ...actual,
    driver: () => ({
      session: () => driverSession.current,
      close: async () => undefined,
    }),
  };
});

const labels = new Set(["Exam"]);
const check = (query: string, ...env: [string | undefined] | []) =>
  assertRbacMarked({ query, labelsWithReadPath: labels, nodeEnv: env.length ? env[0] : "test" });

describe("assertRbacMarked", () => {
  it("throws on an unmarked MATCH of a label with a read path, naming it", () => {
    expect(() => check("MATCH (exam:Exam {id: $id}) RETURN exam")).toThrow("rbac: unmarked read of Exam");
  });

  for (const marker of [
    "/*rbac:Exam*/",
    "/*rbac:Exam system*/",
    "/*rbac:Exam anonymous*/",
    "/*rbac:Exam existence*/",
    "/*rbac:exempt reason*/",
  ]) {
    it(`passes with ${marker}`, () => {
      expect(() => check(`MATCH (exam:Exam {id: $id}) WHERE true ${marker} RETURN exam`)).not.toThrow();
    });
  }

  it("is not satisfied by the marker of a label that only starts the same", () => {
    expect(() => check("MATCH (exam:Exam) WHERE true /*rbac:ExamResult*/ RETURN exam")).toThrow(
      "rbac: unmarked read of Exam",
    );
  });

  it("ignores currentUser and company patterns", () => {
    const guarded = new Set(["User", "Company"]);
    expect(() =>
      assertRbacMarked({
        query: "MATCH (company:Company {id: $companyId}) MATCH (currentUser:User {id: $currentUserId}) RETURN 1",
        labelsWithReadPath: guarded,
        nodeEnv: "test",
      }),
    ).not.toThrow();
  });

  it("ignores OPTIONAL MATCH", () => {
    expect(() => check("MATCH (n:Note) OPTIONAL MATCH (n)-[:FOR]->(x:Exam) RETURN n, x")).not.toThrow();
  });

  it("ignores patterns inside EXISTS { … }, nested braces included", () => {
    expect(() =>
      check("MATCH (n:Note) WHERE EXISTS { MATCH (x:Exam {id: $id}) WHERE EXISTS { MATCH (x)--(:Y) } } RETURN n"),
    ).not.toThrow();
  });

  it("still sees a MATCH after an EXISTS block", () => {
    expect(() => check("MATCH (n:Note) WHERE EXISTS { MATCH (x:Exam) } MATCH (e:Exam) RETURN n, e")).toThrow(
      "rbac: unmarked read of Exam",
    );
  });

  it("ignores patterns after the linked-records marker", () => {
    expect(() =>
      check("MATCH (n:Note) WITH n /*rbac:linked*/ MATCH (n)-[:FOR]->(exam_x:Exam) RETURN n, exam_x"),
    ).not.toThrow();
  });

  it("ignores labels with no read path", () => {
    expect(() => check("MATCH (n:Note) RETURN n")).not.toThrow();
  });

  it("never throws in production", () => {
    expect(() => check("MATCH (exam:Exam) RETURN exam", "production")).not.toThrow();
    expect(() => check("MATCH (exam:Exam) RETURN exam", undefined)).not.toThrow();
  });
});

describe("Neo4jService read guard", () => {
  let store: Record<string, unknown>;
  let txRun: ReturnType<typeof vi.fn>;

  const makeService = async () => {
    txRun = vi.fn().mockResolvedValue({ records: [] });
    driverSession.current = {
      executeRead: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ run: txRun })),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const cls: Mocked<Pick<ClsService, "isActive" | "get" | "has">> = {
      isActive: vi.fn(() => true),
      get: vi.fn((key: any) => store[key]) as any,
      has: vi.fn((key: any) => store[key] !== undefined) as any,
    };
    const logger: Mocked<Pick<AppLoggingService, "log" | "error">> = { log: vi.fn(), error: vi.fn() };
    const module = await Test.createTestingModule({
      providers: [
        Neo4jService,
        { provide: EntityFactory, useValue: {} },
        { provide: ClsService, useValue: cls },
        { provide: AppLoggingService, useValue: logger },
        {
          provide: ConfigService,
          useValue: new ConfigService({
            neo4j: { uri: "bolt://localhost:7687", username: "neo4j", password: "password", database: "neo4j" },
          }),
        },
      ],
    }).compile();
    return module.get(Neo4jService);
  };

  const unmarked = "MATCH (exam:Exam {id: $id}) RETURN exam";

  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    store = { userId: "u1", rbacRoles: ["student-role"] };
    registry.hasAnyPath.mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("throws before running an unmarked read when CLS has a user and loaded roles", async () => {
    const service = await makeService();
    await expect(service.read(unmarked, { id: "e1" })).rejects.toThrow("rbac: unmarked read of Exam");
    expect(txRun).not.toHaveBeenCalled();
    expect(registry.rule).toHaveBeenCalledWith({ label: "Exam", action: "read", roleIds: ["student-role"] });
  });

  it("runs the read when CLS has no user", async () => {
    store = { rbacRoles: ["student-role"] };
    const service = await makeService();
    await expect(service.read(unmarked, { id: "e1" })).resolves.toBeDefined();
    expect(txRun).toHaveBeenCalledTimes(1);
  });

  it("runs the read when the roles are not loaded", async () => {
    store = { userId: "u1" };
    const service = await makeService();
    await expect(service.read(unmarked, { id: "e1" })).resolves.toBeDefined();
  });

  it("runs the read in an automated job", async () => {
    store.isAutomatedJob = true;
    const service = await makeService();
    await expect(service.read(unmarked, { id: "e1" })).resolves.toBeDefined();
  });

  it("runs the read as system", async () => {
    store.rbacSystem = true;
    const service = await makeService();
    await expect(service.read(unmarked, { id: "e1" })).resolves.toBeDefined();
  });

  it("runs the read in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const service = await makeService();
    await expect(service.read(unmarked, { id: "e1" })).resolves.toBeDefined();
  });

  it("guards readOne, which goes through read()", async () => {
    const service = await makeService();
    await expect(service.readOne({ query: unmarked, queryParams: {} })).rejects.toThrow("rbac: unmarked read of Exam");
  });

  it("validateRelatedNodes carries the exempt marker and passes the guard", async () => {
    const service = await makeService();
    txRun.mockResolvedValue({ records: [{ get: () => 1 }] });

    await service.validateRelatedNodes({ nodes: [{ id: "e1", label: "Exam", rule: { kind: "exists" } }] });

    const query = txRun.mock.calls[0][0] as string;
    expect(query).toContain("/*rbac:exempt related-node validation*/");
  });

  it("validateExistingNodes carries the exempt marker and passes the guard", async () => {
    const service = await makeService();
    txRun.mockResolvedValue({ records: [{ get: () => 1 }] });

    await expect(service.validateExistingNodes({ nodes: [{ id: "e1", label: "Exam" }] })).resolves.toBeUndefined();

    const query = txRun.mock.calls[0][0] as string;
    expect(query).toContain("/*rbac:exempt existing-node validation*/");
  });
});

import { describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import neo4j, { Record as Neo4jRecord } from "neo4j-driver";
import { AppLoggingService } from "../../../logging/services/logging.service";
import { EntityFactory } from "../../factories/entity.factory";
import { Neo4jService } from "../neo4j.service";

/**
 * readVectorIndexDimensions: one SHOW VECTOR INDEXES read filtered to the given names, each
 * row's driver Integer size returned as a number. Harness as neo4j.service.read-scalars.spec.ts.
 */
const driverSession = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("neo4j-driver", async () => {
  const actual = await vi.importActual<typeof import("neo4j-driver")>("neo4j-driver");
  return {
    ...actual,
    driver: () => ({ session: () => driverSession.current, close: async () => undefined }),
  };
});

const makeService = async (records: Neo4jRecord[]) => {
  const run = vi.fn().mockResolvedValue({ records });
  const tx = { run };
  const session = {
    executeRead: vi.fn(async (work: (t: typeof tx) => Promise<unknown>) => work(tx)),
    close: vi.fn().mockResolvedValue(undefined),
  };
  driverSession.current = session;
  const logger: Mocked<Pick<AppLoggingService, "log" | "error">> = { log: vi.fn(), error: vi.fn() };

  const module = await Test.createTestingModule({
    providers: [
      Neo4jService,
      { provide: EntityFactory, useValue: {} },
      { provide: ClsService, useValue: {} },
      { provide: AppLoggingService, useValue: logger },
      {
        provide: ConfigService,
        useValue: new ConfigService({
          neo4j: { uri: "bolt://localhost:7687", username: "neo4j", password: "password", database: "neo4j" },
        }),
      },
    ],
  }).compile();

  return { service: module.get(Neo4jService), run, session };
};

const record = (values: Record<string, unknown>): Neo4jRecord =>
  new Neo4jRecord(Object.keys(values), Object.values(values));

describe("Neo4jService.readVectorIndexDimensions", () => {
  it("reads only the named vector indexes and returns their sizes as numbers", async () => {
    const { service, run } = await makeService([record({ name: "chunks", size: neo4j.int(1536) })]);

    const result = await service.readVectorIndexDimensions(["chunks"]);

    expect(result).toEqual([{ name: "chunks", size: 1536 }]);
    const [query, params] = run.mock.calls[0]!;
    expect(query).toContain("SHOW VECTOR INDEXES");
    expect(query).toContain("WHERE name IN $names");
    expect(query).toContain("options.indexConfig['vector.dimensions']");
    expect(params).toEqual({ names: ["chunks"] });
  });
});

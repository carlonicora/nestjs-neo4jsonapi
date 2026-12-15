import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mocked } from "vitest";
import { ConflictException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import neo4j, { Record as Neo4jRecord } from "neo4j-driver";
import { AppLoggingService } from "../../../logging/services/logging.service";
import { EntityFactory } from "../../factories/entity.factory";
import { Neo4jService, type Neo4jWriteTransaction } from "../neo4j.service";

/**
 * runInWriteTransaction (D1): one explicit write transaction around the caller's work.
 * Commits when the work resolves, rolls back when it throws, rethrows the original error
 * unwrapped, always closes the session. Rows come back converted like readScalars rows.
 */
const driverSession = vi.hoisted(() => ({ current: undefined as unknown, open: vi.fn() }));

vi.mock("neo4j-driver", async () => {
  const actual = await vi.importActual<typeof import("neo4j-driver")>("neo4j-driver");
  return {
    ...actual,
    driver: () => ({
      session: (config?: unknown) => {
        driverSession.open(config);
        return driverSession.current;
      },
      close: async () => undefined,
    }),
  };
});

const makeService = async (runResults: Array<{ records: Neo4jRecord[] } | Error>) => {
  const run = vi.fn();
  for (const result of runResults) {
    if (result instanceof Error) run.mockRejectedValueOnce(result);
    else run.mockResolvedValueOnce(result);
  }
  const tx = { run, commit: vi.fn().mockResolvedValue(undefined), rollback: vi.fn().mockResolvedValue(undefined) };
  const session = { beginTransaction: vi.fn(() => tx), close: vi.fn().mockResolvedValue(undefined) };
  driverSession.current = session;
  driverSession.open.mockClear();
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

  return { service: module.get(Neo4jService), tx, session };
};

const record = (values: Record<string, unknown>): Neo4jRecord =>
  new Neo4jRecord(Object.keys(values), Object.values(values));

describe("Neo4jService.runInWriteTransaction", () => {
  it("commits when the work resolves, returns its result and closes the session", async () => {
    const { service, tx, session } = await makeService([{ records: [] }]);

    const result = await service.runInWriteTransaction(async (t: Neo4jWriteTransaction) => {
      await t.run("MATCH (p:Proforma {id: $id}) SET p.lock = randomUUID()", { id: "p1" });
      return "done";
    });

    expect(result).toBe("done");
    expect(driverSession.open).toHaveBeenCalledWith({ database: "neo4j" });
    expect(session.beginTransaction).toHaveBeenCalledTimes(1);
    expect(tx.run).toHaveBeenCalledWith("MATCH (p:Proforma {id: $id}) SET p.lock = randomUUID()", { id: "p1" });
    expect(tx.commit).toHaveBeenCalledTimes(1);
    expect(tx.rollback).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it("passes {} when the caller gives no params", async () => {
    const { service, tx } = await makeService([{ records: [] }]);
    await service.runInWriteTransaction((t) => t.run("RETURN 1"));
    expect(tx.run).toHaveBeenCalledWith("RETURN 1", {});
  });

  it("returns rows converted like readScalars (Integer → number, Date → YYYY-MM-DD)", async () => {
    const { service } = await makeService([
      {
        records: [
          record({ status: "draft", lastSequence: neo4j.int(41), lastDate: new neo4j.types.Date(2026, 11, 18) }),
        ],
      },
    ]);

    const rows = await service.runInWriteTransaction((t) => t.run("RETURN 1"));

    expect(rows).toEqual([{ status: "draft", lastSequence: 41, lastDate: "2026-11-18" }]);
  });

  it("rolls back and rethrows the original error unwrapped when the work throws", async () => {
    const { service, tx, session } = await makeService([{ records: [] }]);
    const conflict = new ConflictException({ code: "PROFORMA_ALREADY_INVOICED" });

    const promise = service.runInWriteTransaction(async (t) => {
      await t.run("MATCH (p:Proforma {id: $id}) SET p.lock = randomUUID()", { id: "p1" });
      throw conflict;
    });

    await expect(promise).rejects.toBe(conflict);
    expect(tx.rollback).toHaveBeenCalledTimes(1);
    expect(tx.commit).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  describe("retry", () => {
    const transient = () =>
      Object.assign(new Error("Neo.TransientError.Transaction.DeadlockDetected"), { retryable: true });

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("with retry: true re-runs the work in a new session after a retryable driver error", async () => {
      const { service, tx, session } = await makeService([transient(), { records: [] }]);
      const work = vi.fn(async (t: Neo4jWriteTransaction) => {
        await t.run("MATCH (n:X) SET n.a = 1");
        return "done";
      });

      const assertion = expect(service.runInWriteTransaction(work, { retry: true })).resolves.toBe("done");
      await vi.runAllTimersAsync();
      await assertion;

      expect(work).toHaveBeenCalledTimes(2);
      expect(driverSession.open).toHaveBeenCalledTimes(2);
      expect(session.beginTransaction).toHaveBeenCalledTimes(2);
      expect(tx.rollback).toHaveBeenCalledTimes(1);
      expect(tx.commit).toHaveBeenCalledTimes(1);
      expect(session.close).toHaveBeenCalledTimes(2);
    });

    it("with retry: true does not re-run the work after an HttpException", async () => {
      const { service, tx } = await makeService([{ records: [] }]);
      const conflict = new ConflictException({ code: "FORBIDDEN_AFTER_CHECK" });
      const work = vi.fn(async () => {
        throw conflict;
      });

      await expect(service.runInWriteTransaction(work, { retry: true })).rejects.toBe(conflict);
      expect(work).toHaveBeenCalledTimes(1);
      expect(tx.rollback).toHaveBeenCalledTimes(1);
    });

    it("without the option does not re-run the work after a retryable driver error", async () => {
      const error = transient();
      const { service } = await makeService([error, { records: [] }]);
      const work = vi.fn((t: Neo4jWriteTransaction) => t.run("MATCH (n:X) SET n.a = 1"));

      await expect(service.runInWriteTransaction(work)).rejects.toBe(error);
      expect(work).toHaveBeenCalledTimes(1);
      expect(driverSession.open).toHaveBeenCalledTimes(1);
    });
  });

  it("rolls back when a statement fails, and rethrows the driver error unchanged", async () => {
    const driverError = new Error("ConstraintValidationFailed");
    const { service, tx, session } = await makeService([driverError]);

    await expect(service.runInWriteTransaction((t) => t.run("CREATE (n:X)"))).rejects.toBe(driverError);
    expect(tx.rollback).toHaveBeenCalledTimes(1);
    expect(tx.commit).not.toHaveBeenCalled();
    expect(session.close).toHaveBeenCalledTimes(1);
  });
});

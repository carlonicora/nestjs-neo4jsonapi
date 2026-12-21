import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("fs", () => ({
  existsSync: vi.fn(),
  readdirSync: vi.fn(),
  readFileSync: vi.fn(() => Buffer.from("file")),
}));

import * as fs from "fs";
import { MigratorService } from "../migrator.service";

/**
 * A `{ kind: "schema" }` step (CREATE / DROP of an index or constraint) runs alone in its own
 * transaction, before the migration's data steps, because Neo4j refuses a data write after a
 * schema change in one transaction. The `Migration` record is written last, with the data
 * steps, so a failed step leaves the migration unrecorded and it runs again at next boot.
 */
type Batch = { query: string; params?: any }[];

const buildSut = (migration: any[], failOn?: string) => {
  const transactions: Batch[] = [];
  const events: string[] = [];
  const neo4j = {
    writeOne: vi.fn(async () => undefined),
    read: vi.fn(async () => ({ records: [] })),
    executeInTransaction: vi.fn(async (batch: Batch) => {
      if (failOn && batch.some((entry) => entry.query.includes(failOn)))
        throw new Error(`Transaction failed: ${failOn}`);
      transactions.push(batch);
      events.push(`tx:${batch.map((entry) => entry.query.trim().split(/\s+/).slice(0, 2).join(" ")).join("|")}`);
      return [];
    }),
  };
  const s3 = {
    uploadBufferWithKey: vi.fn(async ({ key }: { key: string }) => {
      events.push(`s3:${key}`);
    }),
  };
  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const service = new MigratorService(neo4j as any, s3 as any, logger as any);
  vi.spyOn(service as any, "loadMigrationModule").mockResolvedValue({ migration });
  vi.mocked(fs.existsSync).mockReturnValue(true);
  vi.mocked(fs.readdirSync).mockReturnValue(["20261221_002.ts"] as any);
  return { service, neo4j, transactions, events };
};

const isRecord = (entry: { query: string }) => entry.query.includes("CREATE (m:Migration");

describe("MigratorService — schema steps", () => {
  beforeEach(() => vi.clearAllMocks());

  it("runs each schema step alone in its own transaction, before the data steps, and records last", async () => {
    const { service, transactions } = buildSut([
      { kind: "cypher", query: "MATCH (n:Thing) SET n.flag = true" },
      { kind: "schema", query: "DROP INDEX thing_search_index IF EXISTS" },
      { kind: "schema", query: "CREATE INDEX thing_name IF NOT EXISTS FOR (n:Thing) ON (n.name)" },
      { kind: "cypher", query: "MATCH (n:Thing) SET n.other = 1", queryParams: { a: 1 } },
    ]);

    await service.onModuleInit();

    expect(transactions).toHaveLength(3);
    expect(transactions[0]).toEqual([{ query: "DROP INDEX thing_search_index IF EXISTS" }]);
    expect(transactions[1]).toEqual([{ query: "CREATE INDEX thing_name IF NOT EXISTS FOR (n:Thing) ON (n.name)" }]);
    const data = transactions[2];
    expect(data.map((entry) => entry.query)).toEqual([
      "MATCH (n:Thing) SET n.flag = true",
      "MATCH (n:Thing) SET n.other = 1",
      expect.stringContaining("CREATE (m:Migration"),
    ]);
    expect(data[1].params).toEqual({ a: 1 });
    expect(data[2].params).toEqual({ version: "20261221_002", versionDate: 20261221, versionIncrement: 2 });
  });

  it("runs the schema steps before the S3 uploads", async () => {
    const { service, events } = buildSut([
      { kind: "s3-upload", localPath: "/tmp/a.pdf", s3Key: "docs/a.pdf", contentType: "application/pdf" },
      { kind: "schema", query: "DROP INDEX thing_search_index IF EXISTS" },
    ]);

    await service.onModuleInit();

    expect(events).toEqual(["tx:DROP INDEX", "s3:docs/a.pdf", "tx:CREATE (m:Migration"]);
  });

  it("leaves the migration unrecorded and runs no data step when a schema step fails", async () => {
    const { service, transactions, neo4j } = buildSut(
      [
        { kind: "schema", query: "DROP INDEX first_index IF EXISTS" },
        { kind: "schema", query: "DROP INDEX broken_index IF EXISTS" },
        { kind: "cypher", query: "MATCH (n:Thing) SET n.flag = true" },
      ],
      "broken_index",
    );

    await expect(service.onModuleInit()).rejects.toThrow("broken_index");

    expect(transactions).toEqual([[{ query: "DROP INDEX first_index IF EXISTS" }]]);
    expect(neo4j.executeInTransaction.mock.calls.flat(2).some(isRecord)).toBe(false);
  });

  it("runs a migration without schema steps in one transaction, exactly as before", async () => {
    const { service, transactions } = buildSut([
      { query: "MATCH (n:Thing) SET n.flag = true", queryParams: { x: 1 } },
      { query: "MATCH (n:Thing) SET n.other = 1" },
    ]);

    await service.onModuleInit();

    expect(transactions).toHaveLength(1);
    expect(transactions[0].map((entry) => entry.query)).toEqual([
      "MATCH (n:Thing) SET n.flag = true",
      "MATCH (n:Thing) SET n.other = 1",
      expect.stringContaining("CREATE (m:Migration"),
    ]);
    expect(transactions[0][0].params).toEqual({ x: 1 });
  });

  it("accepts legacy entries mixed with typed steps", async () => {
    const { service, transactions } = buildSut([
      { query: "MATCH (n:Thing) SET n.flag = true" },
      { kind: "schema", query: "DROP INDEX thing_search_index IF EXISTS" },
    ]);

    await service.onModuleInit();

    expect(transactions[0]).toEqual([{ query: "DROP INDEX thing_search_index IF EXISTS" }]);
    expect(transactions[1].map((entry) => entry.query)).toEqual([
      "MATCH (n:Thing) SET n.flag = true",
      expect.stringContaining("CREATE (m:Migration"),
    ]);
  });
});

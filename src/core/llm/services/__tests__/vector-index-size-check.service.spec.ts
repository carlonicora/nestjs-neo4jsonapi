import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, type Mocked, type MockInstance, vi } from "vitest";
import { BaseConfigInterface } from "../../../../config/interfaces";
import { ConfigService } from "@nestjs/config";
import { Neo4jService } from "../../../neo4j/services/neo4j.service";
import { AiConnectionResolverService } from "../ai-connection-resolver.service";
import { VectorIndexSizeCheckService } from "../vector-index-size-check.service";

/**
 * The size check compares each library vector index it was told about with
 * every size an embedder connection can produce (spec § "EmbedderService",
 * "Size check, warn only"). The Neo4j double answers from a fixed map of
 * index sizes.
 */

function makeHarness(params: { indexes: Record<string, number>; sizes: number[]; mock?: boolean }) {
  let sizes = params.sizes;
  const listeners: Array<() => void> = [];
  const resolver: Mocked<Pick<AiConnectionResolverService, "embedderSizes" | "onSnapshotChanged">> = {
    embedderSizes: vi.fn(() => sizes),
    onSnapshotChanged: vi.fn((listener: () => void) => {
      listeners.push(listener);
    }),
  };
  const neo4j: Mocked<Pick<Neo4jService, "readVectorIndexDimensions">> = {
    readVectorIndexDimensions: vi.fn(async (names: string[]) =>
      Object.entries(params.indexes)
        .filter(([name]) => names.includes(name))
        .map(([name, size]) => ({ name, size })),
    ),
  };
  const aiConfig = { mock: params.mock ?? false };
  const config = { get: vi.fn((key: string) => (key === "ai" ? aiConfig : undefined)) };
  const service = new VectorIndexSizeCheckService(
    neo4j as unknown as Neo4jService,
    resolver as unknown as AiConnectionResolverService,
    config as unknown as ConfigService<BaseConfigInterface>,
  );
  return {
    service,
    neo4j,
    resolver,
    setSizes: (next: number[]) => (sizes = next),
    snapshotChanged: async () => {
      for (const listener of listeners) listener();
      // The listener starts an async check; let it settle.
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

describe("VectorIndexSizeCheckService", () => {
  let error: MockInstance<(...args: unknown[]) => void>;
  let warn: MockInstance<(...args: unknown[]) => void>;

  beforeEach(() => {
    error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined) as unknown as MockInstance<
      (...args: unknown[]) => void
    >;
    warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined) as unknown as MockInstance<
      (...args: unknown[]) => void
    >;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("logs nothing when the index size matches every embedder size", async () => {
    const { service } = makeHarness({ indexes: { chunks: 1536 }, sizes: [1536] });

    await service.register("chunks");

    expect(error).not.toHaveBeenCalled();
  });

  it("logs one error naming the index and both sizes on a mismatch", async () => {
    const { service } = makeHarness({ indexes: { chunks: 1536 }, sizes: [3072] });

    await service.register("chunks");

    expect(error).toHaveBeenCalledTimes(1);
    const message = String(error.mock.calls[0][0]);
    expect(message).toContain('"chunks"');
    expect(message).toContain("1536");
    expect(message).toContain("3072");
    expect(message).toContain("re-embedded");
  });

  it("logs the same mismatch once, and a new size once more, across snapshot changes", async () => {
    const harness = makeHarness({ indexes: { chunks: 1536 }, sizes: [3072] });
    await harness.service.register("chunks");
    expect(error).toHaveBeenCalledTimes(1);

    await harness.snapshotChanged();
    expect(error).toHaveBeenCalledTimes(1);

    harness.setSizes([3072, 1024]);
    await harness.snapshotChanged();
    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[1][0])).toContain("1024");
  });

  it("skips the query when a snapshot refresh changed neither the indexes nor the embedder sizes", async () => {
    const harness = makeHarness({ indexes: { chunks: 3072 }, sizes: [3072] });
    await harness.service.register("chunks");
    expect(harness.neo4j.readVectorIndexDimensions).toHaveBeenCalledTimes(1);

    await harness.snapshotChanged();
    expect(harness.neo4j.readVectorIndexDimensions).toHaveBeenCalledTimes(1);

    harness.setSizes([3072, 1024]);
    await harness.snapshotChanged();
    expect(harness.neo4j.readVectorIndexDimensions).toHaveBeenCalledTimes(2);
  });

  it("re-checks a recreated index under the same name and logs its new mismatch", async () => {
    const indexes: Record<string, number> = { chunks: 1536 };
    const harness = makeHarness({ indexes, sizes: [1536, 3072] });
    await harness.service.register("chunks");
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain("3072");

    indexes.chunks = 3072;
    await harness.service.register("chunks");

    expect(harness.neo4j.readVectorIndexDimensions).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[1][0])).toContain("has 3072 dimensions");
    expect(String(error.mock.calls[1][0])).toContain("produces 1536");
  });

  it("logs a mismatch with the same embedder size again after the index is recreated at another size", async () => {
    const indexes: Record<string, number> = { chunks: 1536 };
    const harness = makeHarness({ indexes, sizes: [3072] });
    await harness.service.register("chunks");
    expect(error).toHaveBeenCalledTimes(1);

    indexes.chunks = 1024;
    await harness.service.register("chunks");

    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[1][0])).toContain("has 1024 dimensions");
  });

  it("never queries an index that was not registered", async () => {
    const harness = makeHarness({ indexes: { chunks: 1536, app_index: 512 }, sizes: [3072] });

    await harness.snapshotChanged();
    expect(harness.neo4j.readVectorIndexDimensions).not.toHaveBeenCalled();

    await harness.service.register("chunks");
    for (const call of harness.neo4j.readVectorIndexDimensions.mock.calls) expect(call[0]).toEqual(["chunks"]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).not.toContain("app_index");
  });

  it("runs no query under MOCK_AI", async () => {
    const harness = makeHarness({ indexes: { chunks: 1536 }, sizes: [3072], mock: true });

    await harness.service.register("chunks");
    await harness.snapshotChanged();

    expect(harness.neo4j.readVectorIndexDimensions).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("logs a failed check as a warning and never throws", async () => {
    const harness = makeHarness({ indexes: { chunks: 1536 }, sizes: [3072] });
    harness.neo4j.readVectorIndexDimensions.mockRejectedValueOnce(new Error("neo4j down"));

    await expect(harness.service.register("chunks")).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("neo4j down");
    expect(error).not.toHaveBeenCalled();
  });
});

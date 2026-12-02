import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { BaseConfigInterface, ConfigAiInterface } from "../../../config/interfaces";
import { Neo4jService } from "../../neo4j/services/neo4j.service";
import { AiConnectionResolverService } from "./ai-connection-resolver.service";

/**
 * Warns when a library vector index cannot hold the vectors an embedder
 * connection produces.
 *
 * Each place that creates a library vector index registers it by name; the
 * check then compares that index's `vector.dimensions` with every size an
 * embedder link can produce (every company's chain, the global chain and the
 * `.env` block), because indexes are shared by all companies. It runs on
 * registration and again after every resolver snapshot refresh, so a
 * connection loaded later or edited at runtime is covered.
 *
 * Warn only: a mismatch is logged as an error once per process per index and
 * size, startup continues, and a failed check is a warning, never a throw.
 * Skipped under MOCK_AI. App-owned indexes are never registered, so never
 * checked.
 */
@Injectable()
export class VectorIndexSizeCheckService {
  private readonly logger = new Logger(VectorIndexSizeCheckService.name);

  /** Index names registered by the library code that created them. */
  private readonly names = new Set<string>();

  /** `${indexName}:${indexSize}:${embedderSize}` mismatches already logged. */
  private readonly logged = new Set<string>();

  /** The registered names and embedder sizes of the last completed check. */
  private lastCheckedKey: string | undefined;

  constructor(
    private readonly neo4j: Neo4jService,
    private readonly resolver: AiConnectionResolverService,
    private readonly config: ConfigService<BaseConfigInterface>,
  ) {
    this.resolver.onSnapshotChanged(() => void this.check());
  }

  /** Adds a library vector index to the check and checks it now. Never throws. */
  async register(indexName: string): Promise<void> {
    this.names.add(indexName);
    // A registration means the index was just created or recreated (its size may be
    // new under the same name), so it always queries.
    this.lastCheckedKey = undefined;
    await this.check();
  }

  private async check(): Promise<void> {
    try {
      if (this.config.get<ConfigAiInterface>("ai")?.mock) return;
      if (this.names.size === 0) return;

      // The resolver notifies after every refresh; only a new index or a new set of
      // embedder sizes can produce a new mismatch, so anything else skips the query.
      const embedderSizes = this.resolver.embedderSizes();
      const key = `${[...this.names].sort().join(",")}|${[...embedderSizes].sort((a, b) => a - b).join(",")}`;
      if (key === this.lastCheckedKey) return;

      const indexes = await this.neo4j.readVectorIndexDimensions([...this.names]);
      this.lastCheckedKey = key;
      for (const index of indexes) {
        if (!Number.isFinite(index.size) || index.size <= 0) continue;
        for (const other of embedderSizes) {
          if (other === index.size) continue;
          const key = `${index.name}:${index.size}:${other}`;
          if (this.logged.has(key)) continue;
          this.logged.add(key);
          this.logger.error(
            `Vector index "${index.name}" has ${index.size} dimensions but an embedder connection produces ${other}: stored vectors must be re-embedded.`,
          );
        }
      }
    } catch (error) {
      this.logger.warn(`Vector index size check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

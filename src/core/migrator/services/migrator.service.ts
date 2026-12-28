import { Injectable, OnModuleInit, Optional } from "@nestjs/common";
import * as fs from "fs";
import { createRequire } from "module";
import * as path from "path";
import { storageRef } from "../../../common/helpers/storage-log";
import { AppLoggingService } from "../../logging/services/logging.service";
import { Neo4jService } from "../../neo4j/services/neo4j.service";
import { RedisLockService } from "../../redis/services/redis.lock.service";
import { S3Service } from "../../../foundations/s3/services/s3.service";
import { MigrationInterface, MigrationModule, MigrationStep } from "../interfaces/migration.interface";

type Migration = {
  name: string;
  path: string;
};

/**
 * Migrator Service
 *
 * Manages Neo4j database migrations
 *
 * Features:
 * - Automatic migration discovery
 * - Transaction-based migration execution: every `cypher` step of a migration and its
 *   `Migration` record commit in one transaction
 * - Schema steps (`{ kind: "schema", query }`): an index or constraint CREATE / DROP runs alone
 *   in its own transaction, before the S3 uploads and the data steps, because Neo4j refuses a
 *   data write after a schema change in one transaction. The `Migration` record is written last,
 *   so a failed step leaves the migration unrecorded and it runs again at next boot: a schema
 *   step that already ran then runs again, so write it with `IF EXISTS` / `IF NOT EXISTS`
 * - Migration versioning with date and increment
 * - Development and production support
 * - Unique constraint enforcement
 *
 * @example
 * Migration file: neo4j.migrations/20231201_01.ts
 * ```typescript
 * export const migration: MigrationInterface[] = [
 *   {
 *     query: 'CREATE CONSTRAINT user_email IF NOT EXISTS FOR (u:User) REQUIRE u.email IS UNIQUE',
 *     queryParams: {},
 *   },
 * ];
 * ```
 *
 * A migration that changes the schema and the data:
 * ```typescript
 * export const migration: MigrationStep[] = [
 *   { kind: "schema", query: "DROP INDEX `widget_search_index` IF EXISTS" },
 *   { kind: "cypher", query: "MATCH (w:Widget) SET w.archived = false" },
 * ];
 * ```
 */
@Injectable()
export class MigratorService implements OnModuleInit {
  constructor(
    protected readonly neo4jService: Neo4jService,
    protected readonly s3Service: S3Service,
    private readonly logger: AppLoggingService,
    @Optional() private readonly redisLock?: RedisLockService,
  ) {}

  /**
   * With a lock service, one process at a time migrates: the others wait for the
   * lock, then find nothing left to run. A failed migration still throws.
   */
  async onModuleInit() {
    if (!this.redisLock) {
      await this.migrate();
      return;
    }
    await this.redisLock.withLockWaiting(this.redisLock.scopedKey("startup:migrations"), 1800, () => this.migrate());
  }

  private async migrate(): Promise<void> {
    await this.createMigrationConstraints();
    await this.runMigrations();
  }

  private async createMigrationConstraints() {
    try {
      await this.neo4jService.writeOne({
        query: `CREATE CONSTRAINT migration_version IF NOT EXISTS FOR (migration:Migration) REQUIRE migration.version IS UNIQUE`,
      });

      await this.neo4jService.writeOne({
        query: `CREATE CONSTRAINT migration_date_increment IF NOT EXISTS FOR (migration:Migration) REQUIRE (migration.versionDate, migration.versionIncrement) IS UNIQUE`,
      });
    } catch (error: any) {
      this.logger.error("Failed to create migration constraints:", error);
    }
  }

  private async runMigrations() {
    try {
      const lastAppliedMigration = await this.getLastAppliedMigration();
      const availableMigrations = await this.discoverMigrations();
      const migrationsToRun = this.filterMigrationsToRun(availableMigrations, lastAppliedMigration);

      if (migrationsToRun.length === 0) {
        this.logger.log("No migrations to run");
        return;
      }

      await this.executeMigrations(migrationsToRun);
      this.logger.log(`Successfully applied ${migrationsToRun.length} migrations`);
    } catch (error: any) {
      this.logger.error("Migration failed:", error);
      throw error;
    }
  }

  private async getLastAppliedMigration(): Promise<string | null> {
    try {
      const result = await this.neo4jService.read(
        "MATCH (m:Migration) RETURN m ORDER BY m.versionDate DESC, m.versionIncrement DESC LIMIT 1",
        {},
      );

      return result.records.length > 0 ? result.records[0].get("m").properties.version : null;
    } catch (error: any) {
      this.logger.error("Failed to get last applied migration:", error);
      return null;
    }
  }

  private async discoverMigrations(): Promise<Migration[]> {
    // Try dist folder first (production), then src folder (development)
    const distDir = path.join(process.cwd(), "dist", "neo4j.migrations");
    const srcDir = path.join(process.cwd(), "src", "neo4j.migrations");

    let migrationsDir = distDir;
    if (!fs.existsSync(distDir)) {
      migrationsDir = srcDir;
    }

    if (!fs.existsSync(migrationsDir)) {
      this.logger.warn("Migrations directory not found in both dist and src folders");
      return [];
    }

    const files = fs.readdirSync(migrationsDir);
    const migrationFiles = files
      .filter((file) => (file.endsWith(".ts") || file.endsWith(".js")) && !file.endsWith(".d.ts"))
      .map((file) => ({ name: file.replace(/\.(ts|js)$/, ""), path: path.join(migrationsDir, file) }))
      .sort();

    return migrationFiles;
  }

  private filterMigrationsToRun(availableMigrations: Migration[], lastAppliedMigration: string | null): Migration[] {
    if (!lastAppliedMigration) {
      return availableMigrations;
    }

    return availableMigrations.filter((migration) => this.compareVersions(migration.name, lastAppliedMigration) > 0);
  }

  private compareVersions(versionA: string, versionB: string): number {
    const [dateA, incrementA] = versionA.split("_");
    const [dateB, incrementB] = versionB.split("_");

    // First compare dates
    if (dateA !== dateB) {
      return dateA.localeCompare(dateB);
    }

    // If dates are equal, compare increments numerically
    const numA = parseInt(incrementA, 10);
    const numB = parseInt(incrementB, 10);
    return numA - numB;
  }

  /**
   * Loads a migration file. Under module: NodeNext the compiled dist keeps a
   * NATIVE `import()`, which cannot load .ts migrations that use tsconfig
   * path aliases (e.g. `src/...`) — those only resolve through the host app's
   * CommonJS require chain (ts-node + tsconfig-paths in dev). Prefer require;
   * fall back to native import() for genuine ESM migration files.
   */
  private async loadMigrationModule(migrationPath: string): Promise<MigrationModule> {
    try {
      const cjsRequire = createRequire(__filename);
      return cjsRequire(migrationPath) as MigrationModule;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ERR_REQUIRE_ESM") {
        return (await import(migrationPath)) as MigrationModule;
      }
      throw error;
    }
  }

  private async executeMigrations(migrations: Migration[]) {
    for (const migration of migrations) {
      const migrationModule = await this.loadMigrationModule(migration.path);
      const steps = this._normaliseSteps(migrationModule["migration"]);

      // Schema steps first, each alone in its own transaction: Neo4j refuses a data write after a
      // schema change in one transaction. A failure throws before the Migration record is
      // written, so the migration runs again at next boot (schema steps must be idempotent).
      for (const step of steps) {
        if (step.kind !== "schema") continue;
        await this.neo4jService.executeInTransaction([{ query: step.query }]);
        this.logger.log(`Applied schema step of ${migration.name}: ${step.query.trim().split("\n")[0]}`);
      }

      const cypherBatch: { query: string; params?: any }[] = [];

      for (const step of steps) {
        if (step.kind === "schema") continue;
        if (step.kind === "s3-upload") {
          const buffer = fs.readFileSync(step.localPath);
          await this.s3Service.uploadBufferWithKey({
            buffer,
            key: step.s3Key,
            contentType: step.contentType,
          });
          this.logger.log(`Uploaded ${step.localPath} to storage (${storageRef(step.s3Key)})`);
        } else {
          cypherBatch.push({ query: step.query, params: step.queryParams });
        }
      }

      cypherBatch.push({
        query: `
          CREATE (m:Migration {
            version: $version,
            versionDate: $versionDate,
            versionIncrement: $versionIncrement,
            appliedAt: datetime()
          })
        `,
        params: {
          version: migration.name,
          versionDate: parseInt(migration.name.split("_")[0], 10),
          versionIncrement: parseInt(migration.name.split("_")[1], 10),
        },
      });

      await this.neo4jService.executeInTransaction(cypherBatch);
      this.logger.log(`Applied migration: ${migration.name}`);
    }
  }

  /**
   * Normalise a migration's exported `migration` array to MigrationStep[].
   * A legacy `MigrationInterface` entry (no `kind`) becomes `{ kind: "cypher" }`; the two shapes
   * may be mixed in one array.
   */
  private _normaliseSteps(raw: Array<MigrationInterface | MigrationStep>): MigrationStep[] {
    if (!raw || raw.length === 0) return [];

    return raw.map((entry) =>
      "kind" in (entry as object)
        ? (entry as MigrationStep)
        : {
            kind: "cypher" as const,
            query: (entry as MigrationInterface).query,
            queryParams: (entry as MigrationInterface).queryParams,
          },
    );
  }
}

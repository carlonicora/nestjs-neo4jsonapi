export interface MigrationInterface {
  query: string;
  queryParams?: Record<string, any>;
}

/**
 * A single migration step, run in this order whatever their order in the array:
 * - `schema`: one schema command (CREATE / DROP INDEX or CONSTRAINT), alone in its own
 *   transaction, before everything else. Neo4j refuses a data write after a schema change in
 *   one transaction, so a schema command never shares the migration transaction. The migration
 *   is recorded only after every step succeeds; when a later step fails it runs again at next
 *   boot, schema steps included, so a schema step MUST be idempotent (`IF EXISTS` /
 *   `IF NOT EXISTS`). Takes no parameters: schema commands cannot be parameterised.
 * - `s3-upload`: streams a local file to S3 before the migration transaction commits.
 * - `cypher`: runs a query in the migration transaction, which also writes the `Migration`
 *   record.
 * Apps that only run Cypher can keep exporting `MigrationInterface[]`; legacy entries and typed
 * steps may be mixed.
 */
export type MigrationStep =
  | { kind: "schema"; query: string }
  | { kind: "cypher"; query: string; queryParams?: Record<string, any> }
  | { kind: "s3-upload"; localPath: string; s3Key: string; contentType: string };

export type MigrationModule = { migration: Array<MigrationInterface | MigrationStep> };

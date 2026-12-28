import { BadRequestException, Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  auth,
  driver,
  Driver,
  isDate,
  isDateTime,
  isDuration,
  isInt,
  isLocalDateTime,
  isLocalTime,
  isTime,
  Session,
} from "neo4j-driver";
import { ClsService } from "nestjs-cls";
import { DataModelInterface } from "../../../common/interfaces/datamodel.interface";
import { RelatedNodeRule, relatedNodeRuleForLabel } from "../../../common/registries/entity-tenancy.registry";
import { baseConfig } from "../../../config/base.config";
import {
  RBAC_ROLES_CLS_KEY,
  RBAC_SYSTEM_CLS_KEY,
  rbacExempt,
} from "../../../foundations/rbac/access/rbac-access.constants";
import { RbacAccessRegistry } from "../../../foundations/rbac/access/rbac-access.registry";
import { JsonApiCursorInterface } from "../../jsonapi/interfaces/jsonapi.cursor.interface";
import { AppLoggingService } from "../../logging/services/logging.service";
import { EntityFactory } from "../factories/entity.factory";
import { loggableQueryParams } from "../helpers/loggable-query-params";
import { assertRbacMarked } from "./rbac-read-guard";

const CYPHER_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Two concurrent `CREATE ... IF NOT EXISTS` of the same index or constraint (two repositories
 * sharing a descriptor, or the API and the worker booting on an empty database) both see it
 * missing; the one that commits second fails with this code. Run again, the statement sees the
 * committed rule and does nothing. A statement without IF NOT EXISTS fails again and is thrown.
 */
const SCHEMA_CREATE_RACE = "Neo.ClientError.Schema.EquivalentSchemaRuleAlreadyExists";

/**
 * True when another attempt can succeed. Reads the driver's own `retryable` flag, which
 * Neo4jError sets from the error code (Neo.TransientError.*, ServiceUnavailable,
 * SessionExpired, expired authorization), plus the schema-creation race above.
 */
const isRetryableNeo4jError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  ((error as { retryable?: unknown }).retryable === true || (error as { code?: unknown }).code === SCHEMA_CREATE_RACE);

/** Labels and relationship types are interpolated into Cypher: accept plain identifiers only. */
const assertCypherIdentifier = (value: string): void => {
  if (!CYPHER_IDENTIFIER.test(value)) throw new BadRequestException("Invalid related node label");
};

/**
 * The WHERE predicate a related node bound to `alias` must satisfy for `$companyId`, or "" for
 * existence only. See RelatedNodeRule.
 */
const relatedNodePredicate = (alias: string, rule: RelatedNodeRule): string => {
  switch (rule.kind) {
    case "exists":
      return "";
    case "self":
      return `${alias}.id = $companyId`;
    case "company": {
      const own = `EXISTS { MATCH (${alias})-[:BELONGS_TO]->(:Company {id: $companyId}) }`;
      if (!rule.allowPlatform) return own;
      return `(NOT EXISTS { MATCH (${alias})-[:BELONGS_TO]->(:Company) } OR ${own})`;
    }
    case "via": {
      const { relationship, direction, label } = rule.hop;
      assertCypherIdentifier(relationship);
      assertCypherIdentifier(label);
      const edge = direction === "out" ? `-[:${relationship}]->` : `<-[:${relationship}]-`;
      // A hop that ends at the Company itself is matched by id (a Company has no BELONGS_TO),
      // mirroring AbstractRepository.buildDefaultMatch() for tenancy { via }.
      const own =
        label === "Company"
          ? `EXISTS { MATCH (${alias})${edge}(:Company {id: $companyId}) }`
          : `EXISTS { MATCH (${alias})${edge}(:${label})-[:BELONGS_TO]->(:Company {id: $companyId}) }`;
      if (!rule.allowPlatform) return own;
      return `(NOT EXISTS { MATCH (${alias})${edge}(:${label}) } OR ${own})`;
    }
  }
};

/**
 * One row of a scalar read (`Neo4jService.readScalars`): the record's columns as plain values.
 * Driver integers are numbers (an integer outside the safe range throws), a Date is `YYYY-MM-DD`,
 * a DateTime is UTC ISO text with millisecond precision, lists and maps converted the same way
 * (a collected list of maps is a list of rows; a CASE ... ELSE null entry stays null).
 */
export type Neo4jScalarRow = {
  [column: string]: string | number | boolean | null | string[] | number[] | Neo4jScalarRow | (Neo4jScalarRow | null)[];
};

/**
 * The handle `Neo4jService.runInWriteTransaction` gives its work: every `run` goes through
 * the one open write transaction. Rows come back as `Neo4jScalarRow`s, converted as
 * `readScalars` converts them. Typed entity reads still go through `readOne()` / `readMany()`.
 */
export interface Neo4jWriteTransaction {
  run(query: string, params?: Record<string, unknown>): Promise<Neo4jScalarRow[]>;
}

/**
 * One parameterised Cypher statement a caller hands to a write so it commits in the same
 * transaction (for example `AbstractRepository.delete`'s `companionStatements`).
 */
export type TransactionStatement = { query: string; params?: Record<string, unknown> };

/**
 * A driver value as a plain JS value, recursively: an Integer → number, a Date → `YYYY-MM-DD`,
 * a DateTime → ISO text in UTC with millisecond precision (the stored offset or zone, and anything
 * finer than a millisecond, are dropped), other temporal values → their ISO text. `column` is the
 * top-level column the value came from: an Integer outside the safe JavaScript range throws an
 * error naming it, never a silently changed number.
 */
const toScalar = (value: any, column: string): any => {
  if (value === null || value === undefined) return null;
  if (isInt(value)) {
    if (!value.inSafeRange()) {
      throw new Error(
        `readScalars: column "${column}" holds the integer ${value.toString()}, outside the safe JavaScript integer range`,
      );
    }
    return value.toNumber();
  }
  if (isDate(value)) return value.toString();
  if (isDateTime(value)) return value.toStandardDate().toISOString();
  if (isLocalDateTime(value) || isTime(value) || isLocalTime(value) || isDuration(value)) return value.toString();
  if (Array.isArray(value)) return value.map((inner) => toScalar(inner, column));
  if (typeof value === "object") {
    const out: Record<string, any> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = toScalar(inner, column);
    return out;
  }
  return value;
};

export type QueryType<T> = {
  query: string;
  queryParams?: any;
  cursor?: JsonApiCursorInterface;
  serialiser?: DataModelInterface<T>;
  fetchAll?: boolean;
};

@Injectable()
export class Neo4jService implements OnModuleInit, OnModuleDestroy {
  private driver: Driver;
  private _database?: string;
  private activeConnections: number = 0;
  private readonly maxRetries: number = 3;
  private readonly retryDelay: number = 1000; // 1 second
  private readonly neo4jConfig: {
    uri: string;
    username: string;
    password: string;
    database: string;
    computePaginationTotal?: boolean;
    bindRequestContext?: boolean;
  };
  // When false, readMany skips the extra COUNT query for {CURSOR} pagination. Apps that paginate
  // by cursor and never read meta.total set this to avoid expensive count-side projection traversals
  // (the count query has no LIMIT, so it would run every OPTIONAL MATCH across all rows). Default true.
  private readonly computePaginationTotal: boolean;
  // When false, initQuery binds neither `company` nor `currentUser`: the app's database holds no
  // :Company / :User nodes (e.g. a corpus service on its own database). queryParams.companyId and
  // currentUserId are still set. AbstractRepository reads this to stop carrying the unbound aliases
  // and to refuse company-scoped entities. Default true.
  readonly bindsRequestContext: boolean;

  constructor(
    private readonly entityFactory: EntityFactory,
    private readonly cls: ClsService,
    private readonly logger: AppLoggingService,
    configService: ConfigService<any>,
  ) {
    // Read the neo4j config from the injected (merged) app config so an app can
    // override the database/uri (e.g. a second service like corpus reading its own
    // database). Falls back to the package baseConfig (NEO4J_* env) when absent.
    this.neo4jConfig = configService.get("neo4j") ?? baseConfig.neo4j;
    if (!this.neo4jConfig?.uri) {
      throw new Error("Neo4j configuration is required. Ensure NEO4J_URI is set in environment.");
    }
    this.computePaginationTotal = this.neo4jConfig.computePaginationTotal !== false;
    this.bindsRequestContext = this.neo4jConfig.bindRequestContext !== false;

    this._database = this.neo4jConfig.database;
    this.driver = driver(this.neo4jConfig.uri, auth.basic(this.neo4jConfig.username, this.neo4jConfig.password), {
      maxConnectionPoolSize: 500,
      connectionAcquisitionTimeout: 20000,
      connectionTimeout: 20000,
      maxTransactionRetryTime: 15000,
      logging: {
        level: "info",
        logger: (level, message) => this.logger?.log(level, message),
      },
    });
  }

  initQuery<T>(params?: {
    cursor?: JsonApiCursorInterface;
    serialiser?: DataModelInterface<T>;
    fetchAll?: boolean;
  }): QueryType<any> {
    const queryParams: any = {};

    queryParams.companyId = this.cls.has("companyId") ? this.cls.get("companyId") : null;
    queryParams.currentUserId = this.cls.has("userId") ? this.cls.get("userId") : null;

    const query = `
        ${this.bindsRequestContext && queryParams.companyId ? `MATCH (company:Company {id: $companyId})` : ``}
        ${
          this.bindsRequestContext && queryParams.currentUserId
            ? queryParams.companyId
              ? `MATCH (currentUser:User {id: $currentUserId})-[:BELONGS_TO]->(company)`
              : `MATCH (currentUser:User {id: $currentUserId})`
            : ``
        }
    `;

    return {
      query: query,
      queryParams: queryParams,
      cursor: params?.cursor,
      serialiser: params?.serialiser,
      fetchAll: params?.fetchAll,
    };
  }

  getConfig(params: { indexName: string; nodeLabel: string; textNodeProperty: string }): any {
    return {
      url: this.neo4jConfig.uri,
      username: this.neo4jConfig.username,
      password: this.neo4jConfig.password,
      database: this.neo4jConfig.database,
      indexName: params.indexName,
      nodeLabel: params.nodeLabel,
      textNodeProperty: params.textNodeProperty,
      embeddingNodeProperty: "embedding",
      searchType: "vector",
      createdIndex: true,
    };
  }

  getDriver(): Driver {
    return this.driver;
  }

  async readOne<T>(params: QueryType<T>): Promise<T> {
    const result = await this.read(params.query, params.queryParams);
    if (result.records.length === 0) return null;

    const items = this.entityFactory.createGraphList({
      model: params.serialiser,
      records: result.records,
    });

    return items.length > 0 ? items[0] : null;
  }

  async readManyWithoutCount<T>(params: QueryType<T>): Promise<T[]> {
    params.query = params.query.replace(/^\s*$(?:\r\n?|\n)/gm, "");
    params.query = params.query.replace(/;\s*$/, "");

    if (params.query.includes("{CURSOR}")) {
      if (!params.fetchAll) {
        params.queryParams.cursor = params.cursor?.cursor;
        params.queryParams.take = params.cursor?.take ?? 26;

        if (params.cursor?.cursor)
          params.query = params.query.replace("{CURSOR}", `SKIP toInteger($cursor) LIMIT toInteger($take)`);
        else params.query = params.query.replace("{CURSOR}", `LIMIT toInteger($take)`);
      } else {
        params.query = params.query.replace("{CURSOR}", ``);
      }
    }

    try {
      const result = await this.read(params.query, params.queryParams);
      return this.entityFactory.createGraphList({
        model: params.serialiser,
        records: result.records,
      });
    } catch (error) {
      this.logger.error(params.query, undefined, undefined, { queryParams: loggableQueryParams(params.queryParams) });
      this.logger.error(error);
      throw error;
    }
  }

  async readMany<T>(params: QueryType<T>): Promise<T[]> {
    params.query = params.query.replace(/^\s*$(?:\r\n?|\n)/gm, "");
    params.query = params.query.replace(/;\s*$/, "");

    // Clear any previous query total (guard: no CLS context during startup/cron reads)
    if (this.cls.isActive()) this.cls.set("queryTotal", undefined);

    if (params.query.includes("{CURSOR}")) {
      if (!params.fetchAll) {
        params.queryParams.cursor = params.cursor?.cursor;
        params.queryParams.take = params.cursor?.take ?? 26;

        // Build count query if enabled and we have a serialiser with nodeName
        const countQuery =
          this.computePaginationTotal && params.serialiser?.nodeName
            ? this.buildCountQuery(params.query, params.serialiser.nodeName)
            : null;

        // Replace cursor placeholder for data query
        let dataQuery: string;
        if (params.cursor?.cursor)
          dataQuery = params.query.replace("{CURSOR}", `SKIP toInteger($cursor) LIMIT toInteger($take)`);
        else dataQuery = params.query.replace("{CURSOR}", `LIMIT toInteger($take)`);

        try {
          // Execute data query and count query in parallel
          if (countQuery) {
            const [dataResult, countResult] = await Promise.all([
              this.read(dataQuery, params.queryParams),
              this.read(countQuery, params.queryParams),
            ]);

            // Store total in CLS for JsonApiService to pick up
            if (countResult.records.length > 0) {
              const count = countResult.records[0].get("total");
              const total = count?.toNumber?.() ?? count ?? 0;
              if (this.cls.isActive()) this.cls.set("queryTotal", total);
            }

            return this.entityFactory.createGraphList({
              model: params.serialiser,
              records: dataResult.records,
            });
          } else {
            // Fallback: no count query, just run data query
            const result = await this.read(dataQuery, params.queryParams);
            return this.entityFactory.createGraphList({
              model: params.serialiser,
              records: result.records,
            });
          }
        } catch (error) {
          this.logger.error(dataQuery, undefined, undefined, { queryParams: loggableQueryParams(params.queryParams) });
          this.logger.error(error);
          throw error;
        }
      } else {
        params.query = params.query.replace("{CURSOR}", ``);
      }
    }

    try {
      const result = await this.read(params.query, params.queryParams);
      return this.entityFactory.createGraphList({
        model: params.serialiser,
        records: result.records,
      });
    } catch (error) {
      this.logger.error(params.query, undefined, undefined, { queryParams: loggableQueryParams(params.queryParams) });
      this.logger.error(error);
      throw error;
    }
  }

  /**
   * Reads rows of scalar columns (counts, sums, distinct values, dates) that have no entity to
   * serialise, and returns each one through `map`.
   *
   * Each record becomes a plain object (`record.toObject()`): driver `Integer` → `number` (an
   * integer outside the safe range throws an error naming its column), a `Date` → `YYYY-MM-DD`,
   * a `DateTime` → ISO text in UTC with millisecond precision (the stored offset or zone, and
   * anything finer, are dropped), other temporal values → their ISO text; nested lists and maps
   * are converted the same way.
   *
   * It applies NO company scope and does not call `initQuery()`: the query runs exactly as given.
   * A caller reading company-scoped labels seeds the query with `initQuery()` (which binds
   * `$companyId` and the `company` match that `buildDefaultMatch()` relies on), appends its Cypher
   * with `query.query +=` after `buildDefaultMatch()`, and passes `query.query` and
   * `query.queryParams` here. `buildDefaultMatch()` alone, without that seed, does not scope.
   * Rows that return graph nodes still go through `readOne()` / `readMany()` with a serialiser.
   */
  async readScalars<T>(params: {
    query: string;
    queryParams?: Record<string, unknown>;
    map: (row: Neo4jScalarRow) => T;
  }): Promise<T[]> {
    const result = await this.read(params.query, params.queryParams);
    return result.records.map((record: any) => {
      const row: Record<string, unknown> = {};
      for (const [column, value] of Object.entries(record.toObject() as Record<string, unknown>)) {
        row[column] = toScalar(value, column);
      }
      return params.map(row as Neo4jScalarRow);
    });
  }

  /**
   * The configured dimensions of each named vector index that exists. Schema metadata, not
   * entity data: no company scope applies. Index names missing from the database are absent
   * from the result.
   */
  async readVectorIndexDimensions(names: string[]): Promise<{ name: string; size: number }[]> {
    return this.readScalars({
      query: `
        SHOW VECTOR INDEXES YIELD name, options
        WHERE name IN $names
        RETURN name, options.indexConfig['vector.dimensions'] AS size
      `,
      queryParams: { names },
      map: (row) => ({ name: String(row.name), size: Number(row.size) }),
    });
  }

  /**
   * The write twin of `readScalars()`: runs the statement in a write session and returns each
   * row of scalar columns through `map`, converted exactly as `readScalars()` converts them.
   *
   * For a write whose caller needs only a scalar back (did a guarded write land, the id it
   * touched, a new counter value) and not a serialised entity: `writeOne()` needs a serialiser
   * and a full return statement, whose required matches can drop a row the write already
   * committed. Same scope rule as `readScalars()`: no company scope is added; seed with
   * `initQuery()` and append after `buildDefaultMatch()`.
   */
  async writeScalars<T>(params: {
    query: string;
    queryParams?: Record<string, unknown>;
    map: (row: Neo4jScalarRow) => T;
  }): Promise<T[]> {
    const result = await this.write(params.query, params.queryParams);
    return result.records.map((record: any) => {
      const row: Record<string, unknown> = {};
      for (const [column, value] of Object.entries(record.toObject() as Record<string, unknown>)) {
        row[column] = toScalar(value, column);
      }
      return params.map(row as Neo4jScalarRow);
    });
  }

  /**
   * Build a count query from a data query by:
   * 1. Taking everything before {CURSOR}
   * 2. Removing ORDER BY clause
   * 3. Adding RETURN count(DISTINCT nodeName) AS total
   */
  private buildCountQuery(query: string, nodeName: string): string {
    const cursorIndex = query.indexOf("{CURSOR}");
    if (cursorIndex === -1) return null;

    // Take query up to {CURSOR}
    let countQuery = query.substring(0, cursorIndex);

    // Remove ORDER BY clause (case-insensitive, handles multi-line)
    countQuery = countQuery.replace(/ORDER\s+BY\s+[^{]+$/is, "");

    // Add count return
    countQuery += `\nRETURN count(DISTINCT ${nodeName}) AS total`;

    return countQuery;
  }

  async writeOne<T>(params: QueryType<T>): Promise<T | null> {
    const result = await this.write(params.query, params.queryParams);

    if (!params.serialiser || result.records.length === 0) return null;

    const items = this.entityFactory.createGraphList({
      model: params.serialiser,
      records: result.records,
    });

    return items.length > 0 ? items[0] : null;
  }

  async writeAndReturnMany<T>(params: QueryType<T>): Promise<T[] | null> {
    const result = await this.write(params.query, params.queryParams);

    if (!params.serialiser || result.records.length === 0) return null;

    return this.entityFactory.createGraphList({
      model: params.serialiser,
      records: result.records,
    });
  }

  async readCount(query: string, params?: any): Promise<number> {
    const result = await this.read(query, params);
    if (result.records.length === 0) return 0;

    const count = result.records[0].get("total");
    return count?.toNumber?.() ?? count ?? 0;
  }

  async read(query: string, params?: any): Promise<any> {
    this.assertRbacReadMarked(query);

    let session;
    if (this._database) session = this.driver.session({ database: this._database });
    else session = this.driver.session();

    try {
      return await session.executeRead(async (tx) => {
        const result = await tx.run(query, params ?? {});
        return result;
      });
    } catch (error) {
      this.logger.error(query, undefined, undefined, { queryParams: loggableQueryParams(params) });
      this.logger.error(error);
      if (error instanceof Error) {
        throw new Error(`Neo4j Read Error: ${error.message}`);
      } else {
        throw new Error("Neo4j Read Error: An unknown error occurred while reading the data");
      }
    } finally {
      await session.close();
    }
  }

  /**
   * Dev/test guard (spec §5.8): a request read of a label the user reads through a path must carry
   * the rule's marker. Runs only when CLS has a user and loaded `rbacRoles`, and neither
   * `isAutomatedJob` nor `rbacSystem`. Off in production.
   */
  private assertRbacReadMarked(query: string): void {
    const nodeEnv = process.env.NODE_ENV;
    if (nodeEnv !== "development" && nodeEnv !== "test") return;
    if (!RbacAccessRegistry.hasAnyPath()) return;
    if (!this.cls.isActive()) return;

    const roleIds = this.cls.get<string[] | undefined>(RBAC_ROLES_CLS_KEY);
    if (!this.cls.get("userId") || !Array.isArray(roleIds)) return;
    if (this.cls.get("isAutomatedJob") || this.cls.get(RBAC_SYSTEM_CLS_KEY)) return;

    const labelsWithReadPath = RbacAccessRegistry.pathLabels().filter((label) =>
      Array.isArray(RbacAccessRegistry.rule({ label, action: "read", roleIds })),
    );
    assertRbacMarked({ query, labelsWithReadPath, nodeEnv });
  }

  /**
   * Throws `BadRequestException` unless every node exists.
   *
   * A node carrying `companyId` must also BELONG_TO that company (opt-in): a
   * relationship write whose targets come from request input passes the
   * caller's company here so another firm's node is refused like a missing
   * one, before anything is written. Nodes without `companyId` are checked
   * for existence only (the default).
   */
  async validateExistingNodes(params: { nodes: { id: string; label: string; companyId?: string }[] }): Promise<void> {
    if (params.nodes.length === 0) return;

    const matchClauses = params.nodes
      .map(
        (node, index) =>
          `MATCH (n${index}:${node.label} {id: $id${index}})${node.companyId ? `-[:BELONGS_TO]->(:Company {id: $companyId${index}})` : ``}`,
      )
      .join("\n");
    const countClauses = params.nodes.map((_, index) => `n${index}`).join(", ");
    const countParams = params.nodes.reduce((acc, node, index) => {
      acc[`id${index}`] = node.id;
      if (node.companyId) acc[`companyId${index}`] = node.companyId;
      return acc;
    }, {});

    const validationResult = await this.read(
      `
        ${rbacExempt("existing-node validation")}
        ${matchClauses}
        RETURN ${countClauses}
      `,
      countParams,
    );

    if (validationResult.records.length === 0) {
      throw new BadRequestException("One or more related nodes do not exist.");
    }
  }

  /**
   * Throws `BadRequestException("One or more related nodes do not exist.")` unless every node
   * exists AND satisfies its company rule for `companyId` (default: the CLS company). A node of
   * another company fails exactly like a missing one, so a caller cannot probe foreign ids.
   *
   * `rule` defaults to the one the target label declares (`relatedNodeRuleForLabel`, filled by
   * `defineEntity`). With no company (system jobs, workers) every rule is existence-only.
   *
   * One read query: nodes are grouped by label + rule, each group is one
   * `UNWIND $ids MATCH ... WHERE <rule> RETURN count(DISTINCT t)` subquery, and the summed count
   * must equal the number of distinct ids.
   *
   * Custom repositories that write client-supplied relationship ids with their own Cypher call
   * this before the write. `AbstractRepository` calls it from create/put/patch/addToRelationship.
   */
  async validateRelatedNodes(params: {
    nodes: { id: string; label: string; rule?: RelatedNodeRule }[];
    companyId?: string | null;
  }): Promise<void> {
    if (params.nodes.length === 0) return;

    const companyId =
      params.companyId !== undefined ? params.companyId : this.cls.has("companyId") ? this.cls.get("companyId") : null;

    const groups = new Map<string, { label: string; rule: RelatedNodeRule; ids: Set<string> }>();
    for (const node of params.nodes) {
      const rule: RelatedNodeRule = companyId ? (node.rule ?? relatedNodeRuleForLabel(node.label)) : { kind: "exists" };
      const key = `${node.label}|${JSON.stringify(rule)}`;
      let group = groups.get(key);
      if (!group) {
        group = { label: node.label, rule, ids: new Set() };
        groups.set(key, group);
      }
      group.ids.add(node.id);
    }

    const queryParams: Record<string, any> = { companyId: companyId ?? null };
    const subqueries: string[] = [];
    const counts: string[] = [];
    let expected = 0;

    [...groups.values()].forEach((group, index) => {
      assertCypherIdentifier(group.label);
      const predicate = relatedNodePredicate("t", group.rule);
      queryParams[`ids${index}`] = [...group.ids];
      expected += group.ids.size;
      subqueries.push(`
        CALL {
          UNWIND $ids${index} AS relatedId
          MATCH (t:${group.label} {id: relatedId})
          ${predicate ? `WHERE ${predicate}` : ""}
          RETURN count(DISTINCT t) AS found${index}
        }`);
      counts.push(`found${index}`);
    });

    const result = await this.read(
      `${rbacExempt("related-node validation")}\n${subqueries.join("\n")}\nRETURN ${counts.join(" + ")} AS found`,
      queryParams,
    );

    const raw = result?.records?.[0]?.get("found");
    const found = typeof raw === "number" ? raw : (raw?.toNumber?.() ?? 0);
    if (found !== expected) {
      throw new BadRequestException("One or more related nodes do not exist.");
    }
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // Only errors the driver marks retryable (Neo.TransientError.*, ServiceUnavailable,
        // SessionExpired, expired authorization) can succeed on another attempt. A constraint
        // violation, syntax error or missing parameter fails the same way every time.
        if (!isRetryableNeo4jError(error)) {
          throw lastError;
        }
        if (attempt < this.maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, this.retryDelay * attempt));
        }
      }
    }

    throw lastError;
  }

  private async write(query: string, params?: any): Promise<any> {
    let session: Session | null = null;

    try {
      this.activeConnections++;
      session = this._database ? this.driver.session({ database: this._database }) : this.driver.session();

      return await this.withRetry(async () => {
        return await session!.executeWrite(async (tx) => {
          return await tx.run(query, params ?? {});
        });
      });
    } catch (error) {
      // Same trail the read path leaves: without the statement and its
      // parameters a driver error names nothing a caller can find.
      this.logger.error(query, undefined, undefined, { queryParams: loggableQueryParams(params) });
      this.logger.error(error);
      throw error;
    } finally {
      if (session) {
        try {
          await session.close();
        } finally {
          this.activeConnections--;
        }
      }
    }
  }

  // Add a method to monitor active connections
  public getActiveConnections(): number {
    return this.activeConnections;
  }

  // Add cleanup method for graceful shutdown
  public async cleanup(): Promise<void> {
    try {
      await this.driver.close();
    } catch (error) {
      this.logger.error("Error during Neo4j driver cleanup:", error);
    }
  }

  async executeInTransaction(queries: { query: string; params?: any }[]): Promise<any[]> {
    const session = this.driver.session({
      database: this.neo4jConfig.database,
    });

    const tx = session.beginTransaction();
    const results = [];

    try {
      for (const { query, params } of queries) {
        const result = await tx.run(query, params);
        results.push(result);
      }

      await tx.commit();
      return results;
    } catch (error) {
      await tx.rollback();
      throw new Error(`Transaction failed: ${error.message}`);
    } finally {
      await session.close();
    }
  }

  /**
   * Runs `work` inside one explicit write transaction (D1). Commits when `work` resolves,
   * rolls back when it throws, and rethrows the original error unwrapped, so a thrown
   * HttpException keeps its status and payload (unlike executeInTransaction, which wraps it).
   * The caller writes its lock properties first, then reads and writes through `tx`.
   * By default the work is not retried: a retry would re-run the caller's application logic.
   * With `retry: true` the whole session and transaction are run again after a retryable driver
   * error (as `write()` does), never after any other error; the work must then hold only
   * database work, so running it again is safe.
   */
  async runInWriteTransaction<T>(
    work: (tx: Neo4jWriteTransaction) => Promise<T>,
    options?: { retry?: boolean },
  ): Promise<T> {
    if (options?.retry) return this.withRetry(() => this.runWriteTransactionOnce(work));
    return this.runWriteTransactionOnce(work);
  }

  private async runWriteTransactionOnce<T>(work: (tx: Neo4jWriteTransaction) => Promise<T>): Promise<T> {
    const session = this._database ? this.driver.session({ database: this._database }) : this.driver.session();
    const tx = session.beginTransaction();
    try {
      const result = await work({
        run: async (query, params) => {
          const res = await tx.run(query, params ?? {});
          return res.records.map((record: any) => {
            const row: Record<string, unknown> = {};
            for (const [column, value] of Object.entries(record.toObject() as Record<string, unknown>)) {
              row[column] = toScalar(value, column);
            }
            return row as Neo4jScalarRow;
          });
        },
      });
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback();
      throw error;
    } finally {
      await session.close();
    }
  }

  async onModuleInit() {}

  async onModuleDestroy() {
    await this.driver.close();
  }
}

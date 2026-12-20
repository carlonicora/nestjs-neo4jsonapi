import { Inject, Injectable, OnModuleInit, Optional } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { buildEmbedderAttribution } from "../../../agents/common/usage-attribution";
import { AiStatus, EntityAiStatus } from "../../../common/enums/ai.status";
import { entityDescriptorRegistry } from "../../../common/registries/entity-descriptor.registry";
import { modelRegistry } from "../../../common/registries/registry";
import { AgentScopeFilterService } from "../../../common/repositories/agent-scope.filter";
import { AI_SOURCE_QUERY, AiSourceQueryProvider } from "../../../common/repositories/ai-source-query.provider";
import { DataLimits } from "../../../common/types/data.limits";
import { EntityDescriptor } from "../../../common/interfaces/entity.schema.interface";
import { EmbedderAttribution, EmbedderService } from "../../../core";
import { ModelService } from "../../../core/llm/services/model.service";
import { VectorIndexSizeCheckService } from "../../../core/llm/services/vector-index-size-check.service";
import { buildDescriptorMatch } from "../../../core/neo4j/helpers/build-default-match";
import type { RbacRecordAction } from "../../rbac/access/rbac-access.constants";
import { Neo4jScalarRow, Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { Chunk, ChunkDescriptor } from "../../chunk/entities/chunk.entity";
import { chunkMeta } from "../entities/chunk.meta";
import { CHUNK_VECTOR_OVERFETCH, EXACT_SCAN_MAX_SCOPED_CHUNKS } from "./retrieval.constants";
import { reciprocalRankFusion } from "../services/reciprocal-rank-fusion";

/**
 * How `contentMatch` applies the record path rule to the content node it matches.
 * - `pipeline`: a read or write the chunk pipeline makes for itself (ingestion, finalisation
 *   claims, the run sweep, job-side hydration). The rule is skipped with the `rbac:exempt` marker;
 *   the content's own routes apply it.
 * - `relatedRead`: a read made for a user (the by-id chunk reads behind `GET chunks/:chunkId` and
 *   the assistant's contextualiser). The owner's read rule applies as a related label: the owner is
 *   not the route's own record, so a rule `false` admits nothing.
 */
type ContentAccess = "pipeline" | "relatedRead";
const PIPELINE: ContentAccess = "pipeline";
const RELATED_READ: ContentAccess = "relatedRead";
const PIPELINE_SKIP_RULE = { reason: "chunk pipeline content read, scoped by its descriptor" };
const RELATED_READ_RULE: { action: RbacRecordAction; related: boolean } = { action: "read", related: true };

/**
 * Content statuses the finalisation sweep treats as in flight, per vocabulary (see `ai.status.ts`).
 * Owners store one or the other, never both:
 * - chunk vocabulary (`in_progress`, `summarising`): content types such as Article, Discussion and Document, and
 *   the library's HowTo and HandbookPage;
 * - entity vocabulary (`Pending` while chunking, `Summarising` while summarising): content types
 *   such as Document, and an app's knowledge-graph entities.
 */
const OPEN_CHUNK_VOCABULARY_STATUS: string[] = [AiStatus.InProgress, AiStatus.Summarising];
const OPEN_ENTITY_VOCABULARY_STATUS: string[] = [EntityAiStatus.Pending, EntityAiStatus.Summarising];
const OPEN_FINALISATION_STATUS: string[] = [...OPEN_CHUNK_VOCABULARY_STATUS, ...OPEN_ENTITY_VOCABULARY_STATUS];
/** Every chunk-vocabulary value: an owner holding one of them is written in that vocabulary. */
const CHUNK_VOCABULARY_STATUS: string[] = Object.values(AiStatus);

@Injectable()
export class ChunkRepository implements OnModuleInit {
  /**
   * Chunks embedded (and written) per round-trip in `enrichContentAndEmbedBatch`.
   * A whole document's worth of vectors held at once is what pushed the worker past
   * its heap on large uploads: 760 pages ≈ 2.5k chunks × 3072 floats. Slicing bounds
   * the peak to one slice's vectors while keeping batching's latency win (one embedder
   * call per 50 chunks, not per chunk).
   */
  private static readonly EMBED_SLICE = 50;

  constructor(
    private readonly neo4j: Neo4jService,
    private readonly modelService: ModelService,
    private readonly embedderService: EmbedderService,
    private readonly clsService: ClsService,
    private readonly securityService: SecurityService,
    @Inject(AI_SOURCE_QUERY) private readonly aiSourceQuery: AiSourceQueryProvider,
    private readonly agentScope: AgentScopeFilterService,
    @Optional() private readonly vectorIndexSizeCheck?: VectorIndexSizeCheckService,
  ) {}

  async onModuleInit() {
    await this.neo4j.writeOne({
      query: `CREATE CONSTRAINT chunk_id IF NOT EXISTS FOR (chunk:Chunk) REQUIRE chunk.id IS UNIQUE`,
    });

    const dimensions = this.modelService.getEmbedderDimensions();
    await this.neo4j.writeOne({
      query: `
        CREATE VECTOR INDEX chunks IF NOT EXISTS
        FOR (chunk:Chunk)
        ON chunk.embedding
        OPTIONS { indexConfig: {
        \`vector.dimensions\`:  ${dimensions},
        \`vector.similarity_function\`: 'cosine'
        }};
        `,
    });
    await this.vectorIndexSizeCheck?.register("chunks");

    await this.neo4j.writeOne({
      query: `CREATE FULLTEXT INDEX chunk_content_search IF NOT EXISTS FOR (chunk:Chunk) ON EACH [chunk.content]`,
    });
  }

  async recreateVectorIndex(): Promise<void> {
    await this.neo4j.writeOne({
      query: `DROP INDEX chunks IF EXISTS`,
    });

    const dimensions = this.modelService.getEmbedderDimensions();
    await this.neo4j.writeOne({
      query: `
        CREATE VECTOR INDEX chunks IF NOT EXISTS
        FOR (chunk:Chunk)
        ON chunk.embedding
        OPTIONS { indexConfig: {
        \`vector.dimensions\`: ${dimensions},
        \`vector.similarity_function\`: 'cosine'
        }};
        `,
    });
    await this.vectorIndexSizeCheck?.register("chunks");
  }

  async findAllChunks(): Promise<Chunk[]> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model, fetchAll: true });
    query.query = `
        MATCH (${chunkMeta.nodeName}:${chunkMeta.labelName})
        RETURN ${chunkMeta.nodeName}
      `;

    return this.neo4j.readMany(query);
  }

  async updateEmbedding(params: { chunkId: string; embedding: number[] }): Promise<void> {
    await this.neo4j.writeOne({
      query: `
        MATCH (chunk:Chunk {id: $chunkId})
        SET chunk.embedding = $embedding, chunk.updatedAt = datetime()
      `,
      queryParams: {
        chunkId: params.chunkId,
        embedding: params.embedding,
      },
    });
  }

  /**
   * `attribution` is OPTIONAL and opt-in: this is a QUERY-time embedding, so
   * the repository has no entity of its own to bill it to. The retrieval scope
   * lives with the caller (the contextualiser knows which content the run is
   * bound to), which is why it is passed down rather than derived here. Absent,
   * `EmbedderService.persistUsage` records nothing.
   *
   * Each returned chunk carries `score`: the cosine similarity of that chunk against
   * the question embedding. Both retrieval halves have to reach the notebook on ONE
   * scale — the answer node orders entries best-score-first and fills a character
   * budget, so an unscored half sorts last however good it is. The RRF score is NOT
   * usable for that: it is rank-derived (the top hit scores ≈1/61 whether it is a
   * perfect match or noise) and is not comparable with a cosine from the graph half.
   */
  async findPotentialChunks(params: {
    question: string;
    dataLimits: DataLimits;
    attribution?: EmbedderAttribution;
    /**
     * Precomputed question embedding. When supplied the repository does NOT
     * embed again — the same question is otherwise embedded twice per turn,
     * once here and once in findPotentialKeyConcepts. Optional so existing
     * callers are unaffected.
     */
    queryEmbedding?: number[];
  }): Promise<Array<Chunk & { score?: number }>> {
    // The question is embedded ONCE per turn. When the caller already has the
    // vector (chunk_vector computes it and shares it through the graph state),
    // do not pay for a second identical embedding.
    const queryEmbedding =
      params.queryEmbedding ??
      (await this.embedderService.vectoriseText({
        text: params.question,
        attribution: params.attribution,
      }));

    // Lucene special-character escape so user questions can't break the fulltext query.
    //
    // NOT `buildFulltextTerm`: that helper tokenises and AND-joins a
    // contains-wildcard per token, which is right for a search BOX (a few
    // words) and wrong for a natural-language question. A 28-token question
    // becomes 28 AND-ed clauses that no chunk can satisfy — measured against
    // the eval corpus, the identical question went from 1,786 fulltext hits to
    // 0, silently collapsing hybrid retrieval to its vector branch alone.
    const term = params.question.replace(/([+\-!(){}\[\]^"~*?:\\\/]|&&|\|\|)/g, "\\$1");

    const scope = this.aiSourceQuery.build({
      dataLimits: params.dataLimits,
      currentUserId: this.clsService.get("userId"),
      securityService: this.securityService,
      returnsData: true,
    });
    const scopeFilter = this.agentScope.build({ alias: "data", dataLimits: params.dataLimits });

    // How large is the scoped set? One cheap count decides which shape to use.
    // Scope-first exact cosine has no recall cliff but reads every in-scope
    // embedding; the index is cheaper at volume but can only post-filter a
    // GLOBAL top-K, which is the cliff this task exists to remove.
    const countQuery = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    countQuery.queryParams = { ...countQuery.queryParams, ...scope.params, ...scopeFilter.params };
    countQuery.query += `
      ${scope.cypher}
      ${scopeFilter.cypher}
      MATCH (chunk:Chunk)<-[:HAS_CHUNK]-(data)
      RETURN count(DISTINCT chunk) AS scopedCount
    `;
    const [scopedCount = 0] = await this.neo4j.readScalars({
      query: countQuery.query,
      queryParams: countQuery.queryParams,
      map: (row) => Number(row.scopedCount ?? 0),
    });
    if (scopedCount === 0) return [];

    const vectorIds =
      scopedCount <= EXACT_SCAN_MAX_SCOPED_CHUNKS
        ? await this.vectorIdsByExactScan({ scope, scopeFilter, queryEmbedding })
        : await this.vectorIdsByIndex({ scope, scopeFilter, queryEmbedding });

    const lexicalIds = term.trim() ? await this.lexicalIdsInScope({ scope, scopeFilter, term }) : [];

    const fusedIds = reciprocalRankFusion([vectorIds, lexicalIds]).slice(0, 20);
    return this.findChunksByIdsOrdered({ ids: fusedIds, queryEmbedding });
  }

  /**
   * Exact cosine over the scoped set. No recall cliff by construction: every
   * in-scope chunk is scored, so a small tenant can never be crowded out of a
   * global top-K by a large one.
   */
  private async vectorIdsByExactScan(params: {
    scope: { cypher: string; params?: Record<string, unknown> };
    scopeFilter: { cypher: string; params?: Record<string, unknown> };
    queryEmbedding: number[];
  }): Promise<string[]> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      ...params.scope.params,
      ...params.scopeFilter.params,
      queryEmbedding: params.queryEmbedding,
    };
    query.query += `
      ${params.scope.cypher}
      ${params.scopeFilter.cypher}
      MATCH (chunk:Chunk)<-[:HAS_CHUNK]-(data)
      WHERE chunk.embedding IS NOT NULL
      WITH DISTINCT chunk
      WITH chunk, vector.similarity.cosine(chunk.embedding, $queryEmbedding) AS score
      WHERE score IS NOT NULL
      RETURN chunk.id AS id
      ORDER BY score DESC
      LIMIT 50
    `;
    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
  }

  /**
   * Index-backed fallback for scoped sets too large to scan exactly. Still
   * post-filters, so it still has a cliff — the over-fetch is what pushes that
   * cliff out of reach, and it is deliberately far above the previous 1,000.
   */
  private async vectorIdsByIndex(params: {
    scope: { cypher: string; params?: Record<string, unknown> };
    scopeFilter: { cypher: string; params?: Record<string, unknown> };
    queryEmbedding: number[];
  }): Promise<string[]> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      ...params.scope.params,
      ...params.scopeFilter.params,
      queryEmbedding: params.queryEmbedding,
      overFetch: CHUNK_VECTOR_OVERFETCH,
    };
    query.query += `
      ${params.scope.cypher}
      ${params.scopeFilter.cypher}
      MATCH (chunk:Chunk)<-[:HAS_CHUNK]-(data)
      WITH collect(DISTINCT chunk.id) AS scopedChunkIds
      CALL db.index.vector.queryNodes('chunks', toInteger($overFetch), $queryEmbedding)
      YIELD node AS candidateChunk, score
      WITH scopedChunkIds, candidateChunk, score
      WHERE candidateChunk.id IN scopedChunkIds
      RETURN candidateChunk.id AS id
      ORDER BY score DESC
      LIMIT 50
    `;
    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
  }

  /**
   * Lexical branch, scoped the same way. Previously filtered against the
   * client-side id list; now joined in the database like the vector branch.
   */
  private async lexicalIdsInScope(params: {
    scope: { cypher: string; params?: Record<string, unknown> };
    scopeFilter: { cypher: string; params?: Record<string, unknown> };
    term: string;
  }): Promise<string[]> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      ...params.scope.params,
      ...params.scopeFilter.params,
      term: params.term,
    };
    query.query += `
      ${params.scope.cypher}
      ${params.scopeFilter.cypher}
      MATCH (chunk:Chunk)<-[:HAS_CHUNK]-(data)
      WITH collect(DISTINCT chunk.id) AS scopedChunkIds
      CALL db.index.fulltext.queryNodes('chunk_content_search', $term)
      YIELD node, score
      WITH scopedChunkIds, node, score
      WHERE node.id IN scopedChunkIds
      RETURN node.id AS id
      ORDER BY score DESC
      LIMIT 50
    `;
    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
  }

  /**
   * INPUT ORDER IS PART OF THE CONTRACT here too: `WHERE chunk.id IN $ids` yields rows
   * in store order, and the fused RRF order is what the caller means by "best first".
   *
   * `queryEmbedding` attaches the cosine score of each chunk against the question, on
   * the same scale `findChunksByIds` puts on the graph half. No floor and no count cap
   * are applied — the notebook's character budget decides what reaches the answer.
   */
  private async findChunksByIdsOrdered(params: {
    ids: string[];
    queryEmbedding?: number[];
  }): Promise<Array<Chunk & { score?: number }>> {
    if (params.ids.length === 0) return [];

    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      ids: params.ids,
    };

    query.query += `
      MATCH (chunk:Chunk)
      WHERE chunk.id IN $ids
      RETURN chunk
    `;

    const chunks = await this.neo4j.readMany(query);
    const scored = await this.attachCosineScores({ chunks, queryEmbedding: params.queryEmbedding });
    const byId = new Map(scored.map((chunk) => [chunk.id, chunk]));
    return params.ids
      .map((id) => byId.get(id))
      .filter((chunk): chunk is Chunk & { score?: number } => chunk !== undefined);
  }

  /**
   * Attaches `vector.similarity.cosine(chunk.embedding, $queryEmbedding)` to already
   * hydrated chunks, by id, in JS.
   *
   * Why a separate read rather than one extra column on the hydration query: the
   * hydration goes through `readMany`, which maps every row with the descriptor's
   * generated mapper, and that mapper only ever reads the descriptor's own fields,
   * computed fields and virtual fields (`define-entity.ts`). A projected column such
   * as `score` is therefore silently DROPPED before the caller ever sees it. Reading
   * the id/score pairs on their own and merging them here keeps entity mapping on
   * `readMany` — this repository never hand-maps raw Neo4j records.
   *
   * SCOPE: this read scores only ids that the caller's own scope-gated query already
   * returned, so it cannot widen the scope by construction.
   */
  private async attachCosineScores<T extends Chunk>(params: {
    chunks: T[];
    queryEmbedding?: number[];
  }): Promise<Array<T & { score?: number }>> {
    if (!params.queryEmbedding || params.chunks.length === 0) return params.chunks;

    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      ids: params.chunks.map((chunk) => chunk.id),
      queryEmbedding: params.queryEmbedding,
    };
    query.query += `
      MATCH (chunk:Chunk)
      WHERE chunk.id IN $ids AND chunk.embedding IS NOT NULL
      RETURN chunk.id AS id, vector.similarity.cosine(chunk.embedding, $queryEmbedding) AS score
    `;

    const rows = await this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => ({ id: row.id, score: row.score }),
    });
    const scoreById = new Map<string, number>();
    for (const { id, score } of rows) {
      if (typeof id === "string" && typeof score === "number") scoreById.set(id, score);
    }

    return params.chunks.map((chunk) => ({ ...chunk, score: scoreById.get(chunk.id) }));
  }

  async findParentName(params: { id: string; nodeType: string }): Promise<string | undefined> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = { ...query.queryParams, searchValue: params.id };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "n", query, searchById: true, access: PIPELINE })}
      RETURN coalesce(n.name, n.title, n.subject, n.number) AS name
    `;
    const [name] = await this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => (row.name == null ? undefined : String(row.name)),
    });
    return name?.trim() ? name : undefined;
  }

  async findSubsequentChunkId(params: { chunkId: string }): Promise<Chunk> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      chunkId: params.chunkId,
    };

    query.query += `
        MATCH (current:Chunk {id: $chunkId})-[:NEXT]->(chunk:Chunk)
        RETURN chunk
      `;

    return this.neo4j.readOne(query);
  }

  async findPreviousChunkId(params: { chunkId: string }): Promise<Chunk> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      chunkId: params.chunkId,
    };

    query.query += `
        MATCH (current:Chunk {id: $chunkId})<-[:NEXT]-(chunk:Chunk)
        RETURN chunk
      `;

    return this.neo4j.readOne(query);
  }

  /**
   * Company and record gate for the by-id reads. A chunk id is not a secret (the contextualiser
   * passes model-chosen ids, the REST route takes one from the URL), so the chunk must hang off a
   * content node that its own descriptor's scoping and read rule admit (see `contentMatch`, applied
   * as `relatedRead`): company content of the CLS company, global content (HowTo, handbook pages),
   * every content node when no company is in context. A chunk owned by another company, or by a
   * record the user may not read, is refused.
   *
   * The owner's label is not known up front (any content type owns chunks), and it is not read from
   * the database: the candidate labels come from code, the registered descriptors that declare an
   * `aiStatus` field (`ownerCandidates`). The gate requires the
   * owner to carry one of those labels and to pass the scoping and read rule of EVERY described label
   * it carries. An owner with no described label, or a chunk with no owner, is refused: nothing says
   * how to scope it. On a database that binds no request context, a label that needs the request's
   * company cannot be scoped, so an owner carrying it is refused too.
   */
  private chunkOwnerPredicate(params: { query: { queryParams?: Record<string, unknown> } }): string {
    const bindsRequestContext = this.neo4j.bindsRequestContext !== false;
    const admitted: [string, EntityDescriptor<any, any>][] = [];
    const refused: string[] = [];
    for (const [label, descriptor] of this.ownerCandidates()) {
      if (!bindsRequestContext && this.needsCompany(descriptor)) refused.push(label);
      else admitted.push([label, descriptor]);
    }
    if (admitted.length === 0) return "false";

    const owned = admitted.map(([label]) => `chunkOwner:${label}`).join(" OR ");
    const scoped = admitted.map(
      ([label, descriptor]) =>
        `(NOT chunkOwner:${label} OR EXISTS { ${this.contentMatch({ descriptor, alias: "chunkOwner", query: params.query, access: RELATED_READ })} RETURN chunkOwner })`,
    );
    const unscopable = refused.map((label) => `NOT chunkOwner:${label}`);

    return `EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(chunkOwner) WHERE (${owned}) AND ${[...scoped, ...unscopable].join(" AND ")} }`;
  }

  /**
   * The labels that can own chunks, with their descriptors, sorted by label (a stable query text):
   * every label of the model registry whose descriptor (`labelDescriptor`) declares an `aiStatus`
   * field, minus `Chunk` itself.
   *
   * Why `aiStatus`: the chunk pipeline drives the owner's `aiStatus` (the finalisation claims and the
   * run sweep read and write `content.aiStatus`, `markOwnerPendingCredits` sets it), so
   * every type that is chunked declares it: HowTo and HandbookPage in the library, the configured
   * content types (such as Document, Article or Discussion) and an app's
   * knowledge-graph entities. Taking every registered descriptor instead puts one scoped `EXISTS` per
   * label of the app (well over a hundred) in the gate, which takes seconds to plan.
   *
   * Two checks keep a chunked type from silently missing here (its chunks would then be refused by
   * every by-id read): `createChunk` refuses a type that is not a candidate, and
   * `ChunkService.onApplicationBootstrap` refuses to start when a configured content type with a
   * finalisation job is not one (`isOwnerCandidate`).
   */
  private ownerCandidates(): [string, EntityDescriptor<any, any>][] {
    const byLabel = new Map<string, EntityDescriptor<any, any>>();
    for (const model of modelRegistry.getAllModels()) {
      const label = model.labelName;
      if (!label || label === chunkMeta.labelName || byLabel.has(label)) continue;
      const descriptor = this.labelDescriptor(label);
      if (descriptor && "aiStatus" in (descriptor.fields ?? {})) byLabel.set(descriptor.model.labelName, descriptor);
    }
    return Array.from(byLabel.entries()).sort(([a], [b]) => a.localeCompare(b));
  }

  /**
   * True when `nodeType` (label, nodeName or JSON:API type, resolved through the model registry)
   * can own chunks: its label is one of `ownerCandidates`, so the by-id gate admits its chunks.
   */
  isOwnerCandidate(nodeType: string): boolean {
    const model = modelRegistry.resolveModel(nodeType);
    if (!model) return false;
    const descriptor = this.labelDescriptor(model.labelName);
    if (!descriptor) return false;
    return this.ownerCandidates().some(([label]) => label === descriptor.model.labelName);
  }

  /** True when the descriptor's scoping needs the request's `company` alias (company-scoped, `"self"`, `{ via }`). */
  private needsCompany(descriptor: EntityDescriptor<any, any>): boolean {
    const { isCompanyScoped, tenancy } = descriptor;
    return !!isCompanyScoped || tenancy === "self" || (!!tenancy && typeof tenancy === "object");
  }

  /**
   * The MATCH of a content node, scoped by its own descriptor through `buildDescriptorMatch`: no
   * company predicate is written here. Per the descriptor's `tenancy`:
   * - company-scoped: the node belongs to the CLS company (`$companyId IS NULL` keeps jobs with
   *   no company open);
   * - `"self"` / `{ via }`: the descriptor's tenancy predicate, with the same `$companyId IS NULL`;
   * - `"global"`, `"internal"`, unscoped without tenancy (HowTo, HandbookPage): no company
   *   predicate.
   *
   * `searchById` matches `{id: $searchValue}`: the caller binds `searchValue`. The `WITH` carries
   * the alias and the request aliases `initQuery()` bound for this query. `access` is the caller's
   * choice of record path rule (see `ContentAccess`): `pipeline` skips it with the `rbac:exempt`
   * marker (the chunk pipeline's own reads and writes; the content's own routes apply the rule),
   * `relatedRead` applies the content's read rule as a related label (reads made for a user).
   *
   * A descriptor that needs the `company` alias on a database that binds no request context
   * throws (the `AbstractRepository` rule): an unbound `company` matches every company. A
   * `pipeline` match of such a descriptor with no `companyId` bound on the query throws too: the
   * `$companyId IS NULL` branch would admit the node of any company.
   */
  private contentMatch(params: {
    descriptor: EntityDescriptor<any, any>;
    alias: string;
    query: { queryParams?: Record<string, unknown> };
    searchById?: boolean;
    access: ContentAccess;
  }): string {
    const { descriptor } = params;
    const bindsRequestContext = this.neo4j.bindsRequestContext !== false;
    if (!bindsRequestContext && this.needsCompany(descriptor)) {
      throw new Error(
        `ChunkRepository: ${descriptor.model.type} needs the request's company, but this app's Neo4j config sets bindRequestContext: false.`,
      );
    }

    const queryParams = params.query.queryParams ?? {};
    // A pipeline match of company content with no company bound would leave the descriptor's
    // `$companyId IS NULL` branch open and match the node in every company. Every pipeline path
    // carries its company (chunk jobs and content workers set it in CLS from their payload); one
    // that does not is a defect, refused here instead of reading or writing across companies.
    if (params.access === PIPELINE && this.needsCompany(descriptor) && !queryParams.companyId) {
      throw new Error(`ChunkRepository: ${descriptor.model.type} needs a company in context`);
    }
    const aliases = bindsRequestContext
      ? [...(queryParams.companyId ? ["company"] : []), ...(queryParams.currentUserId ? ["currentUser"] : [])]
      : [];

    return buildDescriptorMatch({
      descriptor,
      alias: params.alias,
      searchField: params.searchById ? "id" : undefined,
      aliases,
      securityService: this.securityService,
      ...(params.access === PIPELINE ? { skipRule: PIPELINE_SKIP_RULE } : RELATED_READ_RULE),
    });
  }

  /** The owning descriptor of a label (a projection only when the label has no owner), or undefined. */
  private labelDescriptor(label: string): EntityDescriptor<any, any> | undefined {
    const candidates = entityDescriptorRegistry.getByLabel(label);
    return candidates.find((candidate) => !candidate.isProjection) ?? candidates[0];
  }

  /**
   * The descriptor of a caller-given content node type: the model is read from the model registry
   * (label, nodeName or JSON:API type, the same lookup `buildEmbedderAttribution` runs on
   * `nodeType`), then the descriptor of its label. The label put into the Cypher is therefore
   * always a registered one and never the caller's string. An unregistered type throws: matching
   * it would read or write nothing, and a pipeline guard would take "no chunk pending" for an
   * answer. A type with no descriptor throws too: there is nothing to scope it by.
   */
  private contentDescriptor(nodeType: string): EntityDescriptor<any, any> {
    const model = modelRegistry.resolveModel(nodeType);
    if (!model) throw new Error(`ChunkRepository: "${nodeType}" is not a registered content type`);
    const descriptor = this.labelDescriptor(model.labelName);
    if (!descriptor) throw new Error(`ChunkRepository: "${nodeType}" has no entity descriptor to scope it by`);
    return descriptor;
  }

  /**
   * `dataLimits` is optional so existing callers keep working, but the
   * contextualiser MUST pass it: the ids reaching this method come from an LLM
   * choosing among the chunks it was shown. That is a soft constraint — the
   * model can echo an id it saw in an earlier hop, or hallucinate one outright
   * — so the scope root is re-checked here rather than trusted from upstream.
   */
  async findChunkById(params: { chunkId: string; dataLimits?: DataLimits }): Promise<Chunk> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    const scopePredicate = this.agentScope.predicate({ alias: "data", dataLimits: params.dataLimits });

    query.queryParams = {
      ...query.queryParams,
      chunkId: params.chunkId,
      ...(scopePredicate?.params ?? {}),
    };

    const companyPredicate = this.chunkOwnerPredicate({ query });
    const predicates = [
      scopePredicate ? `EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(data) WHERE ${scopePredicate.cypher} }` : "",
      companyPredicate,
    ].filter((predicate) => predicate.length > 0);

    query.query += `
      MATCH (chunk:Chunk {id: $chunkId})
      ${predicates.length > 0 ? `WHERE ${predicates.join(" AND ")}` : ""}
      RETURN chunk
    `;

    return this.neo4j.readOne(query);
  }

  /**
   * Hydrates many chunks in ONE query, with the same scope gate `findChunkById`
   * applies to one. The caller previously looped with an `await` inside,
   * costing one round trip per queued chunk. Returns only the chunks that
   * exist and are in scope; the caller must not assume a 1:1 mapping with
   * `chunkIds`.
   *
   * ORDER IS PART OF THE CONTRACT. `WHERE chunk.id IN $chunkIds` returns rows in
   * whatever order the store yields them, but the loop this replaced hydrated in
   * queue order, and that order reaches the contextualiser's per-chunk fan-out and
   * the notebook entries it writes. Returning them shuffled changes what the answer
   * node cites. The input order is therefore restored here, exactly as
   * `findChunksByIdsOrdered` does for the retrieval path.
   *
   * `queryEmbedding` is OPTIONAL and, when given, attaches `score`: the cosine
   * similarity of the chunk against the question. These chunks arrive from a fact
   * join with no score of their own, which is precisely why an LLM used to have to
   * judge them; cosine puts this half on the SAME scale as the document half, so the
   * answer node can order both together. When it is absent the scoring clause is not
   * in the Cypher at all. No floor is applied at any point: the notebook's character
   * budget, not a threshold, decides what reaches the answer.
   */
  async findChunksByIds(params: {
    chunkIds: string[];
    dataLimits?: DataLimits;
    queryEmbedding?: number[];
  }): Promise<Array<Chunk & { score?: number }>> {
    if (params.chunkIds.length === 0) return [];

    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    const scopePredicate = this.agentScope.predicate({ alias: "data", dataLimits: params.dataLimits });

    query.queryParams = {
      ...query.queryParams,
      chunkIds: params.chunkIds,
      ...(scopePredicate?.params ?? {}),
    };

    const companyPredicate = this.chunkOwnerPredicate({ query });

    query.query += `
      MATCH (chunk:Chunk)
      WHERE chunk.id IN $chunkIds
      ${scopePredicate ? `AND EXISTS { MATCH (chunk)<-[:HAS_CHUNK]-(data) WHERE ${scopePredicate.cypher} }` : ""}
      AND ${companyPredicate}
      RETURN chunk
    `;

    const chunks = await this.neo4j.readMany(query);
    const scored = await this.attachCosineScores({ chunks, queryEmbedding: params.queryEmbedding });
    const byId = new Map(scored.map((chunk) => [chunk.id, chunk]));
    return params.chunkIds
      .map((id) => byId.get(id))
      .filter((chunk): chunk is Chunk & { score?: number } => chunk !== undefined);
  }

  /**
   * Pipeline hydration of a content node's chunks — deliberately WITHOUT `embedding`.
   *
   * A :Chunk node carries a full embedding vector (3072 floats ≈ 24 KB raw, far more
   * once the driver has boxed it). Returning the whole node made every pipeline guard
   * pull the entire document's vectors into the worker heap even though NO consumer
   * reads `chunk.embedding` — that is what killed the worker on a 760-page matrix.
   *
   * The rows are therefore returned as an explicit `{ labels, properties }` map instead
   * of a Node: `EntityFactory.createOrMerge` treats any column with a `labels` key as a
   * node and maps `data.properties`, so a hand-built map of the same shape hydrates
   * identically (a bare map projection would NOT — it has no `labels`/`properties` and
   * the factory would drop the row).
   *
   * The projected property list is exactly the descriptor's own fields (minus
   * `embedding`) plus the `Entity` base fields, so nothing is lost: the descriptor's
   * auto-generated mapper only ever reads those keys anyway.
   */
  async findChunks(params: { id: string; nodeType: string }): Promise<Chunk[]> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      MATCH (content)-[:HAS_CHUNK]->(chunkNode:Chunk)
      WITH chunkNode
      ORDER BY chunkNode.position
      RETURN {
        labels: labels(chunkNode),
        properties: chunkNode {
          .id,
          .content,
          .heading,
          .position,
          .aiStatus,
          .nodeId,
          .nodeType,
          .imagePath,
          .dates,
          .propagatedDates,
          .createdAt,
          .updatedAt
        }
      } AS chunk
    `;

    return this.neo4j.readMany(query);
  }

  async createChunk(params: {
    id: string;
    nodeId: string;
    nodeType: string;
    previousChunkId?: string;
    content: string;
    heading?: string;
    imagePath?: string;
    position: number;
  }): Promise<void> {
    const descriptor = this.contentDescriptor(params.nodeType);
    // A chunk whose owner is not an owner candidate would be written and then refused by every
    // by-id read (`chunkOwnerPredicate`): refuse it here, before the embedding is paid for.
    if (!this.isOwnerCandidate(params.nodeType)) {
      throw new Error(
        `ChunkRepository: "${params.nodeType}" cannot own chunks: its descriptor declares no aiStatus field, so chunk reads would never admit its chunks. Add an aiStatus field to its descriptor.`,
      );
    }
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    // Ingestion-time embedding: the chunk being created belongs to `nodeId`, so
    // the spend is billed to that entity. `nodeType` is already the Neo4j label
    // the Cypher below interpolates; `buildEmbedderAttribution` normalises it
    // through the registry so a caller holding the JSON:API type still bills to
    // the label the `USED_FOR` edge is matched on.
    const vector = await this.embedderService.vectoriseText({
      text: params.content,
      attribution: buildEmbedderAttribution({ entityId: params.nodeId, entityIdentifier: params.nodeType }),
    });

    query.queryParams = {
      ...query.queryParams,
      id: params.id,
      content: params.content,
      heading: params.heading ?? null,
      position: params.position,
      vector: vector,
      imagePath: params.imagePath,
      previousChunkId: params.previousChunkId,
      aiStatus: AiStatus.Pending,
      nodeId: params.nodeId,
      nodeType: params.nodeType,
      searchValue: params.nodeId,
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "nodeType", query, searchById: true, access: PIPELINE })}
      CREATE (chunk:Chunk {
        id: $id,
        content: $content,
        heading: $heading,
        ${params.imagePath ? "imagePath: $imagePath," : ""}
        embedding: $vector,
        position: $position,
        aiStatus: $aiStatus,
        nodeId: $nodeId,
        nodeType: $nodeType,
        createdAt: datetime(),
        updatedAt: datetime()
      })
      WITH chunk, nodeType
      MERGE (nodeType)-[:HAS_CHUNK]->(chunk)
      ${
        params.previousChunkId
          ? `
          WITH chunk, nodeType
          MATCH (nodeType)-[:HAS_CHUNK]->(previous:Chunk {id: $previousChunkId})
          MERGE (previous)-[:NEXT]->(chunk)
        `
          : ``
      }
    `;

    await this.neo4j.writeOne(query);
  }

  async updateStatus(params: { id: string; aiStatus: AiStatus }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      id: params.id,
      aiStatus: params.aiStatus,
    };

    query.query = `
      MATCH (chunk:Chunk {id: $id})
      SET chunk.aiStatus = $aiStatus, chunk.updatedAt = datetime();
    `;

    await this.neo4j.writeOne(query);
  }

  async updateDates(params: { chunkId: string; dates: string }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      chunkId: params.chunkId,
      dates: params.dates,
    };

    query.query = `
      MATCH (chunk:Chunk {id: $chunkId})
      SET chunk.dates = $dates, chunk.updatedAt = datetime()
    `;

    await this.neo4j.writeOne(query);
  }

  /**
   * `attribution` is OPTIONAL (added second, positionally, so existing callers
   * keep compiling). One usage record is written per embedded slice — see
   * `EmbedderService.persistUsage`. That is honest here because every item in
   * the batch is a chunk of the SAME parent entity: the only caller,
   * `ChunkService.propagateAndEmbedDates`, builds `items` from
   * `findChunks({ id, nodeType })`.
   */
  async enrichContentAndEmbedBatch(
    items: { chunkId: string; enrichedContent: string; propagatedDates?: string }[],
    attribution?: EmbedderAttribution,
  ): Promise<void> {
    // Also the zero-token guard: an empty batch embeds nothing, and an operation
    // that records ZERO tokens must record NOTHING. `persistUsage` has no
    // zero-token guard of its own, so returning here is what prevents a
    // 0-token/0-cost row now that this site supplies an attribution.
    if (items.length === 0) return;

    for (let start = 0; start < items.length; start += ChunkRepository.EMBED_SLICE) {
      // Everything below is scoped to this iteration, so the previous slice's vectors
      // and rows become unreachable as soon as the next slice starts.
      const slice = items.slice(start, start + ChunkRepository.EMBED_SLICE);

      // One Azure round-trip per slice — per-call latency dominates batch size, so
      // embedding chunks individually (vectoriseText per chunk) is far slower.
      // RateLimitedEmbedder.embedDocuments splits internally if the slice exceeds maxBatchTokens.
      // `attribution` is optional: without it the embedder records no usage (opt-in by design).
      // Attribution is forwarded per slice: each slice's usage record carries its own
      // token count, so the totals are identical to the single-batch version.
      const vectors = await this.embedderService.vectoriseTextBatch(
        slice.map((item) => item.enrichedContent),
        attribution,
      );

      const rows = slice.map((item, index) => ({
        chunkId: item.chunkId,
        enrichedContent: item.enrichedContent,
        vector: vectors[index],
        propagatedDates: item.propagatedDates ?? null,
      }));

      const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
      query.queryParams = {
        ...query.queryParams,
        rows,
      };

      query.query = `
        UNWIND $rows AS row
        MATCH (chunk:Chunk {id: row.chunkId})
        SET chunk.content = row.enrichedContent,
            chunk.embedding = row.vector,
            chunk.updatedAt = datetime(),
            chunk.propagatedDates = row.propagatedDates
      `;

      await this.neo4j.writeOne(query);
    }
  }

  async markChunksCompleted(params: { id: string; nodeType: string }): Promise<void> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = { ...query.queryParams, searchValue: params.id, aiStatus: AiStatus.Completed };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "nodeType", query, searchById: true, access: PIPELINE })}
      MATCH (nodeType)-[:HAS_CHUNK]->(chunk:Chunk)
      SET chunk.aiStatus = $aiStatus, chunk.updatedAt = datetime()
    `;
    await this.neo4j.writeOne(query);
  }

  /**
   * Count of chunks not yet completed for a content node. Replaces full hydration in
   * pipeline guards: they only ever asked "are any chunks still pending?", and hydrating
   * every chunk (embedding vectors included) to answer it is what made the guard
   * quadratic in a document's chunk count.
   *
   * Returns a scalar, so it goes through `readScalars` (`readOne`/`readMany` map entity columns).
   */
  async countChunksInProgress(params: { id: string; nodeType: string }): Promise<number> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      aiStatus: [AiStatus.InProgress, AiStatus.Pending],
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      MATCH (content)-[:HAS_CHUNK]->(chunk:Chunk)
      WHERE chunk.aiStatus IN $aiStatus
      RETURN count(chunk) AS count
    `;

    // `readScalars` already turns the driver Integer `count()` returns into a number.
    const [count] = await this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => Number(row.count),
    });
    return count ?? 0;
  }

  /**
   * Single-winner claim on a content node's post-chunking pipeline.
   *
   * `countChunksInProgress` alone CANNOT gate finalisation. It answers "are any chunks
   * still pending?", never "has finalisation already run?", and `ChunkService.generateGraph`
   * enqueues one finalise job per chunk — so a 25-chunk document gets 25 jobs. Once the last
   * chunk lands, every remaining queued job passes a pending-count check and re-runs the whole
   * pipeline (measured 2026-08-12: summariser ran 25× on one document, 100.91 credits; ~70% of
   * that run's spend was duplicated work).
   *
   * The `SET n.finalisationClaimedAt = n.finalisationClaimedAt` is a deliberate no-op write: it
   * takes the node's write lock BEFORE the predicate is evaluated. A concurrent claimer blocks
   * there, and re-reads the committed value afterwards (Neo4j reads are read-committed, not
   * repeatable), so it sees the winner's timestamp and its `WHERE` fails. Without the lock both
   * transactions evaluate the predicate on the pre-write state and both claim.
   *
   * Re-ingestion re-arms the claim via `clearFinalisationClaim` in `ChunkService.createChunks`.
   */
  async claimContentFinalisation(params: { id: string; nodeType: string }): Promise<boolean> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      pendingStatus: [AiStatus.InProgress, AiStatus.Pending],
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "nodeType", query, searchById: true, access: PIPELINE })}
      SET nodeType.finalisationClaimedAt = nodeType.finalisationClaimedAt
      WITH nodeType
      WHERE nodeType.finalisationClaimedAt IS NULL
        AND NOT EXISTS {
          MATCH (nodeType)-[:HAS_CHUNK]->(chunk:Chunk)
          WHERE chunk.aiStatus IN $pendingStatus
        }
      SET nodeType.finalisationClaimedAt = datetime()
      RETURN nodeType.id AS id
    `;

    // `writeScalars` (not `writeOne`) because the claim must read its own outcome: `writeOne`
    // returns null without a serialiser. It runs the one statement in one managed write
    // transaction (`session.executeWrite`), so the lock the no-op SET takes is held until commit,
    // as the re-read needs. Same id-keyed, descriptor-scoped match as `countChunksInProgress`
    // above: a node of another company is never claimed.
    const rows = await this.neo4j.writeScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
    return rows.length > 0;
  }

  /**
   * Re-arms `claimContentFinalisation` for a content node whose chunks are being (re)built.
   * Called from `ChunkService.createChunks`, the single entry point every ingestion and
   * rebuild path goes through — without it a re-ingested document would keep the stale claim
   * and skip finalisation silently.
   */
  async clearFinalisationClaim(params: { id: string; nodeType: string }): Promise<void> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = { ...query.queryParams, searchValue: params.id };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "nodeType", query, searchById: true, access: PIPELINE })}
      REMOVE nodeType.finalisationClaimedAt
    `;
    await this.neo4j.writeOne(query);
  }

  /**
   * Claims the finalisation run of a content node before its `process_<type>` job is added.
   *
   * One statement: the first `SET` takes the node's write lock, then the state is checked. Of two
   * claims at the same moment (two last chunks finishing together) the second waits, reads the
   * winner's token and matches nothing. The run is free when no token is held (re-armed by
   * `clearFinalisationRun`) and no chunk of the node is still pending or in progress.
   *
   * The node is matched through its descriptor's scoping (`contentMatch`): company content of the
   * CLS company, global content whatever the company. Returns true when this caller won the claim.
   */
  async claimFinalisationRun(params: { id: string; nodeType: string; runToken: string }): Promise<boolean> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      runToken: params.runToken,
      pendingStatus: [AiStatus.InProgress, AiStatus.Pending],
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      SET content.finalisationRunLock = datetime()
      WITH content
      WHERE content.finalisationRunToken IS NULL
        AND NOT EXISTS {
          MATCH (content)-[:HAS_CHUNK]->(chunk:Chunk)
          WHERE chunk.aiStatus IN $pendingStatus
        }
      SET content.finalisationRunToken = $runToken,
        content.finalisationRunEnqueuedAt = datetime()
      REMOVE content.finalisationRunStartedAt
      RETURN content.id AS id
    `;

    const rows = await this.neo4j.writeScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
    return rows.length > 0;
  }

  /**
   * Gives a claim back when its job could not be added: only the run `runToken` names, and only
   * before a worker started it, so the node never keeps a token no job will ever end.
   */
  async releaseFinalisationRun(params: { id: string; nodeType: string; runToken: string }): Promise<void> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = { ...query.queryParams, searchValue: params.id, runToken: params.runToken };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      SET content.finalisationRunLock = datetime()
      WITH content
      WHERE content.finalisationRunToken = $runToken
        AND content.finalisationRunStartedAt IS NULL
      REMOVE content.finalisationRunToken, content.finalisationRunEnqueuedAt
    `;
    await this.neo4j.writeOne(query);
  }

  /**
   * Re-arms `claimFinalisationRun` for a content node whose chunks are being (re)built or
   * re-graphed. Any run still holding the old token is superseded: its token-checked writes
   * (`FinalisationRunCypher.guard`) match nothing from here on.
   */
  async clearFinalisationRun(params: { id: string; nodeType: string }): Promise<void> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = { ...query.queryParams, searchValue: params.id };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      SET content.finalisationRunLock = datetime()
      REMOVE content.finalisationRunToken, content.finalisationRunEnqueuedAt, content.finalisationRunStartedAt
    `;
    await this.neo4j.writeOne(query);
  }

  /**
   * Content nodes of the CLS company whose finalisation looks stuck: aiStatus still open
   * (`OPEN_FINALISATION_STATUS`: `in_progress` / `summarising`, `Pending` / `Summarising`), every
   * chunk done, and either a run token claimed before `tokenStaleBefore`, or no token at all (a job queued before run tokens existed, or a claim that
   * was never taken) with no write since `untokenedStaleBefore`. The caller decides, per node,
   * whether the run's job is really gone before closing it with `closeFinalisationRun`.
   * Only content types owned by a company (company-scoped, `"self"`, `{ via }`) are swept: a global
   * or unscoped type returns no row and runs no query.
   *
   * With no `companyId` in CLS it returns no row and runs no query: the descriptor's scoping leaves
   * company content open when no company is bound (`$companyId IS NULL`), so the sweep would select
   * the content of every company at once.
   */
  async findStaleFinalisationRuns(params: {
    nodeType: string;
    tokenStaleBefore: string;
    untokenedStaleBefore: string;
  }): Promise<{ id: string; runToken: string | null }[]> {
    const descriptor = this.contentDescriptor(params.nodeType);
    // The sweep runs once per company: content no company owns (global, internal, unscoped) would
    // be selected by every company's pass, so only company-owned content types are swept here.
    if (!this.needsCompany(descriptor)) return [];
    if (!this.clsService.get("companyId")) return [];
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = {
      ...query.queryParams,
      openStatus: OPEN_FINALISATION_STATUS,
      pendingStatus: [AiStatus.InProgress, AiStatus.Pending],
      tokenStaleBefore: params.tokenStaleBefore,
      untokenedStaleBefore: params.untokenedStaleBefore,
    };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, access: PIPELINE })}
      WHERE content.aiStatus IN $openStatus
        AND NOT EXISTS {
          MATCH (content)-[:HAS_CHUNK]->(chunk:Chunk)
          WHERE chunk.aiStatus IN $pendingStatus
        }
        AND (
          (content.finalisationRunToken IS NOT NULL AND content.finalisationRunEnqueuedAt < datetime($tokenStaleBefore))
          OR (content.finalisationRunToken IS NULL AND content.updatedAt < datetime($untokenedStaleBefore))
        )
      RETURN content.id AS id, content.finalisationRunToken AS runToken
    `;
    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => ({ id: String(row.id), runToken: row.runToken == null ? null : String(row.runToken) }),
    });
  }

  /**
   * Closes a finalisation run whose job is gone: aiStatus failed, run state removed. The failed
   * value is written in the vocabulary of the open status the node holds, the one its owner wrote:
   * `Failed` over `Pending` / `Summarising` (entity vocabulary: e.g. a Document, which maps it
   * for its broadcast), `failed` over `in_progress` / `summarising` (chunk vocabulary: e.g. Article content,
   * whose event schema accepts only lowercase). No descriptor declares a vocabulary, and the open
   * value is what the owner itself stored. One
   * lock-then-check statement that re-checks what `findStaleFinalisationRuns` selected, so a run
   * that moved on in between (completed, re-claimed, re-chunked) is left alone. `runToken: null`
   * closes only a node that still holds no token and has not been written since
   * `untokenedStaleBefore`. Returns true when the run was closed; a closed node is no longer open,
   * so a second sweep changes nothing.
   *
   * With no `companyId` in CLS it closes nothing, runs no query and returns false: the sweep that
   * calls it runs once per company, and an unbound company would let it close another company's
   * node.
   */
  async closeFinalisationRun(params: {
    id: string;
    nodeType: string;
    runToken: string | null;
    untokenedStaleBefore: string;
  }): Promise<boolean> {
    const descriptor = this.contentDescriptor(params.nodeType);
    if (!this.clsService.get("companyId")) return false;
    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      runToken: params.runToken,
      untokenedStaleBefore: params.untokenedStaleBefore,
      openStatus: OPEN_FINALISATION_STATUS,
      entityOpenStatus: OPEN_ENTITY_VOCABULARY_STATUS,
      pendingStatus: [AiStatus.InProgress, AiStatus.Pending],
      failed: AiStatus.Failed,
      entityFailed: EntityAiStatus.Failed,
    };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      SET content.finalisationRunLock = datetime()
      WITH content
      WHERE content.aiStatus IN $openStatus
        AND NOT EXISTS {
          MATCH (content)-[:HAS_CHUNK]->(chunk:Chunk)
          WHERE chunk.aiStatus IN $pendingStatus
        }
        AND (
          ($runToken IS NOT NULL AND content.finalisationRunToken = $runToken)
          OR ($runToken IS NULL AND content.finalisationRunToken IS NULL
            AND content.updatedAt < datetime($untokenedStaleBefore))
        )
      SET content.aiStatus = CASE WHEN content.aiStatus IN $entityOpenStatus THEN $entityFailed ELSE $failed END,
        content.updatedAt = datetime(),
        content.finalisationRunSweptAt = datetime()
      REMOVE content.finalisationRunToken, content.finalisationRunEnqueuedAt, content.finalisationRunStartedAt
      RETURN content.id AS id
    `;
    const rows = await this.neo4j.writeScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
    return rows.length > 0;
  }

  /**
   * Rolls a chunk-level credit deferral up to the owning content node (spec §3.2), so the backlog
   * lists it even when the debounce gate passed but credits ran out mid-fan-out: aiStatus "waiting
   * for credits" and `creditsDeferredAt`.
   *
   * The value is written in the vocabulary of the status the owner holds, the way
   * `closeFinalisationRun` picks its failed value: `pending_credits` (`AiStatus.PendingCredits`)
   * over a chunk-vocabulary status (chunk-vocabulary content types, HowTo, HandbookPage), `PendingCredits`
   * (`EntityAiStatus.PendingCredits`) over anything else, entity vocabulary or no status at all
   * (e.g. a Document or an app's knowledge-graph entities: the value their backlogs scan for).
   *
   * The node is matched through its descriptor's scoping (`contentMatch`, pipeline access), so no
   * company predicate is written here. `nodeType` is the job's `contentType`: a label, nodeName or
   * JSON:API type, resolved through the model registry. A type with no registered model or no
   * descriptor writes nothing and returns false (the chunk keeps its own marker), as does a node
   * the scoping does not admit. Returns true when the owner was marked.
   *
   * Throws, like every other pipeline write of this repository (`contentMatch`), for a
   * company-scoped, `"self"` or `{ via }` type on a database configured with
   * `bindRequestContext: false`: its company cannot be scoped there. The caller
   * (`ChunkService.deferChunkForCredits`) does not catch it; `createChunk` throws the same way, so
   * such content never gets a chunk to defer.
   */
  async markOwnerPendingCredits(params: { id: string; nodeType: string }): Promise<boolean> {
    const model = modelRegistry.resolveModel(params.nodeType);
    const descriptor = model ? this.labelDescriptor(model.labelName) : undefined;
    if (!descriptor) return false;

    const query = this.neo4j.initQuery({ serialiser: descriptor.model });
    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      chunkVocabularyStatus: CHUNK_VOCABULARY_STATUS,
      pendingCredits: AiStatus.PendingCredits,
      entityPendingCredits: EntityAiStatus.PendingCredits,
    };
    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      SET content.aiStatus = CASE WHEN content.aiStatus IN $chunkVocabularyStatus THEN $pendingCredits ELSE $entityPendingCredits END,
        content.creditsDeferredAt = datetime()
      RETURN content.id AS id
    `;
    const rows = await this.neo4j.writeScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => String(row.id),
    });
    return rows.length > 0;
  }

  async getChunksInProgress(params: { id: string; nodeType: string }): Promise<Chunk[]> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      aiStatus: [AiStatus.InProgress, AiStatus.Pending],
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "content", query, searchById: true, access: PIPELINE })}
      MATCH (content)-[:HAS_CHUNK]->(chunk:Chunk)
      WHERE chunk.aiStatus IN $aiStatus
      RETURN chunk
    `;

    return this.neo4j.readMany(query);
  }

  async createNextRelationship(params: { chunkId: string; nextChunkId: string }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      chunkId: params.chunkId,
      nextChunkId: params.nextChunkId,
    };

    query.query = `
      MATCH (chunk:Chunk {id: $chunkId, userId: $userId}), (next:Chunk {id: $nextChunkId, userId: $userId})
      MERGE (chunk)-[:NEXT]->(next)
    `;

    await this.neo4j.writeOne(query);
  }

  async deleteChunks(params: { chunkIds: string[] }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      chunkIds: params.chunkIds,
    };

    query.query = `
      MATCH (chunk: Chunk)
      WHERE chunk.id IN $chunkIds
      DETACH DELETE chunk
    `;

    await this.neo4j.writeOne(query);
  }

  async deleteDisconnectedChunks(): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.query = `
      MATCH (chunk:Chunk)
      WHERE NOT (chunk)<-[:HAS_CHUNK]-()
      DETACH DELETE chunk
    `;

    await this.neo4j.writeOne(query);
  }

  async deleteChunksByNodeType(params: { id: string; nodeType: string }): Promise<void> {
    const descriptor = this.contentDescriptor(params.nodeType);
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "nodeType", query, searchById: true, access: PIPELINE })}
      MATCH (nodeType)-[:HAS_CHUNK]->(chunk:Chunk)
      DETACH DELETE chunk
    `;

    await this.neo4j.writeOne(query);
  }

  async findChunkNeighbors(params: {
    chunkIds: string[];
    window: number;
  }): Promise<{ chunkId: string; before: string[]; after: string[] }[]> {
    if (params.chunkIds.length === 0) return [];
    const query = this.neo4j.initQuery({ serialiser: ChunkDescriptor.model });
    query.queryParams = { ...query.queryParams, chunkIds: params.chunkIds };

    // Neo4j will not take a parameter as a variable-length bound, so the window
    // is clamped to a small integer and interpolated. It is never user input —
    // the only caller passes the NEIGHBOR_WINDOW constant — and Number() plus
    // the clamp make injection impossible.
    const window = Math.max(1, Math.min(5, Math.trunc(Number(params.window) || 1)));

    query.query = `
      UNWIND $chunkIds AS cid
      MATCH (c:Chunk {id: cid})
      OPTIONAL MATCH pBefore = (b:Chunk)-[:NEXT*1..${window}]->(c)
      WITH cid, c, b, length(pBefore) AS beforeDist ORDER BY beforeDist ASC
      WITH cid, c, [x IN collect(b) WHERE x IS NOT NULL][0..${window}] AS befores
      OPTIONAL MATCH pAfter = (c)-[:NEXT*1..${window}]->(a:Chunk)
      WITH cid, befores, a, length(pAfter) AS afterDist ORDER BY afterDist ASC
      WITH cid, befores, [x IN collect(a) WHERE x IS NOT NULL][0..${window}] AS afters
      RETURN cid AS chunkId, [x IN befores | x.content] AS before, [x IN afters | x.content] AS after
    `;
    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => ({
        chunkId: String(row.chunkId),
        before: this.contentList(row.before),
        after: this.contentList(row.after),
      }),
    });
  }

  /** A `collect`ed list of chunk contents from a scalar row: its strings, in order; anything else is []. */
  private contentList(value: Neo4jScalarRow[string]): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is string => typeof entry === "string");
  }

  async findChunkByContentIdAndType(params: { id: string; type: string }): Promise<Chunk[]> {
    const descriptor = this.contentDescriptor(params.type);
    const query = this.neo4j.initQuery({ fetchAll: true, serialiser: ChunkDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
    };

    query.query += `
      ${this.contentMatch({ descriptor, alias: "node", query, searchById: true, access: PIPELINE })}
      MATCH (node)-[:HAS_CHUNK]->(chunk:Chunk)
      RETURN chunk
    `;

    return this.neo4j.readMany(query);
  }
}

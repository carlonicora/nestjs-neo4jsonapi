import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { EmbedderService } from "../../../core/llm/services/embedder.service";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { buildEmbedderAttribution } from "../../common/usage-attribution";
import { CatalogEntity } from "../interfaces/graph.catalog.interface";
import { GraphIndexManager } from "./graph.index.manager";
import { GraphCatalogService } from "./graph.catalog.service";
import { ScopeGuard } from "./scope.guard";
import { buildFulltextTerm, escapeLuceneTerm } from "../../../core/neo4j/helpers/build-fulltext-term";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import {
  ExternalEntitySource,
  isExternalEntitySource,
  isExternalSourceUnavailableError,
} from "../../../common/interfaces/external.entity.source.interface";

export const GRAPH_EXACT_MAX_RESULTS = 10;
export const GRAPH_FUZZY_MAX_RESULTS = 10;
export const GRAPH_SEMANTIC_MAX_RESULTS = 5;
export const GRAPH_RESOLVE_MAX_RESULTS = 10;
export const GRAPH_SEMANTIC_MIN_SCORE = 0.6;
const GRAPH_VECTOR_OVERFETCH = 50;
/**
 * Up to this many company/scope nodes of one label, the semantic tier ranks
 * them by exact cosine (no recall cliff). Above it, it falls back to the
 * vector-index over-fetch, which ranks globally and filters afterwards.
 */
export const GRAPH_EXACT_SCAN_MAX_SCOPED_NODES = 5000;

/**
 * `exact`: the top candidate's summary (or id) equals the text, or an external
 * source matched the text as an identifier (`RankedCandidate.exact`). `substring`,
 * `fuzzy`, `semantic`: the tier that produced the candidates. `none`: nothing.
 */
export type MatchMode = "exact" | "substring" | "fuzzy" | "semantic" | "none";

export interface RunSearchParams {
  entity: CatalogEntity;
  text: string;
  companyId: string;
  limit: number;
  /** Id of the scope-root node the run is confined to. Absent = unscoped. */
  scopeId?: string;
  /** JSON:API type of the scope root, e.g. "campaigns". Present iff scopeId is. */
  scopeType?: string;
}

export interface RankedCandidate {
  type: string;
  id: string;
  summary: string;
  score: number;
  /** Set by an external source that matched the text as an identifier. */
  exact?: boolean;
  /** Identity ties are judged on, when the summary is a richer label. */
  key?: string;
}

export interface ResolveEntityParams {
  text: string;
  companyId: string;
  userModuleIds: string[];
  /** Id of the scope-root node the run is confined to. Absent = unscoped. */
  scopeId?: string;
  /** JSON:API type of the scope root, e.g. "campaigns". Present iff scopeId is. */
  scopeType?: string;
  /**
   * Catalog type names to search. When omitted, every visible type except the
   * personal ones (`chat.personal`) is searched. A listed personal type is
   * searched. A name that is not a visible type is a validation error.
   */
  types?: string[];
}

/** findNamedInText: shortest record name matched (shorter names are too often ordinary words). */
export const NAMED_IN_TEXT_MIN_LENGTH = 3;
/** findNamedInText: most records returned per type. */
export const NAMED_IN_TEXT_MAX_PER_TYPE = 50;

/** The sentence that accompanies `excludedTypes` on a resolve_entity reply. */
export const EXCLUDED_TYPES_NOTE = "Personal communication types were not searched: pass types to include them.";

export interface ResolveEntityResult {
  matchMode: MatchMode;
  items: RankedCandidate[];
  /**
   * When the merged candidate list satisfies a deterministic disambiguation
   * rule (literal-summary match, or score-margin dominance), surface a short
   * actionable hint here. The graph node prompt instructs the LLM to follow
   * this when present, since LLMs apply rules in the tool result more
   * reliably than rules they have to re-derive from the system prompt.
   */
  recommendation?: string;
  /**
   * Present when another candidate shares items[0]'s summary (e.g. a civil and
   * a criminal judgement both named 14345/2024). No recommendation is given
   * then; this hint tells the caller which fields tell them apart.
   */
  disambiguation?: string;
  /** Personal types skipped because the call did not list them in `types`. Absent when none was skipped. */
  excludedTypes?: string[];
  /** {@link EXCLUDED_TYPES_NOTE}, present with `excludedTypes`. */
  excludedTypesNote?: string;
  /**
   * External types whose source did not answer (ExternalSourceUnavailableError):
   * they were not searched, so an empty or partial result says nothing about
   * them. Absent when every type answered.
   */
  unavailableTypes?: Array<{ type: string; code: string; message: string }>;
}

const normaliseSummary = (value: string): string => value.trim().toLowerCase();

/** The identity a tie is judged on: the candidate's `key` when set, its summary otherwise (case-insensitive). */
const tieIdentity = (item: RankedCandidate): string => normaliseSummary(item.key ?? item.summary);

/** True when a candidate other than items[0] has the same identity (`key ?? summary`, case-insensitive). */
function hasSummaryTie(items: RankedCandidate[]): boolean {
  if (items.length < 2) return false;
  const top = tieIdentity(items[0]);
  return items.slice(1).some((item) => tieIdentity(item) === top);
}

/**
 * When two or more candidates share items[0]'s identity (`key ?? summary`),
 * returns the hint that names the distinguishing fields; `undefined` otherwise.
 */
export function buildResolveDisambiguation(items: RankedCandidate[]): string | undefined {
  if (!hasSummaryTie(items)) return undefined;
  return `Two or more candidates share the summary "${items[0].key ?? items[0].summary}". Ask the user for court, sezione or type, or call search_entities with those filters.`;
}

/**
 * Divides every score in a bucket by the bucket's best score, so Lucene scores
 * (unbounded) and external rank scores ((0, 1]) compete on equal terms once
 * merged. An empty bucket, or one whose best score is not positive, is left as is.
 */
function normaliseBucket(bucket: RankedCandidate[]): RankedCandidate[] {
  const max = bucket.reduce((best, candidate) => Math.max(best, candidate.score), 0);
  if (!(max > 0)) return bucket;
  return bucket.map((candidate) => ({ ...candidate, score: candidate.score / max }));
}

/**
 * Decide whether the merged candidate list satisfies a deterministic
 * disambiguation rule worth surfacing to the LLM. Returns the recommendation
 * text or `undefined` when the candidates are genuinely ambiguous.
 *
 * Never recommends when another candidate shares items[0]'s identity
 * (`key ?? summary`, see `buildResolveDisambiguation`).
 *
 * Two rules, in priority order:
 *   1. Literal-summary match: items[0].summary equals the user's literal
 *      phrase (case-insensitive). Holds even with a smaller margin because
 *      the name match is unambiguous on its own. An external candidate that
 *      matched the text as an identifier (`exact`) counts the same way.
 *   2. Score-margin dominance: items[0] beats items[1] by ≥ 0.15 on
 *      exact/fuzzy tiers, ≥ 0.08 on semantic.
 */
export function buildResolveRecommendation(
  items: RankedCandidate[],
  userText: string,
  matchMode: MatchMode,
): string | undefined {
  if (items.length === 0) return undefined;
  if (hasSummaryTie(items)) return undefined;
  const top = items[0];
  const next = items[1];
  const margin = next ? top.score - next.score : Number.POSITIVE_INFINITY;
  const literalMatch = top.summary.trim().toLowerCase() === userText.trim().toLowerCase();
  const dominantMargin = margin >= (matchMode === "semantic" ? 0.08 : 0.15);

  if (literalMatch && (items.length === 1 || dominantMargin)) {
    return `Use items[0] (id=${top.id}, type=${top.type}): its summary equals the user's literal phrase and dominates by score margin. Do not ask the user to disambiguate.`;
  }
  if (top.exact && (items.length === 1 || dominantMargin)) {
    return `Use items[0] (id=${top.id}, type=${top.type}): it matches the user's text as an identifier and no other candidate shares it. Do not ask the user to disambiguate.`;
  }
  if (dominantMargin) {
    return `Use items[0] (id=${top.id}, type=${top.type}): it dominates the next candidate by the documented score margin (${margin.toFixed(2)}).`;
  }
  return undefined;
}

/** Internal shape returned by tier primitives; has everything resolveEntity needs. */
interface InternalTierItem {
  id: string;
  score: number;
  properties: Record<string, unknown>;
}

@Injectable()
export class GraphSearchService {
  private readonly logger = new Logger(GraphSearchService.name);

  // Cached at first use, holds the names of fulltext + vector indexes that
  // actually exist in Neo4j. Pre-checking this set lets us skip the
  // `db.index.fulltext.queryNodes` call entirely for indexes the bootstrap
  // didn't create (silencing the ERROR + WARN spam at source). Stored as a
  // promise to deduplicate concurrent first-time lookups (resolveEntity fans
  // out tier queries via Promise.all).
  private existingIndexesPromise: Promise<Set<string>> | null = null;

  constructor(
    private readonly neo4j: Neo4jService,
    private readonly embedder: EmbedderService,
    private readonly indexNames: GraphIndexManager,
    private readonly catalog: GraphCatalogService,
    // ScopeGuard is deliberately the LAST constructor parameter so existing
    // positional call sites keep working. It is only consulted for a scoped
    // run (scopeId + scopeType present).
    private readonly scopeGuard: ScopeGuard,
    /**
     * Supplies each type's service for two things: an `ExternalEntitySource`
     * name lookup, and the record-level access check every app-database
     * candidate must pass (`findRecordById`). Optional in the TYPE signature
     * only, after ScopeGuard for the same positional reason; Nest resolves it
     * (CoreModule exports it globally). Without it no external type is
     * searched and every app-database candidate is dropped (fail closed).
     */
    private readonly registry?: EntityServiceRegistry,
  ) {}

  /**
   * Scope predicate for a tier query, or null when the run is unscoped.
   * The clause NARROWS the existing company predicate; it never replaces it.
   */
  private scopeClauseFor(params: RunSearchParams): { cypher: string; params: Record<string, unknown> } | null {
    if (!params.scopeId || !params.scopeType) return null;
    return this.scopeGuard.buildMatchClause({
      entity: params.entity,
      ctx: {
        companyId: params.companyId,
        userId: "",
        userModuleIds: [],
        scopeId: params.scopeId,
        scopeType: params.scopeType,
      },
      nodeAlias: "node",
    });
  }

  private getExistingIndexes(): Promise<Set<string>> {
    if (this.existingIndexesPromise) return this.existingIndexesPromise;
    this.existingIndexesPromise = (async () => {
      try {
        const result = await this.neo4j.read(
          `SHOW INDEXES YIELD name, type WHERE type IN ["FULLTEXT", "VECTOR"] RETURN name`,
        );
        return new Set<string>(((result as any).records ?? []).map((r: any) => r.get("name")));
      } catch {
        // If SHOW INDEXES itself fails (older Neo4j, permissions, mocked tests
        // that don't expect it), return an empty set. Downstream gating uses
        // `size > 0 && !has(name)` so an empty set means "do not gate" — the
        // tier query proceeds and any error is handled by runTierForEntitySafe.
        return new Set<string>();
      }
    })();
    return this.existingIndexesPromise;
  }

  /**
   * Throws `BadRequestException` (MCP `validation_failed`) when `types` names a
   * type the user cannot see: a misspelt type must never silently search nothing.
   */
  async resolveEntity(params: ResolveEntityParams): Promise<ResolveEntityResult> {
    const visible = this.catalog.getAllChatEnabledEntities().filter((e) => params.userModuleIds.includes(e.moduleId));

    const listed = params.types?.length ? params.types : undefined;
    if (listed) {
      const visibleTypes = visible.map((e) => e.type);
      const unknown = listed.find((type) => !visibleTypes.includes(type));
      if (unknown !== undefined) {
        throw new BadRequestException(`Unknown type "${unknown}". Visible types: [${visibleTypes.join(", ")}].`);
      }
    }

    // Fail closed: in a scoped run, a type that cannot be chained to the run's
    // scope root is unreachable, so it never fans out a tier query at all.
    // Leaving it in would surface candidates from other scope roots.
    // A `scopeShared` type is reference data, visible in every scoped run.
    const inScope =
      params.scopeId && params.scopeType
        ? visible.filter((e) => e.scope?.rootType === params.scopeType || e.scopeShared)
        : visible;

    // A listed type the scope filter dropped is a client error, not an empty
    // result: the caller asked for it by name and must learn it was not searched.
    if (listed) {
      const inScopeTypes = inScope.map((e) => e.type);
      const outOfScope = listed.find((type) => !inScopeTypes.includes(type));
      if (outOfScope !== undefined) {
        throw new BadRequestException(
          `Type "${outOfScope}" is not reachable in the current scope (${params.scopeType}). Types reachable here: [${inScopeTypes.join(", ")}].`,
        );
      }
    }

    // Listed types: exactly those. Otherwise every type but the personal ones,
    // which are named on the reply so the caller knows what was not searched.
    const excludedTypes = listed ? [] : inScope.filter((e) => e.personal).map((e) => e.type);
    const entities = listed ? inScope.filter((e) => listed.includes(e.type)) : inScope.filter((e) => !e.personal);
    const exclusion: Pick<ResolveEntityResult, "excludedTypes" | "excludedTypesNote"> = excludedTypes.length
      ? { excludedTypes, excludedTypesNote: EXCLUDED_TYPES_NOTE }
      : {};

    if (!entities.length) {
      return { matchMode: "none", items: [], ...exclusion };
    }

    const tiers: Array<["substring" | "fuzzy" | "semantic", MatchMode]> = [
      ["substring", "substring"],
      ["fuzzy", "fuzzy"],
      ["semantic", "semantic"],
    ];

    // A type whose records live outside the app database supplies its own name
    // lookup. It replaces that type's app-DB tiers and runs with the first tier.
    const externalByType = new Map<string, ExternalEntitySource>();
    for (const entity of entities) {
      const service = this.registry?.get(entity.type);
      if (isExternalEntitySource(service)) externalByType.set(entity.type, service);
    }
    const entityByType = new Map(entities.map((entity) => [entity.type, entity]));
    const unavailable: NonNullable<ResolveEntityResult["unavailableTypes"]> = [];
    const unavailability = (): Pick<ResolveEntityResult, "unavailableTypes"> =>
      unavailable.length ? { unavailableTypes: unavailable } : {};

    for (const [tier, label] of tiers) {
      const buckets = await Promise.all(
        entities.map((e) => {
          const external = externalByType.get(e.type);
          if (!external) return this.runTierForEntitySafe(e, params, tier);
          return tier === "substring"
            ? this.runExternalForEntitySafe(e, external, params, unavailable)
            : Promise.resolve([]);
        }),
      );
      // One bucket per type: normalise within the type, then merge. Sort is
      // stable, so equal normalised scores keep catalog order.
      const merged: RankedCandidate[] = buckets.map(normaliseBucket).flat();
      if (!merged.length) continue;
      merged.sort((a, b) => b.score - a.score);
      const items = await this.keepAccessible({ candidates: merged, params, externalByType, entityByType });
      if (items.length) {
        const text = normaliseSummary(params.text);
        const literal =
          items[0].exact === true ||
          normaliseSummary(items[0].summary) === text ||
          items[0].id.trim().toLowerCase() === text;
        const matchMode: MatchMode = literal ? "exact" : label;
        const recommendation = buildResolveRecommendation(items, params.text, matchMode);
        const disambiguation = buildResolveDisambiguation(items);
        return {
          matchMode,
          items,
          ...(recommendation ? { recommendation } : {}),
          ...(disambiguation ? { disambiguation } : {}),
          ...exclusion,
          ...unavailability(),
        };
      }
    }

    return { matchMode: "none", items: [], ...exclusion, ...unavailability() };
  }

  /**
   * Walks the score-ordered candidates and keeps those the user may see, until
   * GRAPH_RESOLVE_MAX_RESULTS are kept:
   *  - an app-database candidate is kept only when its type's service reads it
   *    back (`findRecordById`), so the repository's record-level access rules
   *    apply to the name lookup exactly as they apply to read_entity. A type
   *    with no registered service is dropped;
   *  - an external candidate is global reference data: no record-level check;
   *  - in a scoped run, a candidate with no Cypher scope clause (an external
   *    candidate, or any `viaService` type) is kept only when `ScopeGuard.filter`
   *    keeps it.
   * Candidates are checked in windows, in parallel within a window, so order is
   * preserved without one sequential read per candidate.
   */
  /**
   * Records whose exact `name` (case-sensitive, at least NAMED_IN_TEXT_MIN_LENGTH
   * characters) appears somewhere in `text`, across the visible, in-scope,
   * non-personal app-database types that have a `name` field. Used by the
   * operator's plain-name link safety net: one query per type, no index and no
   * embedding. Every hit passes the same access check as a resolve_entity
   * candidate. Whole-word matching is the caller's job.
   */
  async findNamedInText(params: {
    text: string;
    companyId: string;
    userModuleIds: string[];
    scopeId?: string;
    scopeType?: string;
  }): Promise<Array<{ type: string; id: string; name: string }>> {
    if (params.text.trim().length < NAMED_IN_TEXT_MIN_LENGTH) return [];
    const visible = this.catalog.getAllChatEnabledEntities().filter((e) => params.userModuleIds.includes(e.moduleId));
    const scoped = !!params.scopeId && !!params.scopeType;
    const entities = visible
      .filter((e) => !scoped || e.scope?.rootType === params.scopeType || e.scopeShared)
      .filter((e) => !e.personal && e.fields.some((field) => field.name === "name"))
      .filter((e) => !isExternalEntitySource(this.registry?.get(e.type)));
    const resolveParams: ResolveEntityParams = { ...params };

    const perType = await Promise.all(
      entities.map(async (entity) => {
        try {
          const scopeClause = this.scopeClauseFor({
            entity,
            text: params.text,
            companyId: params.companyId,
            limit: NAMED_IN_TEXT_MAX_PER_TYPE,
            scopeId: params.scopeId,
            scopeType: params.scopeType,
          });
          const result = await this.neo4j.read(
            `
            MATCH (node:${entity.labelName})-[:BELONGS_TO]->(:Company { id: $companyId })
            WHERE node.name IS NOT NULL AND size(node.name) >= $minLength AND $text CONTAINS node.name
              ${scopeClause?.cypher ?? ""}
            RETURN node.id AS id, node.name AS name
            LIMIT toInteger($limit)
            `,
            {
              companyId: params.companyId,
              text: params.text,
              minLength: NAMED_IN_TEXT_MIN_LENGTH,
              limit: NAMED_IN_TEXT_MAX_PER_TYPE,
              ...(scopeClause?.params ?? {}),
            },
          );
          const rows: Array<{ type: string; id: string; name: string }> = ((result as any).records ?? []).map(
            (r: any) => ({ type: entity.type, id: r.get("id"), name: r.get("name") }),
          );
          const verdicts = await Promise.all(
            rows.map((row) =>
              this.isCandidateVisible({
                candidate: { type: row.type, id: row.id, summary: row.name, score: 1 },
                params: resolveParams,
                external: false,
                entity,
              }),
            ),
          );
          return rows.filter((_, index) => verdicts[index]);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.warn(`findNamedInText: type=${entity.type} threw: ${message}`);
          return [];
        }
      }),
    );
    return perType.flat();
  }

  private async keepAccessible(params: {
    candidates: RankedCandidate[];
    params: ResolveEntityParams;
    externalByType: Map<string, ExternalEntitySource>;
    entityByType: Map<string, CatalogEntity>;
  }): Promise<RankedCandidate[]> {
    const kept: RankedCandidate[] = [];
    let cursor = 0;
    while (kept.length < GRAPH_RESOLVE_MAX_RESULTS && cursor < params.candidates.length) {
      const window = params.candidates.slice(cursor, cursor + (GRAPH_RESOLVE_MAX_RESULTS - kept.length));
      cursor += window.length;
      const verdicts = await Promise.all(
        window.map((candidate) =>
          this.isCandidateVisible({
            candidate,
            params: params.params,
            external: params.externalByType.has(candidate.type),
            entity: params.entityByType.get(candidate.type),
          }),
        ),
      );
      window.forEach((candidate, index) => {
        if (verdicts[index] && kept.length < GRAPH_RESOLVE_MAX_RESULTS) kept.push(candidate);
      });
    }
    return kept;
  }

  private async isCandidateVisible(params: {
    candidate: RankedCandidate;
    params: ResolveEntityParams;
    external: boolean;
    entity: CatalogEntity | undefined;
  }): Promise<boolean> {
    const { candidate } = params;
    try {
      if (!params.external) {
        const service = this.registry?.get(candidate.type);
        if (!service) return false;
        const record = await service.findRecordById({ id: candidate.id });
        if (!record) return false;
      }

      const scoped = !!params.params.scopeId && !!params.params.scopeType;
      const needsScopeFilter = params.external || !!params.entity?.scope?.viaService;
      if (!scoped || !needsScopeFilter) return true;
      if (!this.scopeGuard) return false;
      const inScope = await this.scopeGuard.filter({
        type: candidate.type,
        records: [{ id: candidate.id }],
        ctx: {
          companyId: params.params.companyId,
          userId: "",
          userModuleIds: params.params.userModuleIds,
          scopeId: params.params.scopeId,
          scopeType: params.params.scopeType,
        },
      });
      return inScope.length === 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`resolveEntity: access check type=${candidate.type} id=${candidate.id} threw: ${message}`);
      return false;
    }
  }

  /**
   * `ExternalEntitySource.resolveByText` for one type; errors drop the type, never
   * the lookup. A source that did not answer is also pushed to `unavailable`.
   */
  private async runExternalForEntitySafe(
    entity: CatalogEntity,
    source: ExternalEntitySource,
    params: ResolveEntityParams,
    unavailable: NonNullable<ResolveEntityResult["unavailableTypes"]>,
  ): Promise<RankedCandidate[]> {
    try {
      const candidates = await source.resolveByText({ text: params.text, limit: GRAPH_EXACT_MAX_RESULTS });
      this.logger.debug(`resolve_entity external type=${entity.type} items=${candidates.length}`);
      return candidates.map((candidate) => ({
        type: entity.type,
        id: candidate.id,
        summary: candidate.name || candidate.id,
        score: candidate.score,
        ...(candidate.exact ? { exact: true } : {}),
        ...(candidate.key ? { key: candidate.key } : {}),
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`resolveEntity: external type=${entity.type} threw: ${message}`);
      if (isExternalSourceUnavailableError(err)) {
        unavailable.push({ type: entity.type, code: err.code, message: err.message });
      }
      return [];
    }
  }

  private async runTierForEntitySafe(
    entity: CatalogEntity,
    params: ResolveEntityParams,
    tier: "substring" | "fuzzy" | "semantic",
  ): Promise<RankedCandidate[]> {
    try {
      const runParams: RunSearchParams = {
        entity,
        text: params.text,
        companyId: params.companyId,
        limit:
          tier === "semantic"
            ? GRAPH_SEMANTIC_MAX_RESULTS
            : tier === "fuzzy"
              ? GRAPH_FUZZY_MAX_RESULTS
              : GRAPH_EXACT_MAX_RESULTS,
        scopeId: params.scopeId,
        scopeType: params.scopeType,
      };
      const inner = tier === "semantic" ? await this.tierSemantic(runParams) : await this.tierFulltext(runParams, tier);

      // Per-tier diagnostic so a future dump can distinguish "fulltext index
      // missing" from "lucene parse failure" from "genuine zero hits". Today
      // these were silently merged into a single matchMode=none response.
      const indexName =
        tier === "semantic"
          ? this.indexNames.vectorIndexName(entity.labelName)
          : this.indexNames.fulltextIndexName(entity.labelName);
      const existing = await this.getExistingIndexes();
      const indexExists = existing.size === 0 || existing.has(indexName);
      this.logger.debug(
        `resolve_entity tier=${tier} type=${entity.type} indexExists=${indexExists} items=${inner.items.length}`,
      );

      return inner.items.map((i) => ({
        type: entity.type,
        id: i.id,
        summary: this.projectSummary(entity, i.properties, i.id),
        score: i.score,
      }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Missing fulltext / vector index for an entity type the manager bootstrap
      // didn't create one for: silently skip this tier for this type. The whole
      // Neo4j stack trace was being printed at ERROR level for every resolve_entity
      // call — pure noise. Real failures (other Neo4j errors, network, etc.) still
      // log at WARN as before.
      if (/There is no such fulltext schema index|There is no such vector schema index/i.test(message)) {
        return [];
      }
      this.logger.warn(`resolveEntity: tier=${tier} type=${entity.type} threw: ${message}`);
      return [];
    }
  }

  private projectSummary(
    entity: { summary?: (d: any) => string },
    properties: Record<string, unknown>,
    id: string,
  ): string {
    if (entity.summary) {
      try {
        return entity.summary(properties);
      } catch {
        /* fall through */
      }
    }
    const name = (properties as any).name;
    if (typeof name === "string" && name.length) return name;
    return id;
  }

  private async tierFulltext(
    params: RunSearchParams,
    mode: "substring" | "fuzzy",
  ): Promise<{ matchMode: MatchMode; items: InternalTierItem[] }> {
    const indexName = this.indexNames.fulltextIndexName(params.entity.labelName);
    const existing = await this.getExistingIndexes();
    if (existing.size > 0 && !existing.has(indexName)) {
      return { matchMode: mode, items: [] };
    }
    // Substring: one contains-wildcard per token, because the analyser splits a
    // code like "OPP-FABYA-2026-0006" into tokens and one wildcard over the whole
    // text matches none of them (see buildFulltextTerm). Fuzzy keeps the escaped term.
    const term =
      mode === "substring" ? buildFulltextTerm(params.text) : `${escapeLuceneTerm(params.text).toLowerCase()}~`;
    const max = mode === "substring" ? GRAPH_EXACT_MAX_RESULTS : GRAPH_FUZZY_MAX_RESULTS;

    // Scope narrows the company predicate — it is appended to it, never a
    // replacement. Every value stays parameterised.
    const scopeClause = this.scopeClauseFor(params);

    const result = await this.neo4j.read(
      `
      CALL db.index.fulltext.queryNodes($indexName, $term)
      YIELD node, score
      WHERE (node)-[:BELONGS_TO]->(:Company { id: $companyId })
        ${scopeClause?.cypher ?? ""}
      RETURN node.id AS id, properties(node) AS properties, score
      ORDER BY score DESC
      LIMIT toInteger($limit)
      `,
      {
        indexName,
        term,
        companyId: params.companyId,
        limit: Math.min(params.limit, max),
        ...(scopeClause?.params ?? {}),
      },
    );

    const items: InternalTierItem[] = (result as any).records.map((r: any) => ({
      id: r.get("id"),
      score: r.get("score"),
      properties: r.get("properties") ?? {},
    }));
    return { matchMode: mode, items };
  }

  private async tierSemantic(params: RunSearchParams): Promise<{ matchMode: MatchMode; items: InternalTierItem[] }> {
    const indexName = this.indexNames.vectorIndexName(params.entity.labelName);
    const existing = await this.getExistingIndexes();
    if (existing.size > 0 && !existing.has(indexName)) {
      return { matchMode: "semantic", items: [] };
    }
    // Query-time embedding: billed to the run's SCOPE ROOT, which `runSearch`
    // already carries. `scopeType` is a JSON:API type ("campaigns") and the
    // `USED_FOR` edge is matched on the label ("Campaign"), so it goes through
    // the registry. An unscoped run has no honest entity to name, and
    // `persistUsage` then records nothing.
    const queryEmbedding = await this.embedder.vectoriseText({
      text: params.text,
      attribution: buildEmbedderAttribution({ entityId: params.scopeId, entityIdentifier: params.scopeType }),
    });

    // Scope narrows the company predicate — it is appended to it, never a
    // replacement. Every value stays parameterised.
    const scopeClause = this.scopeClauseFor(params);

    // The label is interpolated from the catalog entity, exactly as the index
    // name is; every value stays parameterised.
    const scopedMatch = `
      MATCH (node:\`${params.entity.labelName}\`)
      WHERE (node)-[:BELONGS_TO]->(:Company { id: $companyId })
        AND node.name_embedding IS NOT NULL
        ${scopeClause?.cypher ?? ""}
    `;

    // How large is the company's (and scope's) set? The vector index ranks
    // ALL companies first and filters afterwards, so identical content in
    // other companies can push this company's matches out of the candidates.
    // Small sets are ranked by exact cosine; the index only above the threshold.
    const countResult = await this.neo4j.read(
      `
      ${scopedMatch}
      RETURN count(node) AS scopedCount
      `,
      { companyId: params.companyId, ...(scopeClause?.params ?? {}) },
    );
    const scopedCount = Number((countResult as any)?.records?.[0]?.get("scopedCount") ?? 0);
    if (scopedCount === 0) return { matchMode: "none", items: [] };

    const limit = Math.min(params.limit, GRAPH_SEMANTIC_MAX_RESULTS);

    const result =
      scopedCount <= GRAPH_EXACT_SCAN_MAX_SCOPED_NODES
        ? await this.neo4j.read(
            `
      ${scopedMatch}
      WITH node, vector.similarity.cosine(node.name_embedding, $queryEmbedding) AS score
      WHERE score >= $minScore
      RETURN node.id AS id, properties(node) AS properties, score
      ORDER BY score DESC
      LIMIT toInteger($limit)
      `,
            {
              queryEmbedding,
              companyId: params.companyId,
              minScore: GRAPH_SEMANTIC_MIN_SCORE,
              limit,
              ...(scopeClause?.params ?? {}),
            },
          )
        : await this.neo4j.read(
            `
      CALL db.index.vector.queryNodes($indexName, toInteger($overFetch), $queryEmbedding)
      YIELD node, score
      WHERE (node)-[:BELONGS_TO]->(:Company { id: $companyId })
        AND score >= $minScore
        ${scopeClause?.cypher ?? ""}
      RETURN node.id AS id, properties(node) AS properties, score
      ORDER BY score DESC
      LIMIT toInteger($limit)
      `,
            {
              indexName,
              overFetch: GRAPH_VECTOR_OVERFETCH,
              queryEmbedding,
              companyId: params.companyId,
              minScore: GRAPH_SEMANTIC_MIN_SCORE,
              limit,
              ...(scopeClause?.params ?? {}),
            },
          );

    const items: InternalTierItem[] = (result as any).records.map((r: any) => ({
      id: r.get("id"),
      score: r.get("score"),
      properties: r.get("properties") ?? {},
    }));

    return { matchMode: items.length ? "semantic" : "none", items };
  }
}

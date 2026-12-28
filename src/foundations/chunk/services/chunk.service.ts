import { Document } from "@langchain/core/documents";
import { getQueueToken } from "@nestjs/bullmq";
import { Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import { Queue } from "bullmq";
import { randomUUID } from "crypto";
import { ClsService } from "nestjs-cls";
import { buildEmbedderAttribution } from "../../../agents/common/usage-attribution";
import { GraphCreatorService } from "../../../agents/graph.creator/services/graph.creator.service";
import { AiStatus } from "../../../common/enums/ai.status";
import { ChunkAnalysisInterface } from "../../../common/interfaces/agents/graph.creator.interface";
import { contentReadRuleRegistry } from "../../../common/registries/content-read-rule.registry";
import { modelRegistry } from "../../../common/registries/registry";
import { QueueId } from "../../../config/enums/queue.id";
import { BaseConfigInterface } from "../../../config/interfaces/base.config.interface";
import { ConfigEmbeddingContextInterface } from "../../../config/interfaces/config.embedding.context.interface";
import { ConfigJobNamesInterface } from "../../../config/interfaces/config.job.names.interface";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { TracingService } from "../../../core/tracing/services/tracing.service";
import { AtomicFactService } from "../../atomicfact/services/atomicfact.service";
import { Chunk, ChunkDescriptor } from "../../chunk/entities/chunk.entity";
import { ChunkRepository } from "../../chunk/repositories/chunk.repository";
import {
  buildEmbeddingContext,
  DEFAULT_TEMPORAL_CONTEXT_LABEL,
  DEFAULT_TEMPORAL_REFERENCES_LABEL,
} from "../../chunk/services/embedding-context";
import { KeyConceptRepository } from "../../keyconcept/repositories/keyconcept.repository";
import { KeyConceptService } from "../../keyconcept/services/keyconcept.service";
import { JsonApiSingleDocument } from "../../../core/jsonapi/interfaces/jsonapi.document.interface";

/**
 * A claimed finalisation run whose BullMQ job is no longer waiting or running after this long is
 * closed by the sweep. The job's liveness is checked first, so this is only a grace period.
 */
export const FINALISATION_RUN_TOKEN_STALE_AFTER_MS = 15 * 60 * 1000;
/**
 * Open content with every chunk done and no run token (a job queued before run tokens existed, or
 * a claim never taken) is closed by the sweep once nothing has written it for this long. Generous,
 * so a very long chunking pass is never mistaken for a dead run.
 */
export const FINALISATION_RUN_UNTOKENED_STALE_AFTER_MS = 2 * 60 * 60 * 1000;
const LIVE_JOB_STATES = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);

@Injectable()
export class ChunkService implements OnApplicationBootstrap {
  private readonly jobNames: ConfigJobNamesInterface;
  private readonly contentTypes: string[];
  private readonly embeddingContext: ConfigEmbeddingContextInterface;
  private readonly queueByContentType: Record<string, string>;

  constructor(
    private readonly logger: AppLoggingService,
    private readonly tracer: TracingService,
    private readonly clsService: ClsService,
    private readonly builder: JsonApiService,
    private readonly chunkRepository: ChunkRepository,
    private readonly atomicFactService: AtomicFactService,
    private readonly keyConceptService: KeyConceptService,
    private readonly graphGeneratorService: GraphCreatorService,
    private readonly keyConceptRepository: KeyConceptRepository,
    private readonly moduleRef: ModuleRef,
    configService: ConfigService<BaseConfigInterface>,
  ) {
    this.jobNames = configService.get("jobNames", { infer: true }) ?? { process: {}, notifications: {} };
    this.embeddingContext = configService.get("embeddingContext", { infer: true }) ?? {};
    this.contentTypes = configService.get("contentTypes", { infer: true })?.types ?? [];
    this.queueByContentType = configService.get("chunkQueues", { infer: true })?.queueByContentType ?? {};
  }

  /**
   * Refuses to start when a configured content type (`contentTypes.types`) that the chunk pipeline
   * finalises cannot own chunks (`ChunkRepository.isOwnerCandidate`: its descriptor declares no
   * `aiStatus`). Such a type's chunks would be written and then refused by every by-id chunk read,
   * with no error anywhere.
   *
   * "Finalises" means the type has a `process_<type>` job in `jobNames.process`, the same test
   * `enqueueContentFinalisation` and `sweepStaleFinalisationRuns` apply. A listed type without one
   * is never chunked by the pipeline (e.g. a reply type listed for content reads only) and
   * is not checked.
   *
   * `onApplicationBootstrap`, not `onModuleInit`: feature modules register their models in their
   * own `onModuleInit`, so the registry is complete only once every `onModuleInit` has run (the
   * same reason `ModulePermissionAuditService` audits there).
   */
  onApplicationBootstrap(): void {
    const missing = this.contentTypes.filter(
      (type) => this.hasFinalisationJob(type) && !this.chunkRepository.isOwnerCandidate(type),
    );
    if (missing.length > 0) {
      throw new Error(
        `ChunkService: content type(s) ${missing.join(", ")} in contentTypes.types have a finalisation job but cannot own chunks: their descriptor declares no aiStatus field (or is not registered). Add an aiStatus field to each descriptor. Refusing to start.`,
      );
    }
  }

  /** True when `type` has a `process_<type>` finalisation job (exact key or lower case). */
  private hasFinalisationJob(type: string): boolean {
    return !!(this.jobNames.process[type] ?? this.jobNames.process[type.toLowerCase()]);
  }

  private isDeadlockError(error: any): boolean {
    const errorMessage = error?.message || error?.toString() || "";
    return (
      errorMessage.includes("can't acquire ExclusiveLock") ||
      errorMessage.includes("ForsetiClient") ||
      errorMessage.includes("Transaction failed") ||
      errorMessage.includes("deadlock")
    );
  }

  private createEmptyChunkAnalysis(): ChunkAnalysisInterface {
    return {
      atomicFacts: [],
      keyConceptsRelationships: [],
      keyConceptDescriptions: [],
      dates: [],
      tokens: { input: 0, output: 0 },
    };
  }

  private async retryWithExponentialBackoff<T>(
    operation: () => Promise<T>,
    maxRetries: number = 3,
    baseDelayMs: number = 1000,
    operationName: string = "database operation",
  ): Promise<T> {
    let lastError: any;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;

        if (this.isDeadlockError(error)) {
          if (attempt < maxRetries) {
            const delayMs = baseDelayMs * Math.pow(2, attempt) + Math.random() * 1000;
            this.logger.warn(
              `Deadlock detected in ${operationName}, attempt ${attempt + 1}/${maxRetries + 1}. Retrying in ${Math.round(delayMs)}ms...`,
            );
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
          } else {
            this.logger.error(
              `Deadlock retry exhausted for ${operationName} after ${maxRetries + 1} attempts. Final error: ${error.message}`,
            );
          }
        } else {
          this.logger.error(`Non-deadlock error in ${operationName}: ${error.message}`);
          throw error;
        }
      }
    }

    throw lastError;
  }

  private async retryGraphGenerationWithFallback(
    operation: () => Promise<ChunkAnalysisInterface>,
    maxRetries: number = 3,
    baseDelayMs: number = 1000,
    chunkId: string,
  ): Promise<ChunkAnalysisInterface> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await operation();
        if (attempt > 0) {
          this.logger.log(`Graph generation succeeded on attempt ${attempt + 1} for chunk ${chunkId}`);
        }
        return result;
      } catch (error) {
        if (attempt < maxRetries) {
          const delayMs = baseDelayMs * Math.pow(2, attempt) + Math.random() * 1000;
          this.logger.warn(
            `Graph generation failed for chunk ${chunkId}, attempt ${attempt + 1}/${maxRetries + 1}. Error: ${error.message}. Retrying in ${Math.round(delayMs)}ms...`,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        } else {
          this.logger.error(
            `Graph generation failed permanently for chunk ${chunkId} after ${maxRetries + 1} attempts. Final error: ${error.message}. Using empty fallback analysis.`,
          );
        }
      }
    }

    // Return empty analysis as fallback to allow processing to continue
    this.logger.warn(`Chunk ${chunkId} will be processed with empty analysis due to graph generation failure`);
    return this.createEmptyChunkAnalysis();
  }

  async findById(params: { chunkId: string }): Promise<JsonApiSingleDocument> {
    const chunk = await this.chunkRepository.findChunkById({
      chunkId: params.chunkId,
    });

    return this.builder.buildSingle(ChunkDescriptor.model, chunk);
  }

  async createChunks(params: { id: string; nodeType: string; data: Document[] }): Promise<Chunk[]> {
    // Re-arm the finalisation latch. Every ingest and rebuild path reaches chunking through
    // here, so this is the one place that can guarantee a re-ingested node finalises again
    // instead of silently skipping on a stale claim from its previous pass.
    await this.chunkRepository.clearFinalisationClaim({
      id: params.id,
      nodeType: params.nodeType,
    });
    await this.chunkRepository.clearFinalisationRun({
      id: params.id,
      nodeType: params.nodeType,
    });

    let previousChunkId = undefined;
    let position = 0;

    for (const document of params.data) {
      const chunkId = randomUUID();
      await this.chunkRepository.createChunk({
        id: chunkId,
        nodeId: params.id,
        nodeType: params.nodeType,
        previousChunkId: previousChunkId,
        content: document.pageContent,
        position: position,
      });

      previousChunkId = chunkId;
      position++;
    }

    return this.chunkRepository.findChunks({
      id: params.id,
      nodeType: params.nodeType,
    });
  }

  /**
   * Defers a chunk for lack of credits (spec §2): the chunk is marked `pending_credits` and the
   * deferral is rolled up to its owning content node (`ChunkRepository.markOwnerPendingCredits`,
   * spec §3.2), so the backlog lists it and approval re-processes it through the owner. `contentType`
   * is the job's content type (the owner's label). An owner the repository cannot resolve or match
   * keeps the chunk-level marker only, and is logged.
   */
  async deferChunkForCredits(params: { chunkId: string; contentId: string; contentType: string }): Promise<void> {
    await this.chunkRepository.updateStatus({ id: params.chunkId, aiStatus: AiStatus.PendingCredits });
    const marked = await this.chunkRepository.markOwnerPendingCredits({
      id: params.contentId,
      nodeType: params.contentType,
    });
    if (!marked) {
      this.logger.warn(
        `deferChunkForCredits: no owner "${params.contentType}" ${params.contentId} marked; the chunk keeps its own marker only`,
      );
    }
  }

  /**
   * Ends a chunk whose `process_chunk` job failed: aiStatus `failed`. A failed chunk is no longer
   * pending, so it stops holding its content's finalisation back: a sibling chunk that completes
   * later claims and finalises the content (the graph of this chunk is missing, as when graph
   * generation falls back to an empty analysis), and if none does, `sweepStaleFinalisationRuns`
   * closes the content as failed once it is unwritten for `FINALISATION_RUN_UNTOKENED_STALE_AFTER_MS`.
   * A chunk that no longer exists matches nothing.
   */
  async failChunk(params: { chunkId: string }): Promise<void> {
    await this.chunkRepository.updateStatus({ id: params.chunkId, aiStatus: AiStatus.Failed });
  }

  /**
   * The chunks of a content node, in order and without their embedding vectors: what a
   * content type's finalisation worker summarises.
   */
  async findChunks(params: { id: string; nodeType: string }): Promise<Chunk[]> {
    return this.chunkRepository.findChunks({ id: params.id, nodeType: params.nodeType });
  }

  /**
   * The chunks of a content node whose AI processing has not finished (status `InProgress`
   * or `Pending`): what a content type's worker checks before it finalises the content.
   */
  async getChunksInProgress(params: { id: string; nodeType: string }): Promise<Chunk[]> {
    return this.chunkRepository.getChunksInProgress({ id: params.id, nodeType: params.nodeType });
  }

  /**
   * Every chunk attached to a content node through `HAS_CHUNK`, matched by the node's id and
   * label (`type`). Unordered; use `findChunks` when the reading order matters.
   */
  async findChunkByContentIdAndType(params: { id: string; type: string }): Promise<Chunk[]> {
    return this.chunkRepository.findChunkByContentIdAndType({ id: params.id, type: params.type });
  }

  /**
   * Single-winner claim on a content node's post-chunking pipeline: resolves `true` for exactly
   * one caller once every chunk of the node has left the pending/in-progress states, and `false`
   * for every other caller (a later finalise job, a concurrent one, or one that arrives while
   * chunks are still pending). `generateGraph` enqueues one finalise job per chunk, so a content
   * type's finalisation worker calls this before running its pipeline and stops when it gets
   * `false`. The lock-then-check semantics live in `ChunkRepository.claimContentFinalisation`.
   *
   * Re-armed by `clearFinalisationClaim`, which `createChunks` calls on every (re)ingestion.
   */
  async claimContentFinalisation(params: { id: string; nodeType: string }): Promise<boolean> {
    return this.chunkRepository.claimContentFinalisation({ id: params.id, nodeType: params.nodeType });
  }

  /**
   * Re-arms `claimContentFinalisation` for a content node, so its finalisation pipeline can run
   * again. `createChunks` already calls it on every ingestion and rebuild; a finalisation worker
   * calls it when its run fails after claiming, so a retry is not refused by its own stale claim.
   */
  async clearFinalisationClaim(params: { id: string; nodeType: string }): Promise<void> {
    await this.chunkRepository.clearFinalisationClaim({ id: params.id, nodeType: params.nodeType });
  }

  async deleteChunks(params: { id: string; nodeType: string }): Promise<void> {
    const chunks = await this.chunkRepository.findChunks({
      id: params.id,
      nodeType: params.nodeType,
    });

    for (const chunk of chunks) {
      await this.keyConceptService.resizeKeyConceptRelationshipsWeightOnChunkDeletion({ chunkId: chunk.id });
    }

    await this.chunkRepository.deleteChunksByNodeType({
      id: params.id,
      nodeType: params.nodeType,
    });

    await this.atomicFactService.deleteDisconnectedAtomicFacts();
  }

  async generateGraph(params: {
    companyId: string;
    userId: string;
    chunkId: string;
    id: string;
    type: string;
    /**
     * `false` skips the content's `process_<type>` finalisation (summary, communities,
     * status): set by a caller graphing chunks whose content was already summarised.
     * Defaults to `true`.
     */
    finalise?: boolean;
    /** The content's language, carried on to the content's `process_<type>` job. */
    language?: string;
  }): Promise<void> {
    this.tracer.startSpan("Graph Creation", {
      attributes: {
        chunkId: params.chunkId,
        companyId: params.companyId,
        userId: params.userId,
      },
    });

    const chunk = await this.chunkRepository.findChunkById({
      chunkId: params.chunkId,
    });

    this.tracer.addSpanEvent("Read Chunk");

    // A queued job can outlive its chunk: re-uploading a document version deletes the
    // old chunks (deleteChunks) while their process_chunk jobs may still sit in the
    // queue, and a stale queue can reference a recreated database. Without this guard
    // the null dereferences below turn one missing chunk into a retry storm
    // (4× "reading 'content'" + a failed job per chunk). Nothing to process — done.
    if (!chunk) {
      this.tracer.endSpan();
      this.logger.warn(`Chunk ${params.chunkId} no longer exists (deleted or stale job) — skipping graph generation`);
      return;
    }

    await this.chunkRepository.updateStatus({
      id: params.chunkId,
      aiStatus: AiStatus.InProgress,
    });

    this.tracer.addSpanEvent("Update Chunk Status");

    // Re-graphing a chunk changes what the content's summary must cover, so a finalisation run
    // claimed before this point is superseded and the claim is re-armed. Done AFTER the chunk is
    // InProgress: from here no claim can win until this chunk completes and enqueues its own.
    if (params.finalise !== false) {
      await this.chunkRepository.clearFinalisationRun({ id: params.id, nodeType: params.type });
    }

    const chunkAnalysis: ChunkAnalysisInterface = await this.retryGraphGenerationWithFallback(
      () =>
        this.graphGeneratorService.generateGraph({
          content: chunk.content,
          relationshipId: params.id,
          relationshipType: params.type,
        }),
      3,
      1000,
      params.chunkId,
    );

    this.tracer.addSpanEvent("Generate Graph");

    // Every embedding this graph-generation pass triggers (key-concept values,
    // one per new concept plus one batch) is spend caused by ingesting THIS
    // entity, so it is billed to it. `params.type` is the Neo4j label (the job
    // registry documents it as such, and `generateGraph`'s own queue lookup
    // relies on it); the helper normalises it through the registry anyway.
    const ingestionAttribution = buildEmbedderAttribution({
      entityId: params.id,
      entityIdentifier: params.type,
    });

    if (chunkAnalysis) {
      this.logger.debug("Chunk analysis successful, processing results", "ChunkService", {
        chunkId: params.chunkId,
        atomicFactsCount: chunkAnalysis.atomicFacts.length,
        relationshipsCount: chunkAnalysis.keyConceptsRelationships.length,
      });

      await this.retryWithExponentialBackoff(
        async () => {
          const keyConcepts: Set<string> = new Set<string>();
          chunkAnalysis.atomicFacts.forEach((atomicFact) => {
            atomicFact.keyConcepts.forEach((keyConcept) => keyConcepts.add(keyConcept));
          });

          await this.keyConceptRepository.createOrphanKeyConcepts({
            keyConceptValues: Array.from(keyConcepts),
            attribution: ingestionAttribution,
          });

          this.tracer.addSpanEvent("Write Key Concepts in Database");

          // Update key concepts with descriptions (if available)
          if (
            chunkAnalysis.keyConceptDescriptions &&
            chunkAnalysis.keyConceptDescriptions.length > 0 &&
            !this.isExcludedFromCommunities(params.type)
          ) {
            await this.keyConceptRepository.updateKeyConceptDescriptions({
              descriptions: chunkAnalysis.keyConceptDescriptions,
            });
            this.tracer.addSpanEvent("Write Key Concept Descriptions in Database");
          }

          for (const atomicFact of chunkAnalysis.atomicFacts) {
            await this.atomicFactService.createAtomicFact({
              chunkId: chunk.id,
              content: atomicFact.content,
              keyConcepts: atomicFact.keyConcepts,
              attribution: ingestionAttribution,
            });
          }
          this.tracer.addSpanEvent("Write Atomic Facts in Database");

          await this.keyConceptService.addKeyConceptRelationships({
            companyId: this.clsService.get("companyId") || undefined,
            chunkId: chunk.id,
            relationships: chunkAnalysis.keyConceptsRelationships.map((relationship) => {
              return {
                keyConcept1: relationship.keyConcept1,
                keyConcept2: relationship.keyConcept2,
                relationship: relationship.relationship,
              };
            }),
          });

          this.tracer.addSpanEvent("Write Key Concept Relationships in Database");
        },
        3,
        1000,
        `graph creation for chunk ${params.chunkId}`,
      );

      // Store extracted dates on the chunk
      await this.chunkRepository.updateDates({
        chunkId: params.chunkId,
        dates: JSON.stringify(chunkAnalysis.dates || []),
      });
    } else {
      this.logger.warn("Chunk analysis returned null - content was rejected by graph creator", "ChunkService", {
        chunkId: params.chunkId,
        contentLength: chunk.content?.length || 0,
        contentPreview: chunk.content?.substring(0, 200) || "",
        message: "Check GraphCreatorService logs for rejection reason",
      });

      // Store empty dates for rejected chunks so propagation can distinguish
      // "no dates found" from "never analyzed"
      await this.chunkRepository.updateDates({
        chunkId: params.chunkId,
        dates: JSON.stringify([]),
      });
    }

    this.tracer.addSpanEvent("Graph Generated");

    await this.chunkRepository.updateStatus({
      id: chunk.id,
      aiStatus: AiStatus.Completed,
    });

    this.tracer.addSpanEvent("Update Chunk Status");

    this.logger.debug("Chunk processing completed, queuing next job", "ChunkService", {
      chunkId: params.chunkId,
      hadAnalysis: !!chunkAnalysis,
      relationshipId: params.id,
    });

    this.tracer.endSpan();

    if (params.finalise === false) return;

    await this.enqueueContentFinalisation({
      id: params.id,
      type: params.type,
      companyId: params.companyId,
      userId: params.userId,
      language: params.language,
    });
  }

  /**
   * True for content whose label is kept out of communities (`contentReadRuleRegistry`). A key
   * concept is one node shared by every company and every reader, so a description drawn from
   * protected content must never be stored on it. `type` is the job's content type: a label,
   * nodeName or JSON:API type.
   */
  private isExcludedFromCommunities(type: string): boolean {
    const label = modelRegistry.resolveModel(type)?.labelName ?? type;
    return contentReadRuleRegistry.communityExcludedLabels().includes(label);
  }

  /**
   * Claims and queues the content type's `process_<type>` job (summary, communities, status) for a
   * content node. `generateGraph` calls it after every chunk; a caller that keeps chunks out of the
   * graph (`AiStatus.NotGraphed`) calls it once, directly, so the node still gets finalised.
   *
   * The run is claimed before the job is added (`ChunkRepository.claimFinalisationRun`): a single
   * lock-then-check statement that wins only once every chunk is done and no run holds the node.
   * So a document of N chunks gets ONE job, not N, and duplicate enqueues add nothing. The payload
   * carries the run token: every result write of the run names it, so a run superseded by a
   * re-chunk or a re-graph writes nothing. If the job cannot be added, the claim is given back.
   *
   * The BullMQ jobId is the run token: unique per run, so it never swallows a later run's add (a
   * per-content jobId did, and wedged documents in `in_progress`, measured 2026-08-12), and it lets
   * `sweepStaleFinalisationRuns` ask the queue whether the run's job is still alive.
   */
  async enqueueContentFinalisation(params: {
    id: string;
    type: string;
    companyId: string;
    userId: string;
    language?: string;
  }): Promise<void> {
    const nextJobType = this.jobNames.process[params.type] ?? this.jobNames.process[params.type.toLowerCase()];

    if (!nextJobType) {
      throw new Error(
        `No job name registered for content type "${params.type}". Add "${params.type}" (and "${params.type.toLowerCase()}") under jobNames.process in your app config.`,
      );
    }

    const queue = this.selectQueue(params.type);

    const runToken = randomUUID();
    const claimed = await this.chunkRepository.claimFinalisationRun({
      id: params.id,
      nodeType: params.type,
      runToken,
    });
    if (!claimed) {
      this.logger.debug(`Finalisation of ${params.type} ${params.id} not claimed (chunks pending or run held)`);
      return;
    }

    try {
      await queue.add(
        nextJobType,
        {
          id: params.id,
          companyId: params.companyId,
          userId: params.userId,
          language: params.language,
          runToken,
        },
        { jobId: runToken },
      );
    } catch (error) {
      await this.chunkRepository.releaseFinalisationRun({ id: params.id, nodeType: params.type, runToken });
      throw error;
    }
  }

  /**
   * Closes the finalisation runs of the CLS company whose job died, so content never stays open
   * forever: `in_progress` / `summarising` in the chunk vocabulary, `Pending` / `Summarising` in the
   * entity vocabulary. Called once per company by the
   * `ChunkFinalisationRunSweepCronService`; works on every label in `contentTypes.types` that has
   * a `process_<type>` job.
   *
   * A run with a token is closed only when the queue no longer holds its job in a live state
   * (the jobId is the token). A node with no token (a job queued before run tokens, or a claim
   * never taken) is closed once unwritten for `FINALISATION_RUN_UNTOKENED_STALE_AFTER_MS`. Each
   * node is isolated: one failure is logged and the rest go on. Idempotent: a closed node is
   * failed (`failed` or `Failed`, in the vocabulary of the open status it held), so the next sweep
   * no longer selects it.
   */
  async sweepStaleFinalisationRuns(params: { now: Date }): Promise<{ closed: number }> {
    const tokenStaleBefore = new Date(params.now.getTime() - FINALISATION_RUN_TOKEN_STALE_AFTER_MS).toISOString();
    const untokenedStaleBefore = new Date(
      params.now.getTime() - FINALISATION_RUN_UNTOKENED_STALE_AFTER_MS,
    ).toISOString();
    let closed = 0;

    for (const nodeType of this.contentTypes) {
      if (!this.hasFinalisationJob(nodeType)) continue;

      const stale = await this.chunkRepository.findStaleFinalisationRuns({
        nodeType,
        tokenStaleBefore,
        untokenedStaleBefore,
      });

      for (const run of stale) {
        try {
          if (run.runToken && (await this.isFinalisationJobAlive({ nodeType, runToken: run.runToken }))) continue;
          const done = await this.chunkRepository.closeFinalisationRun({
            id: run.id,
            nodeType,
            runToken: run.runToken,
            untokenedStaleBefore,
          });
          if (done) {
            closed++;
            this.logger.warn(
              `[chunk-finalisation-run-sweep] closed ${nodeType} ${run.id} (${run.runToken ? "job gone" : "no run token"})`,
            );
          }
        } catch (error) {
          this.logger.error(
            `[chunk-finalisation-run-sweep] closing ${nodeType} ${run.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    return { closed };
  }

  private async isFinalisationJobAlive(params: { nodeType: string; runToken: string }): Promise<boolean> {
    const job = await this.selectQueue(params.nodeType).getJob(params.runToken);
    if (!job) return false;
    return LIVE_JOB_STATES.has(await job.getState());
  }

  /**
   * Queues one `process_chunk` job per chunk on the chunk queue: the graph-creation fan-out
   * for chunks that were created without being processed (e.g. kept `NotGraphed` until the
   * owner's scope is upgraded). `finalise: false` graphs the chunks without re-running the
   * content's finalisation (see `generateGraph`); omitted, the payload is unchanged.
   */
  async enqueueChunkProcessing(params: {
    chunkIds: string[];
    id: string;
    type: string;
    companyId: string;
    userId: string;
    finalise?: boolean;
    language?: string;
  }): Promise<void> {
    if (params.chunkIds.length === 0) return;

    const queue = this.selectQueue(QueueId.CHUNK);
    const jobName = this.jobNames.process?.chunk ?? "process_chunk";

    for (const chunkId of params.chunkIds) {
      await queue.add(jobName, {
        chunkId,
        contentId: params.id,
        contentType: params.type,
        companyId: params.companyId,
        userId: params.userId,
        ...(params.language ? { language: params.language } : {}),
        ...(params.finalise === false ? { finalise: false } : {}),
      });
    }
  }

  async propagateAndEmbedDates(params: { id: string; nodeType: string }): Promise<void> {
    const temporalContextLabel = this.embeddingContext.temporalContextLabel ?? DEFAULT_TEMPORAL_CONTEXT_LABEL;
    const temporalReferencesLabel = this.embeddingContext.temporalReferencesLabel ?? DEFAULT_TEMPORAL_REFERENCES_LABEL;

    // `findChunks` deliberately hydrates chunks WITHOUT their embedding vectors; this
    // pass only ever reads `heading`, `content` and `dates` (and writes fresh vectors
    // back through the repository), so the old ones would be pure heap cost here.
    const chunks = await this.chunkRepository.findChunks({
      id: params.id,
      nodeType: params.nodeType,
    });

    const parentName = await this.chunkRepository.findParentName({ id: params.id, nodeType: params.nodeType });

    let activeDates: { date: string; description: string }[] = [];
    const items: { chunkId: string; enrichedContent: string; propagatedDates?: string }[] = [];

    for (const chunk of chunks) {
      // `chunk.dates` is persisted as a JSON-string blob but exposed parsed by the
      // ChunkDescriptor `computed` field, so it is already a structured array here.
      const chunkDates = chunk.dates || [];
      let dateContext: string | undefined;
      let propagatedDates: string | undefined;

      if (chunkDates.length > 0) {
        // Merge new dates into active context (avoid duplicates by date value)
        const existingDateValues = new Set(activeDates.map((d) => d.date));
        const newDates = chunkDates.filter((d) => !existingDateValues.has(d.date));
        activeDates = [...activeDates, ...newDates];

        // Show inherited context + chunk-specific dates
        const contextDates = activeDates.filter((d) => !chunkDates.some((cd) => cd.date === d.date));
        let prefix = "";
        if (contextDates.length > 0) {
          const contextEntries = contextDates
            .map((d) => `${this._formatDateForDisplay(d.date)} - ${d.description}`)
            .join("; ");
          prefix += `[${temporalContextLabel}: ${contextEntries}]\n`;
        }
        const chunkEntries = chunkDates
          .map((d) => `${this._formatDateForDisplay(d.date)} - ${d.description}`)
          .join("; ");
        prefix += `[${temporalReferencesLabel}: ${chunkEntries}]`;
        dateContext = prefix;
      } else if (activeDates.length > 0) {
        // No dates in this chunk — inherit from context
        propagatedDates = JSON.stringify(activeDates);
        const dateEntries = activeDates
          .map((d) => `${this._formatDateForDisplay(d.date)} - ${d.description}`)
          .join("; ");
        dateContext = `[${temporalContextLabel}: ${dateEntries}]`;
      } else {
        // No dates anywhere yet — no temporal prefix
        dateContext = undefined;
      }

      const enrichedContent = buildEmbeddingContext({
        typeLabel: params.nodeType,
        parentName,
        heading: chunk.heading,
        dateContext,
        content: chunk.content,
      });

      if (enrichedContent?.trim()) {
        items.push({ chunkId: chunk.id, enrichedContent, propagatedDates });
      }
    }

    // Single batched embed for the whole document — per-call Azure latency dominates batch
    // size, so one round-trip for all chunks is far cheaper than one call per chunk.
    // Every chunk in `items` came from `findChunks({ id, nodeType })` above, so the
    // batch's usage records are honestly billed to that one parent entity.
    await this.chunkRepository.enrichContentAndEmbedBatch(
      items,
      buildEmbedderAttribution({ entityId: params.id, entityIdentifier: params.nodeType }),
    );
  }

  /**
   * Convert ISO date (YYYY-MM-DD) to display format (DD/MM/YYYY) for Italian context
   */
  private _formatDateForDisplay(isoDate: string): string {
    const parts = isoDate.split("-");
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return isoDate;
  }

  /**
   * Dynamically selects the queue based on content type.
   * When `chunkQueues.queueByContentType` has an entry for the exact label, that
   * entry is the queue ID (e.g. `{ Email: "email-content" }` -> "email-content" queue).
   * Otherwise the convention applies: labelName.toLowerCase() = queue ID
   * e.g., "Article" -> "article" queue
   * The queue is found among the queues registered by any module.
   */
  private selectQueue(type: string): Queue {
    const queueName = this.queueByContentType[type] ?? type.toLowerCase();
    try {
      const queue = this.moduleRef.get<Queue>(getQueueToken(queueName), { strict: false });
      if (!queue) {
        throw new Error(`Queue "${queueName}" not found for content type "${type}"`);
      }
      return queue;
    } catch (error) {
      this.logger.error(`Failed to get queue for type "${type}": ${error.message}`, "ChunkService");
      throw new Error(
        `No queue found for type ${type}. Ensure queue "${queueName}" is registered (BullModule.registerQueue), or map "${type}" to its queue id in chunkQueues.queueByContentType.`,
      );
    }
  }
}

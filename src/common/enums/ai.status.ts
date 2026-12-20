/**
 * Two AI-status vocabularies coexist in this codebase — DO NOT unify them:
 *
 * - `AiStatus` (this enum) is the CHUNK-level vocabulary (lowercase snake_case
 *   values) used by content-chunking / transcription pipelines.
 * - `EntityAiStatus` (below) is the ENTITY-level vocabulary (PascalCase values)
 *   already persisted on a consumer app's knowledge-graph entities (e.g. Project,
 *   Article, Author).
 *
 * Stored values in both are PERMANENT — once written to Neo4j they may never be
 * renamed, only appended to. This mirrors the precedent set by
 * a consumer app's persisted token-usage type values.
 */
export enum AiStatus {
  Pending = "pending",
  InProgress = "in_progress",
  Completed = "completed",
  Failed = "failed",
  Summarising = "summarising",
  PendingCredits = "pending_credits",
  Discarded = "discarded",
  /**
   * Chunk created and kept for retrieval and summarising, but deliberately not sent
   * to the graph creator (the owner's plan or scope builds no knowledge graph). Not a
   * pending state: `getChunksInProgress` and the finalisation claim ignore it.
   */
  NotGraphed = "not_graphed",
}

/**
 * Entity-level AI status vocabulary (PascalCase values are what a consumer app's
 * knowledge-graph entities already store). VALUES ARE PERMANENT — see the vocabulary note above.
 */
export const EntityAiStatus = {
  Pending: "Pending",
  Summarising: "Summarising",
  Completed: "Completed",
  Failed: "Failed",
  PendingCredits: "PendingCredits",
  Discarded: "Discarded",
} as const;

export type EntityAiStatus = (typeof EntityAiStatus)[keyof typeof EntityAiStatus];

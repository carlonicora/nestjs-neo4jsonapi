/**
 * The run state of a content node's finalisation job (`process_<type>`), shared by the library,
 * which claims and releases the run (`ChunkRepository.claimFinalisationRun`), and the app
 * repository that owns the content label, which writes the run's results.
 *
 * Every write of a run names its token in the same way the claim does: it takes the node's write
 * lock first, then checks the token, so a worker whose run was superseded (the content was
 * re-chunked, or its chunks re-graphed) writes nothing over the newer run.
 */
export const FinalisationRunCypher = {
  /**
   * Lock-then-check guard for a write of the run named by `$runToken`. Put it after the
   * repository's `buildDefaultMatch()`; the statement continues with the run's `SET`.
   */
  guard: (nodeName: string): string => `
      SET ${nodeName}.finalisationRunLock = datetime()
      WITH ${nodeName}
      WHERE ${nodeName}.finalisationRunToken = $runToken
    `,
  /** `SET` assignment that marks the run as started: after it the claim can no longer be released. */
  markStarted: (nodeName: string): string => `${nodeName}.finalisationRunStartedAt = datetime()`,
};

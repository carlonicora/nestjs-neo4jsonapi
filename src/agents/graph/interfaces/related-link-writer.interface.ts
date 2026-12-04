/**
 * DI token of the app's page-link writer. Optional: when nothing is bound,
 * everything about the polymorphic `related` relationship behaves as before
 * (read-only for the assistant).
 */
export const OPERATOR_RELATED_LINK_WRITER = Symbol("OPERATOR_RELATED_LINK_WRITER");

/**
 * Bound by the host app to let the assistant add page links (`related`) between
 * records. The library never writes a page link itself: it asks this writer.
 */
export interface OperatorRelatedLinkWriter {
  /** JSON:API types a page link may join. */
  types: string[];
  /** Called in prepare, before the card: a refusal message, or null. Runs in the caller's request context. Owns the permission and "already linked" checks. */
  check(params: {
    source: { type: string; id: string };
    targets: { type: string; id: string }[];
  }): Promise<string | null>;
  link(params: { source: { type: string; id: string }; target: { type: string; id: string } }): Promise<void>;
}

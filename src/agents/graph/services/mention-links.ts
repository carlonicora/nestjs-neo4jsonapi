import { createHash } from "crypto";

/**
 * Mention links in BlockNote documents.
 *
 * A mention is an inline node `{ type: "mention", props: { id, entityType, alias } }`
 * where `entityType` is the JSON:API type. A mention of a record the assistant has
 * not created yet carries a pending id: the model writes `new:<key>`, the server
 * stores `new:<runHash>:<key>` (runHash = first 8 hex chars of sha1(threadId)), so
 * one run never resolves or flattens another run's pending links.
 */
export const PENDING_MENTION_PREFIX = "new:";

export interface MentionProps {
  id: string;
  entityType: string;
  alias: string;
}

/** New props for the mention, or `{ text }` to flatten it to plain text. */
export type MentionReplacement = MentionProps | { text: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function mentionPropsOf(node: Record<string, unknown>): MentionProps | null {
  if (node.type !== "mention" || !isPlainObject(node.props)) return null;
  const props = node.props;
  if (typeof props.id !== "string") return null;
  return {
    id: props.id,
    entityType: typeof props.entityType === "string" ? props.entityType : "",
    alias: typeof props.alias === "string" ? props.alias : "",
  };
}

function sameProps(a: MentionProps, b: MentionProps): boolean {
  return a.id === b.id && a.entityType === b.entityType && a.alias === b.alias;
}

/** Maps an inline content array. Returns the same array when nothing changed. */
function mapInline(content: unknown[], fn: (props: MentionProps) => MentionReplacement): unknown[] {
  let changed = false;
  const out = content.map((node) => {
    if (!isPlainObject(node)) return node;
    const props = mentionPropsOf(node);
    if (!props) return node;
    const replacement = fn(props);
    if ("text" in replacement) {
      changed = true;
      return { type: "text", text: replacement.text, styles: {} };
    }
    if (sameProps(props, replacement)) return node;
    changed = true;
    return {
      ...node,
      props: {
        ...(node.props as Record<string, unknown>),
        id: replacement.id,
        entityType: replacement.entityType,
        alias: replacement.alias,
      },
    };
  });
  return changed ? out : content;
}

/** Maps a table block's `content.rows[].cells[]` (bare arrays or `{ type: "tableCell", content }`). */
type InlineMapper = (content: unknown[]) => unknown[];

function mapTable(content: Record<string, unknown>, inline: InlineMapper): Record<string, unknown> {
  if (!Array.isArray(content.rows)) return content;
  let changed = false;
  const rows = content.rows.map((row) => {
    if (!isPlainObject(row) || !Array.isArray(row.cells)) return row;
    let rowChanged = false;
    const cells = row.cells.map((cell) => {
      if (Array.isArray(cell)) {
        const mapped = inline(cell);
        if (mapped !== cell) rowChanged = true;
        return mapped;
      }
      if (isPlainObject(cell) && Array.isArray(cell.content)) {
        const mapped = inline(cell.content);
        if (mapped === cell.content) return cell;
        rowChanged = true;
        return { ...cell, content: mapped };
      }
      return cell;
    });
    if (!rowChanged) return row;
    changed = true;
    return { ...row, cells };
  });
  return changed ? { ...content, rows } : content;
}

function mapBlocks(nodes: unknown[], fn: (props: MentionProps) => MentionReplacement): unknown[] {
  return walkBlocks(nodes, (content) => mapInline(content, fn));
}

/** Walks blocks in document order, passing every inline content array to `inline`. Same array back = unchanged. */
function walkBlocks(nodes: unknown[], inline: InlineMapper): unknown[] {
  let changed = false;
  const out = nodes.map((block) => {
    if (!isPlainObject(block)) return block;
    let next: Record<string, unknown> = block;
    if (Array.isArray(block.content)) {
      const mapped = inline(block.content);
      if (mapped !== block.content) next = { ...next, content: mapped };
    } else if (isPlainObject(block.content)) {
      const mapped = mapTable(block.content, inline);
      if (mapped !== block.content) next = { ...next, content: mapped };
    }
    if (Array.isArray(block.children)) {
      const mapped = walkBlocks(block.children, inline);
      if (mapped !== block.children) next = { ...next, children: mapped };
    }
    if (next !== block) changed = true;
    return next;
  });
  return changed ? out : nodes;
}

/**
 * Returns NEW nodes with every mention passed through `fn`. Walks block
 * `content` arrays, table rows/cells content and `children`. A `{ text }`
 * replacement becomes `{ type: "text", text, styles: {} }`. The input is never
 * mutated; when `fn` returns the same props for every mention the result holds
 * the original nodes.
 */
export function mapMentions(nodes: unknown[], fn: (props: MentionProps) => MentionReplacement): unknown[] {
  const mapped = mapBlocks(nodes, fn);
  return mapped === nodes ? [...nodes] : mapped;
}

/** Every mention in the document, in document order. */
export function collectMentions(nodes: unknown[]): MentionProps[] {
  const found: MentionProps[] = [];
  mapBlocks(nodes, (props) => {
    found.push(props);
    return props;
  });
  return found;
}

/** First 8 hex chars of sha1(threadId). */
export function runHashOf(threadId: string): string {
  return createHash("sha1").update(threadId).digest("hex").slice(0, 8);
}

const HASHED_PENDING = /^([0-9a-f]{8}):(.+)$/;

/** `new:k` → `{ key }`; `new:<8hex>:k` → `{ runHash, key }`; anything else → null. */
export function parsePendingId(id: string): { runHash?: string; key: string } | null {
  if (!id.startsWith(PENDING_MENTION_PREFIX)) return null;
  const rest = id.slice(PENDING_MENTION_PREFIX.length);
  if (!rest) return null;
  const hashed = HASHED_PENDING.exec(rest);
  if (hashed) return { runHash: hashed[1], key: hashed[2] };
  return { key: rest };
}

/** The stored pending id: `new:<runHash>:<key>`. */
export function pendingIdOf(runHash: string, key: string): string {
  return `${PENDING_MENTION_PREFIX}${runHash}:${key}`;
}

/** A record a plain-text name may be linked to. */
export interface NameLinkTarget {
  id: string;
  entityType: string;
  name: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Safety net for links the model forgot: returns NEW nodes where the first
 * plain-text occurrence of each target's name, as a whole word and with the exact
 * spelling, becomes a mention of that target. A target the document already
 * mentions (any alias) is left alone, as are code-styled text and every node that
 * is not plain text. Longer names are matched first, so a full name wins over a
 * name it contains. Same array back when nothing was linked.
 */
export function linkPlainNames(nodes: unknown[], targets: NameLinkTarget[]): unknown[] {
  const mentioned = new Set(collectMentions(nodes).map((props) => props.id));
  const remaining = targets
    .filter((target) => target.name.trim().length > 0 && !mentioned.has(target.id))
    .sort((a, b) => b.name.length - a.name.length);
  if (remaining.length === 0) return nodes;

  const patternOf = (name: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, "u");

  const linkText = (node: Record<string, unknown>): unknown[] | null => {
    let text = node.text as string;
    const styles = isPlainObject(node.styles) ? node.styles : {};
    const out: unknown[] = [];
    let linked = false;
    for (;;) {
      let best: { index: number; target: NameLinkTarget; length: number } | null = null;
      for (const target of remaining) {
        const match = patternOf(target.name).exec(text);
        if (match && (!best || match.index < best.index))
          best = { index: match.index, target, length: match[0].length };
      }
      if (!best) break;
      if (best.index > 0) out.push({ ...node, text: text.slice(0, best.index) });
      out.push({
        type: "mention",
        props: {
          id: best.target.id,
          entityType: best.target.entityType,
          alias: text.slice(best.index, best.index + best.length),
        },
      });
      remaining.splice(remaining.indexOf(best.target), 1);
      text = text.slice(best.index + best.length);
      linked = true;
      if (remaining.length === 0) break;
    }
    if (!linked) return null;
    if (text.length > 0) out.push({ ...node, text, styles });
    return out;
  };

  return walkBlocks(nodes, (content) => {
    if (remaining.length === 0) return content;
    let changed = false;
    const out: unknown[] = [];
    for (const node of content) {
      if (
        remaining.length > 0 &&
        isPlainObject(node) &&
        node.type === "text" &&
        typeof node.text === "string" &&
        !(isPlainObject(node.styles) && node.styles.code)
      ) {
        const replaced = linkText(node);
        if (replaced) {
          out.push(...replaced);
          changed = true;
          continue;
        }
      }
      out.push(node);
    }
    return changed ? out : content;
  });
}

/** Every plain-text run of the document joined by newlines (mentions and other inline nodes left out). */
export function plainTextOf(nodes: unknown[]): string {
  const parts: string[] = [];
  walkBlocks(nodes, (content) => {
    for (const node of content) {
      if (isPlainObject(node) && node.type === "text" && typeof node.text === "string") parts.push(node.text);
    }
    return content;
  });
  return parts.join("\n");
}

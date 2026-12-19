import { Injectable } from "@nestjs/common";
import { BlockNoteService } from "../../../core/blocknote/services/blocknote.service";
import { FieldKind } from "../../../common/interfaces/entity.schema.interface";
import { CatalogEntity } from "../interfaces/graph.catalog.interface";
import { mapMentions, parsePendingId, PENDING_MENTION_PREFIX } from "./mention-links";

/**
 * Stage-1 (list) length default for entities with no `chat.list` declaration.
 * A rendered field whose string length exceeds this is withheld to
 * `availableOnRead` instead of emitted. A declared `chat.list` has no
 * backstop — this constant only governs the undeclared fallback.
 * (spec § "Stage rules")
 */
export const LIST_FIELD_MAX_CHARS = 200;

export type ToolFieldStage = "list" | "detail";

export interface ToolFieldsResult {
  fields: Record<string, unknown>;
  /**
   * Described, non-empty fields withheld from a list projection. Omitted
   * entirely when empty or when stage is "detail".
   */
  availableOnRead?: string[];
  /**
   * The entity's `generatedFields` (AI-written) present in `fields`, in
   * declaration order. Omitted entirely when none is present.
   */
  generated?: string[];
}

/**
 * Format a money field's raw minor-unit integer as a decimal string the LLM
 * can safely quote to the user (e.g. 600 with minorUnits=2 → "6.00").
 * Returns null when the value is not a finite number so callers can skip
 * emitting a companion key for missing / null values.
 */
export function formatMoneyField(value: unknown, kind: FieldKind): string | null {
  if (kind.type !== "money") return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const minor = kind.minorUnits ?? 2;
  if (minor === 0) return String(Math.trunc(value));
  const factor = 10 ** minor;
  return (value / factor).toFixed(minor);
}

/**
 * The entity's AI-written fields (`chat.generatedFields`) present in an output
 * `fields` map, in declaration order. `?? []` because a catalog entity built
 * outside GraphCatalogService (test fixtures) may omit the list.
 */
export function generatedFieldsIn(entity: CatalogEntity, fields: Record<string, unknown>): string[] {
  return (entity.generatedFields ?? []).filter((name) => Object.prototype.hasOwnProperty.call(fields, name));
}

/**
 * Renders a record's catalogued fields for a tool result and stages them
 * between a `list` (digest) and `detail` (complete) projection.
 *
 * Rendering runs before staging so both stages benefit: richtext fields
 * become markdown and empty values are dropped before the stage split ever
 * sees them (spec § "Rendering, then staging").
 */
@Injectable()
export class ToolFieldFormatterService {
  constructor(private readonly blockNote: BlockNoteService) {}

  /**
   * `preserveMentions` renders richtext mentions as `[Alias](mention://type/id)`
   * links (write-capable turns, so the model can copy them into a write); the
   * list-stage length check still measures the plain-alias rendering, so the
   * flag never changes which fields a list emits.
   */
  build(params: {
    entity: CatalogEntity;
    record: Record<string, unknown>;
    stage: ToolFieldStage;
    preserveMentions?: boolean;
    /** See UserContext.mentionRunHash. */
    mentionRunHash?: string;
    /**
     * The caller's module ids. A field whose `restrictedTo` module is not in it is
     * skipped. Defence for a caller holding an entity `GraphCatalogService` did not
     * filter; absent, restricted fields are skipped.
     */
    userModuleIds?: string[];
  }): ToolFieldsResult {
    const { entity, record, stage } = params;
    const preserveMentions = params.preserveMentions === true;

    // 1. Render every described field; drop empties. Declaration order is
    //    preserved because entity.fields drives the iteration. `measured` holds
    //    the alias rendering the list-stage length check uses.
    const rendered = new Map<string, unknown>();
    const measured = new Map<string, unknown>();
    for (const f of entity.fields) {
      if (f.restrictedTo && !params.userModuleIds?.includes(f.restrictedTo)) continue;
      const raw = record[f.name];
      let value = raw;
      let measure = raw;
      if (f.kind?.type === "richtext") {
        measure = this.renderRichtext(raw, false);
        value = preserveMentions ? this.renderRichtext(raw, true, params.mentionRunHash) : measure;
      }
      if (this.isEmpty(value)) continue;
      rendered.set(f.name, value);
      measured.set(f.name, measure);
    }

    // 2. Stage split.
    const emitted: string[] = [];
    const withheld: string[] = [];
    if (stage === "detail") {
      emitted.push(...rendered.keys());
    } else if (entity.list) {
      for (const name of entity.list) if (rendered.has(name)) emitted.push(name);
      for (const name of rendered.keys()) if (!entity.list.includes(name)) withheld.push(name);
    } else {
      for (const name of rendered.keys()) {
        const value = measured.get(name);
        const length = typeof value === "string" ? value.length : JSON.stringify(value).length;
        (length <= LIST_FIELD_MAX_CHARS ? emitted : withheld).push(name);
      }
    }

    // 3. Emit, with money companions (both stages).
    const byName = new Map(entity.fields.map((f) => [f.name, f]));
    const fields: Record<string, unknown> = {};
    for (const name of emitted) {
      const value = rendered.get(name);
      fields[name] = value;
      const kind = byName.get(name)?.kind;
      if (kind?.type === "money") {
        const formatted = formatMoneyField(value, kind);
        if (formatted !== null) fields[`${name}_formatted`] = formatted;
      }
    }
    // 4. AI-written fields actually emitted.
    const generated = generatedFieldsIn(entity, fields);
    return {
      fields,
      ...(withheld.length ? { availableOnRead: withheld } : {}),
      ...(generated.length ? { generated } : {}),
    };
  }

  /**
   * Defensive: anything that does not parse as a BlockNote node array passes
   * through unchanged rather than throwing (spec § "Rendering, then
   * staging" — malformed values must be harmless, not a 500).
   */
  private renderRichtext(value: unknown, preserveMentions: boolean, mentionRunHash?: string): unknown {
    if (typeof value !== "string") return value;
    const trimmed = value.trim();
    if (!trimmed.startsWith("[")) return value;
    let nodes: unknown;
    try {
      nodes = JSON.parse(trimmed);
    } catch {
      return value;
    }
    if (!Array.isArray(nodes)) return value;
    try {
      // The model only ever sees and writes new:<key>: this run's stored pending ids lose their hash.
      const shown =
        preserveMentions && mentionRunHash
          ? mapMentions(nodes, (props) => {
              const pending = parsePendingId(props.id);
              return pending?.runHash === mentionRunHash
                ? { ...props, id: `${PENDING_MENTION_PREFIX}${pending.key}` }
                : props;
            })
          : nodes;
      return this.blockNote.convertToMarkdown({ nodes: shown, preserveMentions }).trim();
    } catch {
      return value;
    }
  }

  private isEmpty(value: unknown): boolean {
    return value == null || value === "" || (Array.isArray(value) && value.length === 0);
  }
}

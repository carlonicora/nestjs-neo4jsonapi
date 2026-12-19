import { Injectable, Logger } from "@nestjs/common";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { RbacPermissionService } from "../../../foundations/rbac/services/rbac-permission.service";
import type { CatalogEntity } from "../../graph/interfaces/graph.catalog.interface";
import { GraphCatalogService } from "../../graph/services/graph.catalog.service";
import {
  collectMentions,
  linkPlainNames,
  mapMentions,
  MentionProps,
  MentionReplacement,
  NameLinkTarget,
  parsePendingId,
  pendingIdOf,
  plainTextOf,
} from "../../graph/services/mention-links";
import { GraphSearchService } from "../../graph/services/graph.search.service";
import { parseBlockNoteDocument } from "../../graph/services/richtext.write";
import { ScopeGuard } from "../../graph/services/scope.guard";
import type { ToolCallRecord, UserContext } from "../../graph/tools/tool.factory";

type Target = { type: string; id: string };

/**
 * Resolves the mention links the assistant writes into rich-text fields.
 *
 * Every lookup goes through the record type's own service (company-filtered)
 * and, in a scoped run, `ScopeGuard`. Check order, always: the catalog lets
 * this user see the type → the type has a service → the record exists → the
 * record is in scope. A link that fails any check becomes plain text.
 *
 * Pending links (`new:<key>`, stored as `new:<runHash>:<key>`) point at a
 * record the run has not created yet. The run's `ref → { type, id }` map is
 * rebuilt from its recorded tool calls. Only ids carrying the run's own hash
 * are ever resolved or flattened.
 *
 * Safety net: a record that a rich-text field names in plain text (exact name,
 * whole word) gets its first occurrence turned into a mention. When a record is
 * saved this covers the records created earlier in the run and every existing
 * record the user can reach (a name two such records share is left as text);
 * when the run ends it covers the records created after the one naming them.
 *
 * Every patch needs the user's update grant on the record's module, in the run's
 * company. A record the user cannot update is skipped with a warning; the run
 * does not fail. With no permission service every patch is skipped.
 */
@Injectable()
export class MentionLinkResolver {
  private readonly logger = new Logger(MentionLinkResolver.name);

  constructor(
    private readonly catalog: GraphCatalogService,
    private readonly registry: EntityServiceRegistry,
    private readonly scopeGuard: ScopeGuard,
    private readonly search: GraphSearchService,
    /**
     * Optional in the TYPE signature only, so unit tests can construct the class
     * without it. Nest resolves it from the global RbacPermissionModule. Without
     * it every patch is skipped (fail closed).
     */
    private readonly permissions?: RbacPermissionService,
  ) {}

  /** `written.ref → { type, id }` of the run's successful creates. */
  refsOf(records: ToolCallRecord[]): Map<string, Target> {
    const refs = new Map<string, Target>();
    for (const record of records) {
      if (record.error || !record.written?.ref) continue;
      refs.set(record.written.ref, { type: record.written.type, id: record.written.id });
    }
    return refs;
  }

  /** Every record the run wrote: creates (`written`) and successful `update_entity` calls, deduped. */
  writtenOf(records: ToolCallRecord[]): Target[] {
    const seen = new Set<string>();
    const out: Target[] = [];
    const add = (type: string, id: string) => {
      const key = `${type}\u0000${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ type, id });
    };
    for (const record of records) {
      if (record.error) continue;
      if (record.written) {
        add(record.written.type, record.written.id);
      } else if (
        record.tool === "update_entity" &&
        typeof record.input.type === "string" &&
        typeof record.input.id === "string"
      ) {
        add(record.input.type, record.input.id);
      }
    }
    return out;
  }

  /**
   * Resolves the mentions of every rich-text field in `fields` (values already
   * serialised BlockNote documents). Returns a NEW map; non-richtext values and
   * values that are not documents are untouched.
   */
  async resolveFields(params: {
    entity: CatalogEntity;
    fields: Record<string, unknown>;
    self: { type: string; id?: string; ref?: string };
    refs: Map<string, Target>;
    runHash?: string;
    ctx: UserContext;
  }): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { ...params.fields };
    let targets: NameLinkTarget[] | undefined;
    for (const name of this.richtextFieldsOf(params.entity)) {
      const value = out[name];
      if (typeof value !== "string") continue;
      const doc = parseBlockNoteDocument(value);
      if (!doc) continue;

      const decisions = new Map<string, MentionReplacement>();
      for (const props of collectMentions(doc)) {
        const key = this.keyOf(props);
        if (decisions.has(key)) continue;
        decisions.set(key, await this.resolveOne(props, params));
      }
      const mapped =
        decisions.size === 0 ? doc : mapMentions(doc, (props) => decisions.get(this.keyOf(props)) ?? props);
      targets ??= await this.nameTargets(params.refs, params.self, params.ctx);
      const existing = await this.existingNameTargets(plainTextOf(mapped), params.self, targets, params.ctx);
      const linked = linkPlainNames(mapped, [...targets, ...existing]);
      if (linked === doc) continue;
      out[name] = JSON.stringify(linked);
    }
    return out;
  }

  /**
   * After `create_entity` with `ref` succeeded: every record written earlier in
   * the run gets its pending `new:<runHash>:<ref>` links of the target's type
   * replaced with the real id and saved name. Reads the stored fields, patches
   * only the changed ones. Each record is isolated: a failure is logged.
   */
  async fixUpPending(params: {
    ref: string;
    target: Target;
    records: ToolCallRecord[];
    runHash: string;
    ctx: UserContext;
  }): Promise<void> {
    const resolved = await this.lookup({ ...params.target, entityType: params.target.type, alias: "" }, params.ctx);
    if (!resolved) {
      this.logger.warn(
        `fixUpPending: ref "${params.ref}" target ${params.target.type}/${params.target.id} not readable — left pending.`,
      );
      return;
    }

    for (const written of this.writtenOf(params.records)) {
      if (written.type === params.target.type && written.id === params.target.id) continue;
      await this.rewriteRecord(written, params.ctx, "fixUpPending", (props) => {
        const pending = parsePendingId(props.id);
        if (!pending || pending.runHash !== params.runHash || pending.key !== params.ref) return props;
        if (props.entityType !== params.target.type) return props;
        return { id: params.target.id, entityType: params.target.type, alias: resolved.label ?? props.alias };
      });
    }
  }

  /**
   * End of the run: every pending link of this run, in every record the run
   * wrote, is resolved when its ref now has a record of the same type, and
   * flattened to its alias otherwise. Other runs' links are untouched.
   */
  async settleRun(params: { records: ToolCallRecord[]; runHash: string; ctx: UserContext }): Promise<void> {
    const refs = this.refsOf(params.records);
    const allTargets = await this.nameTargets(refs, { type: "" }, params.ctx);
    for (const written of this.writtenOf(params.records)) {
      try {
        const record = await this.registry.get(written.type)?.findRecordById({ id: written.id });
        if (!record) {
          this.logger.warn(`settleRun: ${written.type}/${written.id} not found — skipped.`);
          continue;
        }
        const entity = this.catalog.getEntityDetail(written.type, params.ctx.userModuleIds);
        if (!entity) continue;

        const decisions = new Map<string, MentionReplacement>();
        for (const name of this.richtextFieldsOf(entity)) {
          const value = (record as Record<string, unknown>)[name];
          if (typeof value !== "string") continue;
          const doc = parseBlockNoteDocument(value);
          if (!doc) continue;
          for (const props of collectMentions(doc)) {
            const pending = parsePendingId(props.id);
            if (!pending || pending.runHash !== params.runHash) continue;
            const key = this.keyOf(props);
            if (decisions.has(key)) continue;
            const target = refs.get(pending.key);
            const selfLink = target?.id === written.id && target?.type === written.type;
            if (!target || target.type !== props.entityType || selfLink) {
              decisions.set(key, { text: props.alias });
              continue;
            }
            const found = await this.lookup({ id: target.id, entityType: target.type, alias: props.alias }, params.ctx);
            decisions.set(
              key,
              found
                ? { id: target.id, entityType: target.type, alias: found.label ?? props.alias }
                : { text: props.alias },
            );
          }
        }
        const targets = allTargets.filter(
          (target) => !(target.id === written.id && target.entityType === written.type),
        );
        await this.patchChanged(
          written,
          entity,
          record as Record<string, unknown>,
          (props) => decisions.get(this.keyOf(props)) ?? props,
          params.ctx,
          "settleRun",
          targets,
        );
      } catch (error) {
        this.logger.warn(
          `settleRun: ${written.type}/${written.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  // --- internals -------------------------------------------------------------

  /**
   * Existing records the user can reach whose exact name appears in `text`, minus
   * the record being written and the run's own records. A name carried by two or
   * more records (of any type) is ambiguous and dropped.
   */
  private async existingNameTargets(
    text: string,
    self: { type: string; id?: string },
    runTargets: NameLinkTarget[],
    ctx: UserContext,
  ): Promise<NameLinkTarget[]> {
    let found: Array<{ type: string; id: string; name: string }>;
    try {
      found = await this.search.findNamedInText({
        text,
        companyId: ctx.companyId,
        userModuleIds: ctx.userModuleIds,
        scopeId: ctx.scopeId,
        scopeType: ctx.scopeType,
      });
    } catch (error) {
      this.logger.warn(`existingNameTargets failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
    const runIds = new Set(runTargets.map((target) => target.id));
    const byName = new Map<string, Array<{ type: string; id: string; name: string }>>();
    for (const record of found) {
      if (self.id && record.id === self.id && record.type === self.type) continue;
      if (runIds.has(record.id)) continue;
      byName.set(record.name, [...(byName.get(record.name) ?? []), record]);
    }
    const runNames = new Set(runTargets.map((target) => target.name));
    const targets: NameLinkTarget[] = [];
    for (const [name, records] of byName) {
      if (records.length !== 1 || runNames.has(name)) continue;
      targets.push({ id: records[0].id, entityType: records[0].type, name });
    }
    return targets;
  }

  /**
   * The run's created records a plain-text name may be linked to, each with its
   * saved name, passing the same checks as any link. The record being written is
   * left out.
   */
  private async nameTargets(
    refs: Map<string, Target>,
    self: { type: string; id?: string },
    ctx: UserContext,
  ): Promise<NameLinkTarget[]> {
    const targets: NameLinkTarget[] = [];
    for (const target of refs.values()) {
      if (self.id && target.id === self.id && target.type === self.type) continue;
      const found = await this.lookup({ id: target.id, entityType: target.type, alias: "" }, ctx);
      if (found?.name) targets.push({ id: target.id, entityType: target.type, name: found.name });
    }
    return targets;
  }

  private richtextFieldsOf(entity: CatalogEntity): string[] {
    return entity.fields.filter((field) => field.kind?.type === "richtext").map((field) => field.name);
  }

  private keyOf(props: MentionProps): string {
    return `${props.entityType}\u0000${props.id}\u0000${props.alias}`;
  }

  /** One mention, per the §2 table of the design. */
  private async resolveOne(
    props: MentionProps,
    params: {
      self: { type: string; id?: string; ref?: string };
      refs: Map<string, Target>;
      runHash?: string;
      ctx: UserContext;
    },
  ): Promise<MentionReplacement> {
    const text = { text: props.alias };
    const pending = parsePendingId(props.id);

    if (!pending) {
      if (params.self.id && props.id === params.self.id) return text;
      const found = await this.lookup(props, params.ctx);
      return found ? props : text;
    }

    // Another run's pending link: never touched.
    if (pending.runHash && pending.runHash !== params.runHash) return props;
    if (params.self.ref && pending.key === params.self.ref) return text;
    if (!this.catalog.getEntityDetail(props.entityType, params.ctx.userModuleIds)) return text;

    const target = params.refs.get(pending.key);
    if (target) {
      if (target.type !== props.entityType) return text;
      // A ref that resolves to the record being written is a self link (e.g. an update of the record created with that ref).
      if (params.self.id && target.id === params.self.id && target.type === params.self.type) return text;
      const found = await this.lookup({ id: target.id, entityType: target.type, alias: props.alias }, params.ctx);
      return found ? { id: target.id, entityType: target.type, alias: found.label ?? props.alias } : text;
    }

    if (!params.runHash) return text;
    return { ...props, id: pendingIdOf(params.runHash, pending.key) };
  }

  /**
   * catalog → registry → findRecordById → isInScope. Returns the record's
   * label (summary, name or title) when every check passes, null otherwise.
   */
  private async lookup(props: MentionProps, ctx: UserContext): Promise<{ label?: string; name?: string } | null> {
    const entity = this.catalog.getEntityDetail(props.entityType, ctx.userModuleIds);
    if (!entity) return null;
    const service = this.registry.get(props.entityType);
    if (!service) return null;
    const record = await service.findRecordById({ id: props.id });
    if (!record) return null;
    if (!(await this.scopeGuard.isInScope({ type: props.entityType, id: props.id, ctx }))) return null;
    const fields = record as Record<string, unknown>;
    const name = typeof fields.name === "string" && fields.name ? fields.name : undefined;
    return { label: this.labelOf(entity, record), name };
  }

  private labelOf(entity: CatalogEntity, record: unknown): string | undefined {
    const summary = entity.summary?.(record);
    if (typeof summary === "string" && summary) return summary;
    const r = record as Record<string, unknown>;
    if (typeof r.name === "string" && r.name) return r.name;
    if (typeof r.title === "string" && r.title) return r.title;
    return undefined;
  }

  /** Reads one written record and patches the rich-text fields `fn` changes. Logs and swallows failures. */
  private async rewriteRecord(
    written: Target,
    ctx: UserContext,
    phase: string,
    fn: (props: MentionProps) => MentionReplacement,
  ): Promise<void> {
    try {
      const record = await this.registry.get(written.type)?.findRecordById({ id: written.id });
      if (!record) {
        this.logger.warn(`${phase}: ${written.type}/${written.id} not found — skipped.`);
        return;
      }
      const entity = this.catalog.getEntityDetail(written.type, ctx.userModuleIds);
      if (!entity) return;
      await this.patchChanged(written, entity, record as Record<string, unknown>, fn, ctx, phase);
    } catch (error) {
      this.logger.warn(
        `${phase}: ${written.type}/${written.id} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async patchChanged(
    written: Target,
    entity: CatalogEntity,
    record: Record<string, unknown>,
    fn: (props: MentionProps) => MentionReplacement,
    ctx: UserContext,
    phase: string,
    nameTargets: NameLinkTarget[] = [],
  ): Promise<void> {
    const attributes: Record<string, unknown> = {};
    for (const name of this.richtextFieldsOf(entity)) {
      const value = record[name];
      if (typeof value !== "string") continue;
      const doc = parseBlockNoteDocument(value);
      if (!doc) continue;
      const mapped = linkPlainNames(mapMentions(doc, fn), nameTargets);
      const serialised = JSON.stringify(mapped);
      if (serialised !== JSON.stringify(doc)) attributes[name] = serialised;
    }
    if (Object.keys(attributes).length === 0) return;
    const service = this.registry.get(written.type);
    if (!service) return;
    const allowed = this.permissions
      ? await this.permissions.can({
          userId: ctx.userId,
          moduleId: entity.moduleId,
          action: "update",
          companyId: ctx.companyId,
        })
      : false;
    if (!allowed) {
      this.logger.warn(`${phase}: ${written.type}/${written.id} skipped — no update permission.`);
      return;
    }
    await service.patchFromDTO({
      data: await service.restrictWrites({ type: written.type, id: written.id, attributes }),
    });
  }
}

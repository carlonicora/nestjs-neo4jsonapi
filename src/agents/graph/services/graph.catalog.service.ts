import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import {
  CatalogEntity,
  CatalogField,
  CatalogRelationship,
  CatalogScope,
  CatalogScopeHop,
} from "../interfaces/graph.catalog.interface";
import type { OperatorRelatedLinkWriter } from "../interfaces/related-link-writer.interface";
import {
  ChatScopeDeclaration,
  ChatWritableConfig,
  EntityTenancy,
  FieldKind,
} from "../../../common/interfaces/entity.schema.interface";
import type { DetailFieldDef } from "../../../common/interfaces/detail.fields.source.interface";
import { ownerMeta } from "../../../foundations/user/entities/user.meta";
import { scopeKeyOf } from "./writable.rules";

const FILTERABLE_TYPES = new Set(["string", "number", "boolean", "date", "datetime", "time"]);
const SORTABLE_TYPES = new Set(["string", "number", "date", "datetime", "time"]);

function renderFieldKindMarker(kind: FieldKind | undefined): string {
  if (!kind) return "";
  if (kind.type === "money") {
    const minor = kind.minorUnits ?? 2;
    const factor = minor === 0 ? "1" : `10^${minor}`;
    return `, money [integer stored in minor units (${minor} decimals); divide by ${factor} to display]`;
  }
  if (kind.type === "integer") {
    return ", integer [whole number; never a fraction]";
  }
  if (kind.type === "richtext") {
    // Consistent with describe_entity's `format: "markdown"` and the write
    // tools' RICHTEXT_HINT: read as markdown, written as markdown.
    return ", richtext [markdown; read and written as markdown, stored as a document]";
  }
  return "";
}

/**
 * Provided by the library bootstrap layer. Must return the full list of registered
 * entity descriptors (including their `moduleId` — the stable UUID of the `(Module)`
 * node in Neo4j, supplied by the feature module at `graphRegistry.register()` time).
 */
export interface DescriptorSource {
  loadAll(): Array<{
    model: { type: string; nodeName: string; labelName: string };
    description?: string;
    moduleId: string;
    /** `false` for a descriptor declared `isCompanyScoped: false`. */
    isCompanyScoped: boolean;
    /** Tenant rule of an unscoped descriptor (see EntitySchemaInput.tenancy). */
    tenancy?: EntityTenancy;
    /**
     * `true` for an `isProjection: true` descriptor: its fields are columns a custom query
     * returns, not properties of the label, so it never enters the catalog.
     */
    isProjection?: boolean;
    fields: Record<string, { type: string; description?: string; kind?: FieldKind; restrictedTo?: string }>;
    relationships: Record<
      string,
      {
        model: { type: string; nodeName: string; labelName: string };
        direction: "in" | "out";
        relationship: string;
        cardinality: "one" | "many";
        description?: string;
        reverse?: { name: string; description: string; cardinality?: "one" | "many" };
        /** JSON:API `relationships` key override; the descriptor key when absent. */
        dtoKey?: string;
        /** Set when the value is filled from CLS instead of the DTO. */
        contextKey?: string;
        /** Values stored on the edge (edge properties). */
        fields?: { name: string; type: string; required?: boolean; restrictedTo?: string }[];
        /** Never written by the generic descriptor-driven paths. */
        readOnly?: boolean;
      }
    >;
    chat?: {
      summary?: (d: any) => string;
      textSearchFields?: string[];
      list?: string[];
      scope?: ChatScopeDeclaration | ChatScopeDeclaration[];
      /** Reference data: visible in every scoped run. Mutually exclusive with `scope`. */
      scopeShared?: boolean;
      /** Scope decided by the type's own service. Mutually exclusive with `scope` and `scopeShared`. */
      scopeByService?: { rootType: string };
      writable?: boolean | ChatWritableConfig;
      /** Compile a polymorphic chat-only "related" traversal (RELATES_TO, both directions). */
      related?: boolean;
      /** Fields present only on read_entity, filled by the service's DetailFieldsSource. */
      detailFields?: Record<string, DetailFieldDef>;
      /** Personal communication: resolve_entity skips the type unless listed in `types`. */
      personal?: boolean;
      /** AI-written fields, emitted as `generated` by the tool formatter. */
      generatedFields?: string[];
    };
    bridge?: { materialiseTo: string[] };
  }>;
}

/** Per-type raw material the scope compiler walks. Built during catalog pass 1. */
interface ScopeSource {
  entity: CatalogEntity;
  /**
   * A descriptor relationship key, "self", or an inline hop (not a relationship);
   * or a list of keys / inline hops for several scope paths to the same root.
   */
  scopeKey?: ChatScopeDeclaration | ChatScopeDeclaration[];
  /** `chat.scopeByService`: the scope root whose membership the type's service decides. */
  scopeByService?: { rootType: string };
  /** `chat.scopeShared`, kept here so the scope compiler can reject it beside `scopeByService`. */
  scopeShared?: boolean;
  relationships: Record<string, any>;
}

@Injectable()
export class GraphCatalogService implements OnApplicationBootstrap {
  private readonly logger = new Logger(GraphCatalogService.name);
  private entities = new Map<string, CatalogEntity>();
  /** Keyed by `moduleId` (UUID), value is the pre-rendered text fragment. */
  private renderedByModuleId = new Map<string, string>();

  /**
   * `relatedLinkWriter` is the app's optional page-link writer: when bound, the
   * `related` relationship of every type it lists is compiled `createOnly`.
   */
  constructor(
    private readonly source: DescriptorSource,
    private readonly relatedLinkWriter?: OperatorRelatedLinkWriter,
  ) {}

  onApplicationBootstrap() {
    this.buildCatalog();
  }

  buildCatalog(): void {
    this.entities.clear();
    this.renderedByModuleId.clear();

    const all = this.source.loadAll();
    const byType = new Map(all.map((d) => [d.model.type, d]));
    // A projection never describes its label: its fields are query columns, not stored properties.
    const descriptors = all.filter(
      (d) => typeof d.description === "string" && d.description.length && d.tenancy !== "internal" && !d.isProjection,
    );

    // Tenancy gate: no unscoped type reaches the catalog without an explicit tenant rule,
    // and a `via` rule must land on a company-scoped type (its rows carry BELONGS_TO).
    for (const d of descriptors) {
      if (d.isCompanyScoped !== false) continue;
      if (!d.tenancy) {
        throw new Error(
          `Entity "${d.model.type}" is not company-scoped and has a description, so it must declare "tenancy" ("global" | "self" | "internal" | { via: "<relationship key>" }).`,
        );
      }
      if (typeof d.tenancy === "object") {
        const via = d.tenancy.via;
        const rel = d.relationships[via];
        if (!rel) {
          throw new Error(`tenancy.via "${via}" on ${d.model.type} is not a relationship on this descriptor.`);
        }
        const target = byType.get(rel.model.type);
        // Accepted targets: a company-scoped type (rows carry BELONGS_TO) or the company
        // itself (`tenancy: "self"`, matched directly by the repository predicate).
        if (!target || (target.isCompanyScoped === false && target.tenancy !== "self")) {
          throw new Error(
            `tenancy.via "${via}" on ${d.model.type} points at ${rel.model.type}, which is not company-scoped${target ? "" : " (not registered)"}.`,
          );
        }
      }
    }

    /** Raw scope material, keyed by JSON:API type. Consumed by pass 1b. */
    const scopeSources = new Map<string, ScopeSource>();

    // Pass 1: create CatalogEntity for every described descriptor (fields + forward relationships).
    for (const d of descriptors) {
      const fields: CatalogField[] = Object.entries(d.fields)
        .filter(([, def]) => typeof def.description === "string" && def.description.length)
        .map(([name, def]) => ({
          name,
          type: def.type,
          description: def.description!,
          filterable: FILTERABLE_TYPES.has(def.type),
          sortable: SORTABLE_TYPES.has(def.type),
          ...(def.kind ? { kind: def.kind } : {}),
          ...(def.restrictedTo ? { restrictedTo: def.restrictedTo } : {}),
        }));

      if (d.chat?.list) {
        const described = new Set(fields.map((f) => f.name));
        for (const name of d.chat.list) {
          if (!described.has(name)) {
            throw new Error(
              `Entity "${d.model.type}" declares chat.list field "${name}", which is not a described field on it.`,
            );
          }
        }
      }

      const detailFields: CatalogField[] = [];
      for (const [name, def] of Object.entries(d.chat?.detailFields ?? {})) {
        if (Object.prototype.hasOwnProperty.call(d.fields, name)) {
          throw new Error(
            `Entity "${d.model.type}" declares detail field "${name}", which collides with a field of the same name.`,
          );
        }
        detailFields.push({ name, type: def.type, description: def.description, filterable: false, sortable: false });
      }

      const relationships: CatalogRelationship[] = [];
      for (const [name, rel] of Object.entries(d.relationships)) {
        if (!rel.description) continue;
        relationships.push({
          name,
          dtoKey: rel.dtoKey ?? name,
          sourceType: d.model.type,
          targetType: rel.model.type,
          cardinality: rel.cardinality,
          description: rel.description,
          cypherDirection: rel.direction,
          cypherLabel: rel.relationship,
          isReverse: false,
          ...(rel.fields?.length
            ? {
                edgeFields: rel.fields.map((field) => ({
                  name: field.name,
                  type: field.type,
                  required: field.required === true,
                  ...(field.restrictedTo ? { restrictedTo: field.restrictedTo } : {}),
                })),
              }
            : {}),
          ...(rel.readOnly ? { readOnly: true as const } : {}),
        });
      }

      // The owner edge is deliberately UNDESCRIBED (the assistant has no reason to
      // read or write it), so the loop above never sees it: this lookup scans the
      // full descriptor relationship set instead.
      const ownerEntry = Object.entries(d.relationships).find(
        ([, rel]) => rel.model.nodeName === ownerMeta.nodeName && !rel.contextKey,
      );

      if (d.chat?.related) {
        relationships.push({
          name: "related",
          dtoKey: "related",
          sourceType: d.model.type,
          targetType: "*",
          cardinality: "many",
          description: "Records linked to this one by mentions or user-drawn links. Results carry their own type.",
          cypherDirection: "out",
          cypherLabel: "RELATES_TO",
          isReverse: false,
          polymorphic: true,
          ...(this.relatedLinkWriter?.types.includes(d.model.type) ? { createOnly: true as const } : {}),
        });
      }

      // `writable` stays a plain boolean for BOTH forms — every caller that only
      // asks "may this type be written at all?" keeps working unchanged. The
      // object form additionally compiles its allow-lists; an omitted
      // `relationships` means none, so it compiles to `[]`, never to undefined
      // (which is the legacy "all of them").
      const writableConfig: ChatWritableConfig | undefined =
        d.chat?.writable && typeof d.chat.writable === "object" ? d.chat.writable : undefined;

      const entity: CatalogEntity = {
        type: d.model.type,
        moduleId: d.moduleId,
        description: d.description!,
        fields,
        relationships,
        summary: d.chat?.summary,
        textSearchFields: d.chat?.textSearchFields,
        nodeName: d.model.nodeName,
        labelName: d.model.labelName,
        personal: d.chat?.personal === true,
        generatedFields: [...(d.chat?.generatedFields ?? [])],
        ...(ownerEntry
          ? {
              owner: {
                key: ownerEntry[0],
                dtoKey: ownerEntry[1].dtoKey ?? ownerEntry[0],
                type: ownerEntry[1].model.type,
              },
            }
          : {}),
        ...(d.bridge ? { bridge: { materialiseTo: [...d.bridge.materialiseTo] } } : {}),
        ...(d.chat?.writable ? { writable: true } : {}),
        ...(d.chat?.scopeShared ? { scopeShared: true } : {}),
        ...(writableConfig
          ? {
              writableFields: [...(writableConfig.fields ?? [])],
              writableRelationships: [...(writableConfig.relationships ?? [])],
              ...(writableConfig.linksOnly ? { linksOnly: true } : {}),
              ...(writableConfig.single?.length ? { singleRelationships: [...writableConfig.single] } : {}),
            }
          : {}),
        ...(d.chat?.list ? { list: [...d.chat.list] } : {}),
        ...(detailFields.length ? { detailFields } : {}),
      };

      this.entities.set(d.model.type, entity);
      scopeSources.set(d.model.type, {
        entity,
        scopeKey: d.chat?.scope,
        ...(d.chat?.scopeByService ? { scopeByService: { rootType: d.chat.scopeByService.rootType } } : {}),
        ...(d.chat?.scopeShared ? { scopeShared: true } : {}),
        relationships: d.relationships ?? {},
      });
    }

    // Pass 1a: drop every forward relationship whose target type is not itself
    // catalogued. The assistant cannot read such a type, so telling it the edge
    // exists would send it traversing into records no tool can return. Runs once
    // every catalogued type is known; the descriptor itself is left untouched.
    // Polymorphic traversals have no single target type and are kept.
    // The dropped names are remembered so the bridge pass below can tell a
    // `materialiseTo` entry pointing at an uncatalogued target (dropped softly)
    // from one naming a relationship that never existed (a misconfiguration).
    const droppedByType = new Map<string, Set<string>>();
    for (const entity of this.entities.values()) {
      entity.relationships = entity.relationships.filter((relationship) => {
        if (relationship.polymorphic || this.entities.has(relationship.targetType)) return true;
        this.logger.warn(
          `Relationship "${entity.type}.${relationship.name}" dropped: target ${relationship.targetType} not catalogued.`,
        );
        const dropped = droppedByType.get(entity.type) ?? new Set<string>();
        dropped.add(relationship.name);
        droppedByType.set(entity.type, dropped);
        return false;
      });
    }

    // Pass 1b: resolve every declared chat.scope into a Cypher-ready hop chain.
    for (const entity of this.entities.values()) {
      entity.scope = this.compileScope(entity.type, scopeSources);
      if (entity.scopeShared && entity.scope) {
        throw new Error(
          `Entity "${entity.type}" declares both chat.scopeShared and chat.scope. ` +
            `A shared type is reference data visible in every scoped run, so it cannot belong to one scope root.`,
        );
      }
      if (entity.scopeShared && entity.writable) {
        throw new Error(
          `Entity "${entity.type}" is chat.writable but declares chat.scopeShared. ` +
            `Shared reference data is read-only for the assistant.`,
        );
      }
      if (entity.writable && entity.scope?.alternativePaths?.length) {
        throw new Error(
          `Entity "${entity.type}" is chat.writable but declares several scope paths. ` +
            `Generic write tools pin a new record to its scope root through one descriptor relationship.`,
        );
      }
      if (entity.writable && entity.scope?.path[0]?.inline) {
        throw new Error(
          `Entity "${entity.type}" is chat.writable but its scope is an inline hop. ` +
            `Generic write tools pin a new record to its scope root through a descriptor relationship, which an inline hop is not.`,
        );
      }
      if (entity.writable && (entity.scope?.path.length ?? 0) !== 1) {
        throw new Error(
          `Entity "${entity.type}" is chat.writable but is not exactly one hop from its scope root. ` +
            `Generic write tools inject the scope relationship directly and cannot do so across multiple hops.`,
        );
      }
    }

    // Pass 2: materialise reverse relationships on target entities.
    for (const d of descriptors) {
      for (const [name, rel] of Object.entries(d.relationships)) {
        if (!rel.description || !rel.reverse) continue;
        const target = this.entities.get(rel.model.type);
        if (!target) {
          this.logger.warn(`Reverse relationship "${rel.reverse.name}" dropped: target ${rel.model.type} not visible.`);
          continue;
        }
        const collision = target.relationships.find((r) => r.name === rel.reverse!.name);
        if (collision) {
          throw new Error(
            `Conflicting reverse relationship name "${rel.reverse.name}" on ${rel.model.type}: ` +
              `already defined by ${collision.sourceType}.${collision.name}`,
          );
        }
        target.relationships.push({
          name: rel.reverse.name,
          // A reverse relationship has no edge on this side and is never written,
          // so its DTO key is simply its own name.
          dtoKey: rel.reverse.name,
          sourceType: rel.model.type,
          targetType: d.model.type,
          // The reverse side's declared cardinality. An undeclared reverse is
          // "many": the forward cardinality cannot tell how many source records
          // reach one target, and "many" never hides a record. A true one-to-one
          // declares "one".
          cardinality: rel.reverse.cardinality ?? "many",
          description: rel.reverse.description,
          cypherDirection: rel.direction === "out" ? "in" : "out",
          cypherLabel: rel.relationship,
          isReverse: true,
          inverseKey: name,
        });
      }
    }

    // Pass 2b: validate the object form of chat.writable. Runs AFTER pass 2 so a
    // listed relationship is checked against the FULL relationship set, reverse
    // ones included — naming a reverse relationship is exactly the mistake this
    // has to catch, and before pass 2 it would look like an unknown name.
    this.validateWritableAllowLists();

    // Pass 3: render per-moduleId text fragments.
    const byModuleId = new Map<string, CatalogEntity[]>();
    for (const e of this.entities.values()) {
      const list = byModuleId.get(e.moduleId) ?? [];
      list.push(e);
      byModuleId.set(e.moduleId, list);
    }
    for (const [moduleId, list] of byModuleId.entries()) {
      this.renderedByModuleId.set(moduleId, this.renderModule(moduleId, list));
    }
    // Pass 4: validate bridges against the resolved catalog (cross-type checks).
    // Soft validation: a missing relationship name is a misconfiguration we should
    // surface loudly (throw), but a missing TARGET type just means the target
    // descriptor lacks a top-level description and was filtered out. Drop that
    // name from materialiseTo with a warn, so boot proceeds and the bridge still
    // fanouts to the relationships whose targets ARE in the catalog.
    for (const e of this.entities.values()) {
      if (!e.bridge) continue;
      const reachable: string[] = [];
      for (const relName of e.bridge.materialiseTo) {
        const rel = e.relationships.find((r) => r.name === relName);
        if (!rel && droppedByType.get(e.type)?.has(relName)) {
          this.logger.warn(
            `Bridge "${e.type}" materialises to "${relName}", but its target type is missing from the catalog ` +
              `(likely a missing description on the target descriptor). Dropping "${relName}" from materialiseTo at runtime.`,
          );
          continue;
        }
        if (!rel) {
          throw new Error(
            `Bridge "${e.type}" lists materialiseTo "${relName}", but no such relationship exists on it.`,
          );
        }
        const target = this.entities.get(rel.targetType);
        if (!target) {
          this.logger.warn(
            `Bridge "${e.type}" materialises to "${relName}" → "${rel.targetType}", ` +
              `but that target type is missing from the catalog (likely a missing description on the target descriptor). ` +
              `Dropping "${relName}" from materialiseTo at runtime.`,
          );
          continue;
        }
        reachable.push(relName);
      }
      e.bridge = { materialiseTo: reachable };
    }

    this.logger.log(
      `Graph catalog built: ${this.entities.size} entities, ${byModuleId.size} modules: ${JSON.stringify(Array.from(this.entities.values()).map((e) => ({ type: e.type, moduleId: e.moduleId, isBridge: !!e.bridge })))}`,
    );
  }

  /**
   * A `chat.writable` object form names exactly what the assistant may write, so
   * a typo in it silently narrows the assistant instead of failing — the model is
   * simply told a field is not writable and gives up. Every listed name is
   * therefore checked at boot, in the same style as the writable/scope check
   * above: a misconfiguration is a boot failure, never a runtime surprise.
   */
  private validateWritableAllowLists(): void {
    for (const entity of this.entities.values()) {
      if (!entity.writableFields && !entity.writableRelationships) continue;

      if (entity.linksOnly && entity.writableFields?.length) {
        throw new Error(
          `Entity "${entity.type}" declares chat.writable linksOnly with fields; a links-only type has no writable fields.`,
        );
      }

      const described = new Set(entity.fields.map((field) => field.name));
      for (const name of entity.writableFields ?? []) {
        if (!described.has(name)) {
          throw new Error(
            `Entity "${entity.type}" declares chat.writable field "${name}", which is not a described field on it.`,
          );
        }
      }

      const scopeKey = scopeKeyOf(entity);
      for (const name of entity.writableRelationships ?? []) {
        const relationship = entity.relationships.find((candidate) => candidate.name === name);
        if (!relationship) {
          throw new Error(
            `Entity "${entity.type}" declares chat.writable relationship "${name}", which is not a catalogued relationship on it.`,
          );
        }
        if (relationship.isReverse || relationship.polymorphic || relationship.readOnly) {
          throw new Error(
            `Entity "${entity.type}" declares chat.writable relationship "${name}", which is read-only and cannot be written.`,
          );
        }
        if (name === scopeKey) {
          throw new Error(
            `Entity "${entity.type}" declares chat.writable relationship "${name}", which is the scope relationship and cannot be changed.`,
          );
        }
      }

      const listed = new Set(entity.writableRelationships ?? []);
      for (const name of entity.singleRelationships ?? []) {
        if (!listed.has(name)) {
          throw new Error(
            `Entity "${entity.type}" declares chat.writable single "${name}", which is not in its writable relationships.`,
          );
        }
      }
    }
  }

  /**
   * Resolve `chat.scope` into a Cypher-ready chain of hops ending at a
   * `chat.scope === "self"` root. Runs once, at catalog build time: a chain
   * that cannot be resolved is a configuration error, and an entity that is
   * catalogued but unscoped would be reachable across every scope root.
   */
  private compileScope(type: string, byType: Map<string, ScopeSource>): CatalogScope | undefined {
    const start = byType.get(type);

    if (start?.scopeByService) {
      return this.compileServiceScope(type, start, byType);
    }

    if (!start?.scopeKey) return undefined;

    if (start.scopeKey === "self") {
      return { path: [], rootType: type, rootLabel: start.entity.labelName };
    }

    const compiled = this.compileScopePaths(type, type, new Set([type]), byType);
    const [path, ...alternativePaths] = compiled.paths;
    return {
      path,
      rootType: compiled.rootType,
      rootLabel: compiled.rootLabel,
      ...(alternativePaths.length ? { alternativePaths } : {}),
    };
  }

  /**
   * Every scope path from `currentType` to its root, each as an ordered hop list.
   * A type may declare several paths (an array `chat.scope`); a path may run
   * through a type that itself declares several, which expands into one compiled
   * path per path of that type, unless the hop pins one with `onlyThrough`.
   * All paths must end at the same root.
   */
  private compileScopePaths(
    origin: string,
    currentType: string,
    seen: Set<string>,
    byType: Map<string, ScopeSource>,
  ): { paths: CatalogScopeHop[][]; rootType: string; rootLabel: string } {
    const current = byType.get(currentType);
    if (!current?.scopeKey) {
      throw new Error(
        `Scope chain for "${origin}" never reaches a scope root: "${currentType}" declares no chat.scope.`,
      );
    }
    if (current.scopeKey === "self") {
      return { paths: [[]], rootType: currentType, rootLabel: current.entity.labelName };
    }

    const declared = Array.isArray(current.scopeKey) ? current.scopeKey : [current.scopeKey];
    if (declared.length === 0) {
      throw new Error(`Entity "${currentType}" declares an empty chat.scope list.`);
    }
    if (declared.includes("self")) {
      // A one-element ["self"] is a root like "self"; "self" beside other paths is not.
      if (declared.length === 1) return { paths: [[]], rootType: currentType, rootLabel: current.entity.labelName };
      throw new Error(`Entity "${currentType}": "self" cannot be one of several scope paths.`);
    }

    const paths: CatalogScopeHop[][] = [];
    let root: { rootType: string; rootLabel: string } | undefined;

    for (const entry of declared) {
      let hop: CatalogScopeHop;
      if (typeof entry === "object") {
        // Inline hop: a scope path only. Never added to `relationships`, never
        // read by repositories, never serialised.
        hop = {
          key: "",
          dtoKey: "",
          cypherLabel: entry.relationship,
          cypherDirection: entry.direction,
          targetLabel: entry.model.labelName,
          targetType: entry.model.type,
          inline: true,
        };
      } else {
        const rel = current.relationships[entry];
        if (!rel) {
          throw new Error(`Scope chain for "${origin}" is broken: "${currentType}" has no relationship "${entry}".`);
        }
        hop = {
          key: entry,
          dtoKey: rel.dtoKey ?? entry,
          cypherLabel: rel.relationship,
          cypherDirection: rel.direction,
          targetLabel: rel.model.labelName,
          targetType: rel.model.type,
        };
      }

      if (seen.has(hop.targetType)) {
        throw new Error(`Scope chain for "${origin}" contains a cycle at "${hop.targetType}".`);
      }

      const next = this.compileScopePaths(origin, hop.targetType, new Set([...seen, hop.targetType]), byType);
      let tails = next.paths;
      if (typeof entry === "object" && entry.onlyThrough !== undefined) {
        tails = tails.filter((tail) => tail.length > 0 && tail[0].cypherLabel === entry.onlyThrough);
        if (tails.length === 0) {
          throw new Error(
            `Entity "${currentType}": onlyThrough "${entry.onlyThrough}" matches none of the scope paths of "${hop.targetType}".`,
          );
        }
      }

      if (root && root.rootType !== next.rootType) {
        throw new Error(
          `Scope paths of "${origin}" end at different roots: "${root.rootType}" and "${next.rootType}".`,
        );
      }
      root ??= { rootType: next.rootType, rootLabel: next.rootLabel };

      for (const tail of tails) paths.push([hop, ...tail]);
    }

    return { paths, rootType: root!.rootType, rootLabel: root!.rootLabel };
  }

  /**
   * `chat.scopeByService`: the type's scope edge does not exist in the app
   * database, so membership of a scope root is decided by the type's own service
   * (`ExternalEntitySource.filterInScope`). It compiles to an empty path flagged
   * `viaService`; `ScopeGuard` delegates to the service for it.
   */
  private compileServiceScope(type: string, start: ScopeSource, byType: Map<string, ScopeSource>): CatalogScope {
    const rootType = start.scopeByService!.rootType;
    if (start.scopeKey) {
      throw new Error(
        `Entity "${type}" declares both chat.scopeByService and chat.scope. ` +
          `A type's scope is decided either by a Cypher path or by its service, not both.`,
      );
    }
    if (start.scopeShared) {
      throw new Error(
        `Entity "${type}" declares both chat.scopeByService and chat.scopeShared. ` +
          `A shared type is reference data visible in every scoped run, so it cannot belong to one scope root.`,
      );
    }
    const root = byType.get(rootType);
    const rootKey = Array.isArray(root?.scopeKey) && root.scopeKey.length === 1 ? root.scopeKey[0] : root?.scopeKey;
    if (!root || rootKey !== "self") {
      throw new Error(
        `Scope chain for "${type}" never reaches a scope root: chat.scopeByService names "${rootType}", ` +
          `which is not a catalogued type declaring chat.scope "self".`,
      );
    }
    return { path: [], rootType, rootLabel: root.entity.labelName, viaService: true };
  }

  private renderModule(moduleId: string, list: CatalogEntity[]): string {
    const entityBlocks = list.map((e) => {
      // Restricted fields never reach the shared module text: it is the same for
      // every user of the module. A holder sees them through getEntityDetail.
      const shownFields = e.fields.filter((f) => !f.restrictedTo);
      const fieldLines = shownFields.length
        ? shownFields
            .map((f) => {
              const kindMarker = renderFieldKindMarker(f.kind);
              return `    - ${f.name} (${f.type}${kindMarker}${f.sortable ? ", sortable" : ""}${f.filterable ? ", filterable" : ""})`;
            })
            .join("\n")
        : "    (no described fields)";
      return `- **${e.type}** — ${e.description}\n  fields:\n${fieldLines}`;
    });
    const relLines: string[] = [];
    for (const e of list) {
      for (const r of e.relationships) {
        if (r.isReverse) continue; // forward-only in the rendered map; reverse names appear in the bracket pair
        const forwardName = r.name;
        // Polymorphic traversals have no single target type: render `(*)` and never
        // look for a reverse counterpart (there is no target descriptor to carry one).
        const renderedTarget = r.polymorphic ? "*" : r.targetType;
        const reverse = r.polymorphic
          ? undefined
          : this.entities
              .get(r.targetType)
              ?.relationships.find(
                (x) => x.isReverse && x.sourceType === r.targetType && x.cypherLabel === r.cypherLabel,
              );
        const names = reverse
          ? `${e.type}.${forwardName} / ${r.targetType}.${reverse.name}`
          : `${e.type}.${forwardName}`;
        relLines.push(`(${e.type}) --> (${renderedTarget})  [${names}]  — ${r.description}`);
      }
    }
    return [
      `## Entities (module=${moduleId})`,
      entityBlocks.join("\n"),
      "",
      `## Relationships (module=${moduleId})`,
      relLines.join("\n"),
    ].join("\n");
  }

  getMapFor(userModuleIds: string[]): string {
    if (!userModuleIds.length) {
      this.logger.warn(`getMapFor: empty userModuleIds`);
      return "";
    }
    const accessible = new Set(userModuleIds);
    const registeredModuleIds = new Set(Array.from(this.entities.values()).map((e) => e.moduleId));
    const matchedModuleIds = userModuleIds.filter((m) => this.renderedByModuleId.has(m));
    const unmatchedUserModuleIds = userModuleIds.filter((m) => !this.renderedByModuleId.has(m));
    this.logger.log(
      `getMapFor: userModuleIds=${JSON.stringify(userModuleIds)} registeredModuleIds=${JSON.stringify(Array.from(registeredModuleIds))} matched=${JSON.stringify(matchedModuleIds)} unmatched=${JSON.stringify(unmatchedUserModuleIds)}`,
    );
    const sections: string[] = [];
    for (const m of userModuleIds) {
      const fragment = this.renderedByModuleId.get(m);
      if (!fragment) continue;
      sections.push(this.filterCrossModule(fragment, accessible));
    }
    return sections.join("\n\n");
  }

  private filterCrossModule(fragment: string, accessibleModuleIds: Set<string>): string {
    // Relationship lines: "(srcType) --> (targetType)  [..]". Drop if targetType's moduleId is inaccessible.
    const lines = fragment.split("\n");
    const out: string[] = [];
    for (const line of lines) {
      const match = line.match(/^\(\w+\)\s+-->\s+\(([\w*]+)\)/);
      if (!match) {
        out.push(line);
        continue;
      }
      const targetType = match[1];
      // Polymorphic lines have no single target type, so there is no module to
      // check them against: they are always in scope for the source's module.
      if (targetType === "*") {
        out.push(line);
        continue;
      }
      const target = this.entities.get(targetType);
      if (target && accessibleModuleIds.has(target.moduleId)) out.push(line);
    }
    return out.join("\n");
  }

  /**
   * Returns a flat type index for the given user modules: one line per accessible
   * entity, in the form `- <type> — <description>`. No fields, no relationships.
   *
   * Used as the lightweight planner catalog and as the slim graph-node prompt body
   * (the LLM fetches per-type schema on demand via `describe_entity`).
   */
  getTypeIndexFor(userModuleIds: string[]): string {
    if (!userModuleIds.length) return "";
    const accessible = new Set(userModuleIds);
    const lines: string[] = [];
    for (const e of this.entities.values()) {
      if (!accessible.has(e.moduleId)) continue;
      const marker = e.bridge ? ` (bridge → ${e.bridge.materialiseTo.join(", ")})` : "";
      lines.push(`- ${e.type} — ${e.description}${marker}`);
    }
    return lines.join("\n");
  }

  /**
   * Returns the accessible entity-type names for a user's modules. Used by the
   * tool layer to compute "Did you mean" suggestions for unknown types.
   */
  getAccessibleTypes(userModuleIds: string[]): string[] {
    if (!userModuleIds.length) return [];
    const accessible = new Set(userModuleIds);
    const out: string[] = [];
    for (const e of this.entities.values()) {
      if (accessible.has(e.moduleId)) out.push(e.type);
    }
    return out;
  }

  getAllChatEnabledEntities(): CatalogEntity[] {
    const out: CatalogEntity[] = [];
    for (const e of this.entities.values()) {
      if (e.textSearchFields?.length) out.push(e);
    }
    return out;
  }

  /**
   * EVERY catalogued entity, unfiltered by module access.
   *
   * Deliberately not `getAccessibleTypes`: this feeds the SCOPE predicate, and
   * scope and permission are different questions. A type the caller cannot
   * reach is already excluded by the permission layer; leaving it out of the
   * scope predicate as well would silently narrow retrieval for reasons that
   * have nothing to do with which project the run is in.
   */
  getAllEntities(): CatalogEntity[] {
    return Array.from(this.entities.values());
  }

  hasType(type: string): boolean {
    return this.entities.has(type);
  }

  getEntityDetail(type: string, userModuleIds: string[]): CatalogEntity | null {
    const e = this.entities.get(type);
    if (!e) return null;
    if (!userModuleIds.includes(e.moduleId)) return null;
    return this.visibleTo(e, userModuleIds);
  }

  /**
   * The entity as a user holding `userModuleIds` may see it: fields and edge fields
   * whose `restrictedTo` module the user does not hold are dropped, and so are their
   * names in `list` and `writableFields`. Returns the stored entity itself when
   * nothing is dropped.
   */
  private visibleTo(entity: CatalogEntity, userModuleIds: string[]): CatalogEntity {
    const hidden = (f: { restrictedTo?: string }) => !!f.restrictedTo && !userModuleIds.includes(f.restrictedTo);
    const hiddenFields = new Set(entity.fields.filter(hidden).map((f) => f.name));
    const touchesEdges = entity.relationships.some((r) => r.edgeFields?.some(hidden));
    if (!hiddenFields.size && !touchesEdges) return entity;

    const shown = (name: string) => !hiddenFields.has(name);
    return {
      ...entity,
      fields: entity.fields.filter((f) => shown(f.name)),
      relationships: touchesEdges
        ? entity.relationships.map((r) =>
            r.edgeFields?.some(hidden) ? { ...r, edgeFields: r.edgeFields.filter((f) => !hidden(f)) } : r,
          )
        : entity.relationships,
      ...(entity.list ? { list: entity.list.filter(shown) } : {}),
      ...(entity.writableFields ? { writableFields: entity.writableFields.filter(shown) } : {}),
    };
  }
}

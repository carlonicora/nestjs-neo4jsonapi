import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  FIGURE_DEFINITIONS,
  FigureBinding,
  FigureDefinition,
  FigureFilter,
  FigureMeasure,
  FigureSplit,
} from "../interfaces/figure.interface";

/**
 * The figure catalogue an app contributes through `FIGURE_DEFINITIONS`, cut to
 * what one reader in one thread may ask (spec C10, C19).
 */
@Injectable()
export class FigureRegistry {
  private readonly byId = new Map<string, FigureDefinition>();

  constructor(@Optional() @Inject(FIGURE_DEFINITIONS) definitions?: FigureDefinition[]) {
    for (const definition of definitions ?? []) {
      if (this.byId.has(definition.id)) {
        throw new Error(`A FIGURE_DEFINITIONS contribution must not reuse the id ${definition.id}`);
      }
      this.byId.set(definition.id, definition);
    }
  }

  get(id: string): FigureDefinition | undefined {
    return this.byId.get(id);
  }

  /** True when any definition declares it covers the type, whoever asks (spec C20's plain-total warning). */
  covers(type: string): boolean {
    for (const definition of this.byId.values()) if (definition.covers.includes(type)) return true;
    return false;
  }

  /**
   * Every module a definition restricts something to (measures, warnings, filters) or a split
   * requires, across the whole catalogue: the modules whose field-access answer decides what a
   * reader is offered (spec C10).
   */
  restrictionModules(): string[] {
    const modules = new Set<string>();
    for (const definition of this.byId.values()) {
      for (const measure of definition.measures) if (measure.restrictedTo) modules.add(measure.restrictedTo);
      for (const split of definition.splits) if (split.requiresModule) modules.add(split.requiresModule);
      for (const rule of definition.rowFlagWarnings) if (rule.restrictedTo) modules.add(rule.restrictedTo);
      for (const filter of definition.filters) {
        const moduleId = filterModule(filter);
        if (moduleId) modules.add(moduleId);
      }
    }
    return [...modules];
  }

  /**
   * The figures this reader may ask in this thread, each a copy without the
   * measures, filters and splits whose module the reader lacks.
   * - `"unreadable"` binding: nothing (C19).
   * - a bound record: only figures whose `boundTo` lists its type.
   * - `null`: every figure whose module the reader holds.
   */
  offered(params: { userModuleIds: string[]; bound: FigureBinding }): FigureDefinition[] {
    if (params.bound === "unreadable") return [];
    const bound = params.bound;
    return Array.from(this.byId.values())
      .filter((definition) => params.userModuleIds.includes(definition.moduleId))
      .filter((definition) => !bound || definition.boundTo.some((rule) => rule.type === bound.type))
      .map((definition) => restrictDefinition(definition, params.userModuleIds));
  }

  /** Plain-text catalogue of the given figures for a tool description, without anything the reader may not see. */
  describe(definitions: FigureDefinition[], userModuleIds: string[]): string {
    return definitions
      .filter((definition) => userModuleIds.includes(definition.moduleId))
      .map((definition) => describeDefinition(restrictDefinition(definition, userModuleIds)))
      .join("\n\n");
  }
}

/** A module a filter may name as its restriction; the contract has none today, so an absent value means open. */
function filterModule(filter: FigureFilter): string | undefined {
  const restricted = (filter as FigureFilter & { restrictedTo?: unknown }).restrictedTo;
  return typeof restricted === "string" ? restricted : undefined;
}

/**
 * A copy of the definition without what the reader's modules do not allow.
 * The copy keeps the definition's prototype and own fields, so its methods
 * (`rows`, `totals`, `resolvePeriod`, `pageLink`) run as on the original.
 */
function restrictDefinition(definition: FigureDefinition, userModuleIds: string[]): FigureDefinition {
  const holds = (moduleId?: string) => !moduleId || userModuleIds.includes(moduleId);
  const splits: FigureSplit[] = definition.splits.filter((split) => holds(split.requiresModule));
  const splitNames = new Set(splits.map((split) => split.name));
  const measures: FigureMeasure[] = definition.measures
    .filter((measure) => holds(measure.restrictedTo))
    .filter((measure) => !measure.onlyWithSplits?.length || measure.onlyWithSplits.some((s) => splitNames.has(s)));
  const filters: FigureFilter[] = definition.filters.filter((filter) => holds(filterModule(filter)));

  const copy = Object.create(Object.getPrototypeOf(definition)) as FigureDefinition;
  Object.assign(copy, definition, { measures, filters, splits });
  return copy;
}

function describeDefinition(definition: FigureDefinition): string {
  const lines: string[] = [`Figure "${definition.id}" (${definition.label}): ${definition.description}`];

  if (definition.levels?.length) {
    const levels = definition.levels.map((level) =>
      level.name === definition.defaultLevel ? `${level.name} (default)` : level.name,
    );
    lines.push(`  Levels (one per call): ${levels.join(", ")}`);
  }

  lines.push(
    `  Measures: ${definition.measures
      .map((measure) => {
        const notes: string[] = [measure.format];
        if (!measure.byMonth) notes.push("not by month");
        if (measure.onlyWithSplits?.length) notes.push(`only with split ${measure.onlyWithSplits.join(" or ")}`);
        if (measure.notWithSplits?.length) notes.push(`not with split ${measure.notWithSplits.join(" or ")}`);
        return `${measure.name} (${notes.join(", ")})`;
      })
      .join(", ")}`,
  );

  if (definition.filters.length) {
    lines.push(
      `  Filters: ${definition.filters
        .map((filter) => {
          const notes: string[] = [];
          if (filter.type === "id") {
            const recordType =
              typeof filter.recordType === "string"
                ? filter.recordType
                : filter.recordType
                  ? Object.values(filter.recordType).join(" or ")
                  : undefined;
            notes.push(recordType ? `record id of ${recordType}` : "record id");
          } else if (filter.type === "enum" && filter.values?.length) {
            notes.push(`one of ${filter.values.map((value) => value.value).join(", ")}`);
          } else {
            notes.push("text");
          }
          if (filter.required) notes.push("required");
          if (filter.notForLevels?.length) notes.push(`not for level ${filter.notForLevels.join(", ")}`);
          return `${filter.name} (${notes.join(", ")})`;
        })
        .join(", ")}`,
    );
  } else {
    lines.push("  Filters: none");
  }

  if (definition.splits.length) {
    lines.push(
      `  Splits: ${definition.splits
        .map((split) =>
          split.notForLevels?.length ? `${split.name} (not for level ${split.notForLevels.join(", ")})` : split.name,
        )
        .join(", ")}`,
    );
  } else {
    lines.push("  Splits: none");
  }

  if (definition.builtInSplit) {
    lines.push(`  Always split by ${definition.builtInSplit.name}, with no total`);
  }

  // Figure-level values (C6) come back with every call, whatever the measures: name them, or the model cannot ask for them.
  if (definition.figureValueMeasures?.length) {
    lines.push(
      `  Always returned in figureValues, one value for the whole period: ${definition.figureValueMeasures
        .map((measure) => `${measure.name} (${measure.label}, ${measure.format})`)
        .join(", ")}`,
    );
  }

  lines.push(`  Default sort: ${definition.defaultSort}`);
  return lines.join("\n");
}

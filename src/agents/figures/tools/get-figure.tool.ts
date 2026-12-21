import { Injectable } from "@nestjs/common";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { z } from "zod";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { ToolCallRecord, ToolFactory, UserContext } from "../../graph/tools/tool.factory";
import {
  FigureBinding,
  FigureBound,
  FigureDefinition,
  FigureFilter,
  FigureResult,
  FigureToolInput,
  FigureToolOutput,
} from "../interfaces/figure.interface";
import { figureRecordName } from "../services/figure.binding.service";
import { FigureValidationError, runFigure } from "../services/figure.engine";
import { toToolOutput } from "../services/figure.reading";
import { FigureRegistry } from "../services/figure.registry";

/** The user context of a figure call, plus the thread's binding and the answer language. */
export interface FigureToolContext extends UserContext {
  bound: FigureBinding;
  locale: string;
  /**
   * The reader's module ids as the field-access resolver answers them (spec C10), from
   * `GetFigureTool.resolveModuleIds`. Every host sets it before building get_figure and
   * count_records, so the tool description and the call read the same modules.
   * Absent: build() reads `userModuleIds` and invoke() asks the resolver itself.
   */
  figureModuleIds?: string[];
}

const TOOL_DESCRIPTION =
  "Computes a defined business figure (the same number the Business Intelligence page shows) for a period, " +
  "with optional filters and splits. Use it for every question about a figure listed below; never compute such a figure from other records. " +
  "Turn a named client, account or job into its id with resolve_entity first, then pass the id as the filter value. " +
  "Each value comes back raw and as display text: copy the display text into the answer exactly as given. " +
  "Never add, subtract, average, round or convert values yourself, and never combine results of different calls. " +
  "One level per call: results at different levels are never added together; ask one call per level to compare them. " +
  "At most two splits per call, and when two, one of them is month. " +
  "Dates are YYYY-MM-DD; turn phrases such as this year or last month into dates counted from today's date, given below. " +
  "The result states how the question was read: say it when it differs from what the user asked.";

/** Today's date for the model (C9: the model turns "this year" into dates). UTC; computed per turn, so never stale. */
function todayNote(now: Date): string {
  return `Today is ${now.toISOString().slice(0, 10)}.`;
}

/** Said in a bound thread. Static: the bound record's name is never put into a tool description. */
const BOUND_NOTE =
  "This assistant is limited to one record: every figure is computed for that record only, and the result's reading names it.";

function buildInputSchema(figureIds: [string, ...string[]]) {
  return z
    .object({
      figure: z.enum(figureIds).describe("Id of the figure to compute, exactly as listed in the catalogue."),
      level: z
        .string()
        .optional()
        .describe("Only for figures that list levels: the one level to compute. Omit for the figure's default."),
      measures: z
        .array(z.string())
        .optional()
        .describe("Measure names to return, as listed for the figure. Omit for every measure offered."),
      filters: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          "Filter name to value, as listed for the figure. A record filter takes the record id from resolve_entity; an enum filter takes one of its listed values.",
        ),
      splits: z
        .array(z.string())
        .optional()
        .describe("Split names, as listed for the figure. At most two, and when two, one is month."),
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("First day of the period, YYYY-MM-DD. Omit for the page's default period."),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Last day of the period, YYYY-MM-DD. Omit for the page's default period."),
      sort: z
        .string()
        .optional()
        .describe("Measure name to rank groups and records by. Omit for the figure's default sort."),
      limit: z
        .number()
        .int()
        .optional()
        .describe("How many records to return, only with the record split or a figure's built-in split. At most 50."),
    })
    .strict();
}

/** The JSON:API type an id filter names at a level: its single `recordType`, or the one for that level. */
function filterRecordType(filter: FigureFilter, level: string | undefined): string | undefined {
  if (typeof filter.recordType === "string") return filter.recordType;
  if (!filter.recordType || !level) return undefined;
  return filter.recordType[level];
}

/**
 * `get_figure`: computes a figure of the app's catalogue through the figure
 * engine. Offered figures, measures and splits follow the reader's modules
 * and the thread's binding (spec C10, C19); the result is recorded on the
 * tool-call record for storage, and the model gets it without rows (C12).
 */
@Injectable()
export class GetFigureTool {
  constructor(
    private readonly factory: ToolFactory,
    private readonly figures: FigureRegistry,
    private readonly registry: EntityServiceRegistry,
    private readonly jsonApiService: JsonApiService,
  ) {}

  /** The tool for this reader and thread, or null when no figure is offered (it is then left out of the tool list). */
  build(ctx: FigureToolContext, recorder: ToolCallRecord[]): DynamicStructuredTool | null {
    const userModuleIds = ctx.figureModuleIds ?? ctx.userModuleIds;
    const offered = this.figures.offered({ userModuleIds, bound: ctx.bound });
    if (!offered.length) return null;
    const ids = offered.map((definition) => definition.id) as [string, ...string[]];
    // Static text: the bound record's name is data and never enters the tool description (06-llm-calls rules 3, 7).
    const boundNote = this.boundOf(ctx) ? `\n\n${BOUND_NOTE}` : "";
    return new DynamicStructuredTool({
      name: "get_figure",
      description: `${TOOL_DESCRIPTION} ${todayNote(new Date())}${boundNote}\n\nFigures:\n${this.figures.describe(offered, userModuleIds)}`,
      schema: buildInputSchema(ids),
      func: async (input) => JSON.stringify(await this.invoke(input as FigureToolInput, ctx, recorder)),
    });
  }

  async invoke(
    input: FigureToolInput,
    ctx: FigureToolContext,
    recorder: ToolCallRecord[],
  ): Promise<FigureToolOutput | { error: string }> {
    let result: FigureResult | undefined;
    return this.factory.capture<FigureToolOutput | { error: string }>(
      { tool: "get_figure", input: { ...input } },
      async () => {
        // The field-access rule HTTP uses decides restricted measures, warnings and splits (C10).
        const userModuleIds = ctx.figureModuleIds ?? (await this.resolveModuleIds(ctx.userModuleIds));
        const offered = this.figures
          .offered({ userModuleIds, bound: ctx.bound })
          .some((candidate) => candidate.id === input.figure);
        // The engine gets the whole definition and drops what the reader may not see itself, so a
        // restricted measure, sort or split asked by name answers "not available" (C10, §7).
        const definition = offered ? this.figures.get(input.figure) : undefined;
        if (!definition) return { error: `The figure "${input.figure}" is not available.` };

        const bound = this.boundOf(ctx);
        let prepared: FigureToolInput = input;
        if (bound) {
          const limited = await this.applyBinding(definition, input, bound);
          if ("error" in limited) return limited;
          prepared = limited;
        }

        try {
          result = await runFigure({
            definition,
            input: prepared,
            bound,
            userModuleIds,
            locale: ctx.locale,
            now: new Date(),
            resolveName: (recordType, id) => this.resolveName(recordType, id),
          });
        } catch (error) {
          if (error instanceof FigureValidationError) return { error: error.message };
          throw error;
        }
        return toToolOutput(result, ctx.locale);
      },
      recorder,
      () => (result ? { figure: result } : {}),
    );
  }

  /**
   * The reader's module ids with every module the catalogue restricts something to answered by the
   * field-access resolver (`allows`, read): added when it allows, removed when it refuses.
   * Hosts store it as `figureModuleIds` before building get_figure and count_records (C10).
   */
  async resolveModuleIds(userModuleIds: string[]): Promise<string[]> {
    const modules = new Set(userModuleIds);
    for (const moduleId of this.figures.restrictionModules()) {
      if (await this.jsonApiService.fieldAccessResolver.allows({ moduleId, action: "read" })) modules.add(moduleId);
      else modules.delete(moduleId);
    }
    return [...modules];
  }

  private boundOf(ctx: FigureToolContext): FigureBound | undefined {
    return ctx.bound && ctx.bound !== "unreadable" ? ctx.bound : undefined;
  }

  /**
   * Applies the thread's binding to the input (spec C1, C19, P14): the bound
   * rule's default level when none is asked, a level outside the rule refused,
   * an id filter naming a record outside the bound limit refused (a record the
   * reader cannot read answers "not found" first; inside vs outside is the
   * definition's `withinBound`, absent = every other id is outside), and the
   * rule's filter filled with the bound id.
   */
  private async applyBinding(
    definition: FigureDefinition,
    input: FigureToolInput,
    bound: FigureBound,
  ): Promise<FigureToolInput | { error: string }> {
    const limitedTo = { error: `this assistant is limited to ${bound.name}` };
    const rule = definition.boundTo.find((candidate) => candidate.type === bound.type);
    if (!rule) return { error: `The figure "${definition.id}" is not available.` };

    const level = input.level ?? rule.defaultLevel;
    if (level && rule.levels?.length && !rule.levels.includes(level)) return limitedTo;

    const filters: Record<string, string> = { ...(input.filters ?? {}) };
    for (const [name, value] of Object.entries(filters)) {
      const filter = definition.filters.find((candidate) => candidate.name === name);
      if (!filter || filter.type !== "id" || value === bound.id) continue;
      const recordType = filterRecordType(filter, level ?? definition.defaultLevel);
      if (recordType && (await this.resolveName(recordType, value)) === null) {
        return { error: `${filter.label} not found` };
      }
      // The filter the binding fills is the limit itself: another record is always outside it.
      if (name === rule.fillsFilter || !definition.withinBound) return limitedTo;
      // A record inside the bound limit (an order of the bound project) passes to rows() with the binding.
      const inside = await definition.withinBound({ filter: name, id: value, ...(level ? { level } : {}) }, bound);
      if (!inside) return limitedTo;
    }
    if (rule.fillsFilter) filters[rule.fillsFilter] = bound.id;

    return {
      ...input,
      ...(level ? { level } : {}),
      ...(Object.keys(filters).length ? { filters } : {}),
    };
  }

  /** Name of a record the reader can read (record rules apply), or null when it is missing or hidden. */
  private async resolveName(recordType: string, id: string): Promise<string | null> {
    const service = this.registry.get(recordType);
    if (!service) return null;
    const record = await service.findRecordById({ id });
    return record ? figureRecordName(record, id) : null;
  }
}

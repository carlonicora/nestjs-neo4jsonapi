import { Injectable } from "@nestjs/common";
import { EntityServiceRegistry } from "../../../common/registries/entity.service.registry";
import { FigureBinding } from "../interfaces/figure.interface";

/** Display name of a record: its `name`, else its `code`, else its id. */
export function figureRecordName(record: unknown, id: string): string {
  const r = (record ?? {}) as Record<string, unknown>;
  if (typeof r.name === "string" && r.name.trim()) return r.name;
  if (typeof r.code === "string" && r.code.trim()) return r.code;
  return id;
}

/**
 * The record a thread is bound to, as the figure tools see it (spec C19, P5).
 * The record is read through its own service, so its record rules apply.
 */
@Injectable()
export class FigureBindingService {
  constructor(private readonly registry: EntityServiceRegistry) {}

  /**
   * - no bound content → `null` (figures run unlimited)
   * - bound content the reader can read → `{ type, id, name }`
   * - bound content deleted, hidden by record rules or of a type with no service → `"unreadable"` (no figures)
   */
  async resolve(params: { contentType?: string; contentId?: string }): Promise<FigureBinding> {
    if (!params.contentType || !params.contentId) return null;
    const service = this.registry.get(params.contentType);
    if (!service) return "unreadable";
    const record = await service.findRecordById({ id: params.contentId });
    if (!record) return "unreadable";
    return { type: params.contentType, id: params.contentId, name: figureRecordName(record, params.contentId) };
  }
}

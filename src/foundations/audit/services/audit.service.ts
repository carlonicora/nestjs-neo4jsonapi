import { Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { SystemRoles } from "../../../common/constants/system.roles";
import { SYSTEM_ROLES, SystemRolesInterface } from "../../../common/tokens";
import { AppLoggingService } from "../../../core/logging/services/logging.service";
import { EntityDescriptor } from "../../../common/interfaces/entity.schema.interface";
import { JsonApiPaginator } from "../../../core/jsonapi/serialisers/jsonapi.paginator";
import { JsonApiService } from "../../../core/jsonapi/services/jsonapi.service";
import { auditLogModel } from "../entities/audit.model";
import type { Neo4jWriteTransaction } from "../../../core/neo4j/services/neo4j.service";
import { AuditRepository } from "../repositories/audit.repository";
import { JsonApiListDocument } from "../../../core/jsonapi/interfaces/jsonapi.document.interface";
import { restrictedFieldsOf } from "../../../common/helpers/restricted-fields";
import { entityDescriptorRegistry } from "../../../common/registries/entity-descriptor.registry";
import { AuditLog } from "../entities/audit.entity";

interface AuditChange {
  fieldName: string;
  oldValue: string | null;
  newValue: string | null;
  isStatusChange: boolean;
}

@Injectable()
export class AuditService {
  constructor(
    private readonly builder: JsonApiService,
    private readonly auditRepository: AuditRepository,
    private readonly clsService: ClsService,
    @Optional()
    @Inject(SYSTEM_ROLES)
    private readonly systemRoles?: SystemRolesInterface,
    @Optional()
    private readonly logger?: AppLoggingService,
  ) {}

  /**
   * System Administrators must never produce audit entries. Roles are read from CLS,
   * where JwtAuthGuard / AdminJwtAuthGuard / OptionalJwtAuthGuard store them.
   */
  private isAdministrator(): boolean {
    const roles = this.clsService.get<string[]>("roles");
    if (!Array.isArray(roles)) return false;
    const administratorRoleId = this.systemRoles?.Administrator ?? SystemRoles.Administrator;
    return roles.includes(administratorRoleId);
  }

  /**
   * Returns the current user id when the request must be audited, null otherwise.
   */
  private auditableUserId(): string | null {
    const userId = this.clsService.get("userId");
    if (!userId) return null;
    if (this.isAdministrator()) return null;
    return userId;
  }

  /**
   * An audit failure must never fail the request or crash the process: log it and move on.
   */
  private async safeCreateEntry(params: Parameters<AuditRepository["createEntry"]>[0]): Promise<void> {
    try {
      await this.auditRepository.createEntry(params);
    } catch (error) {
      const message = `Audit ${params.action} failed for ${params.entityType} ${params.entityId}`;
      if (this.logger) this.logger.error(message, error as Error, AuditService.name);
      else new Logger(AuditService.name).error(message, (error as Error)?.stack);
    }
  }

  async logCreate(params: { entityType: string; entityId: string }): Promise<void> {
    const userId = this.auditableUserId();
    if (!userId) return;

    await this.safeCreateEntry({
      userId,
      companyId: this.clsService.get("companyId") ?? null,
      ipAddress: this.clsService.get("ipAddress") ?? "",
      action: "create",
      entityType: params.entityType,
      entityId: params.entityId,
      fieldName: null,
      oldValue: null,
      newValue: null,
    });
  }

  async logRead(params: { entityType: string; entityId: string }): Promise<void> {
    const userId = this.auditableUserId();
    if (!userId) return;

    await this.safeCreateEntry({
      userId,
      companyId: this.clsService.get("companyId") ?? null,
      ipAddress: this.clsService.get("ipAddress") ?? "",
      action: "read",
      entityType: params.entityType,
      entityId: params.entityId,
      fieldName: null,
      oldValue: null,
      newValue: null,
    });
  }

  async logUpdate(params: {
    entityType: string;
    entityId: string;
    before: any;
    after: Record<string, any>;
    descriptor: EntityDescriptor<any, any>;
  }): Promise<void> {
    const userId = this.auditableUserId();
    if (!userId) return;

    const changes = this.diffChanges(params.before, params.after, params.descriptor);
    if (changes.length === 0) return;

    const companyId = this.clsService.get("companyId") ?? null;
    const ipAddress = this.clsService.get("ipAddress") ?? "";

    for (const change of changes) {
      await this.safeCreateEntry({
        userId,
        companyId,
        ipAddress,
        action: change.isStatusChange ? "status_change" : "update",
        entityType: params.entityType,
        entityId: params.entityId,
        fieldName: change.fieldName,
        oldValue: change.oldValue,
        newValue: change.newValue,
      });
    }
  }

  async logDelete(params: {
    entityType: string;
    entityId: string;
    snapshot: any;
    descriptor: EntityDescriptor<any, any>;
  }): Promise<void> {
    const userId = this.auditableUserId();
    if (!userId) return;

    const snapshotStr = this.snapshotEntity(params.snapshot, params.descriptor);

    await this.safeCreateEntry({
      userId,
      companyId: this.clsService.get("companyId") ?? null,
      ipAddress: this.clsService.get("ipAddress") ?? "",
      action: "delete",
      entityType: params.entityType,
      entityId: params.entityId,
      fieldName: null,
      oldValue: snapshotStr,
      newValue: null,
    });
  }

  /** Deletes the current company's entries about these records, inside `tx` when it is given. */
  async deleteByEntityIds(params: { entityIds: string[]; tx?: Neo4jWriteTransaction }): Promise<void> {
    await this.auditRepository.deleteByEntityIds(params);
  }

  /**
   * Whether the caller may read the record whose history is asked for. A host route that returns
   * history read by its own query calls it first.
   */
  async isRecordReadable(params: { entityType: string; entityId: string }): Promise<boolean> {
    return this.auditRepository.isRecordReadable(params);
  }

  /** The history of a record the caller may read; 404 for any other record, a deleted one included. */
  async findByEntity(params: { entityType: string; entityId: string; query: any }): Promise<JsonApiListDocument> {
    if (!(await this.isRecordReadable({ entityType: params.entityType, entityId: params.entityId })))
      throw new NotFoundException("Record not found");

    const paginator = new JsonApiPaginator(params.query);

    const entries = await this.auditRepository.findByEntity({
      entityType: params.entityType,
      entityId: params.entityId,
      companyId: this.clsService.get("companyId") ?? null,
      cursor: paginator.generateCursor(),
      fetchAll: paginator.fetchAll,
    });

    return this.builder.buildList(
      auditLogModel,
      await this.hideRestrictedValues(paginator.takePage(entries)),
      paginator,
    );
  }

  async findByUser(params: { query: any; userId: string }): Promise<JsonApiListDocument> {
    const paginator = new JsonApiPaginator(params.query);

    const entries = await this.auditRepository.findByUser({
      userId: params.userId,
      companyId: this.clsService.get("companyId") ?? null,
      cursor: paginator.generateCursor(),
      fetchAll: paginator.fetchAll,
    });

    return this.builder.buildList(
      auditLogModel,
      await this.hideRestrictedValues(paginator.takePage(entries)),
      paginator,
    );
  }

  /**
   * History is filtered when read, so entries written before a field was restricted follow the
   * same rule as new ones: an entry for a restricted field the user may not Read is dropped, and
   * a delete snapshot loses its restricted keys. The restricted fields of an entity type are the
   * union over every descriptor of its label (projections included).
   *
   * Public: a host route that returns audit entries read by its own query calls it too, on
   * `paginator.takePage(entries)`, so a dropped entry does not end the list early.
   */
  async hideRestrictedValues(entries: AuditLog[]): Promise<AuditLog[]> {
    const resolver = this.builder.fieldAccessResolver;
    if (!Array.isArray(entries) || entries.length === 0) return entries;

    const restrictedByType = new Map<string, Record<string, string>>();
    const restrictedFieldsFor = (entityType: string): Record<string, string> => {
      let restricted = restrictedByType.get(entityType);
      if (!restricted) {
        restricted = {};
        for (const descriptor of entityDescriptorRegistry.getByLabel(entityType)) {
          Object.assign(restricted, restrictedFieldsOf(descriptor).fields);
        }
        restrictedByType.set(entityType, restricted);
      }
      return restricted;
    };

    const readable = new Map<string, Promise<boolean>>();
    const mayRead = (moduleId: string): Promise<boolean> => {
      let allowed = readable.get(moduleId);
      if (!allowed) {
        allowed = resolver.allows({ moduleId, action: "read" });
        readable.set(moduleId, allowed);
      }
      return allowed;
    };

    const visible: AuditLog[] = [];
    for (const entry of entries) {
      const restricted = restrictedFieldsFor(entry.entity_type);
      if (Object.keys(restricted).length === 0) {
        visible.push(entry);
        continue;
      }

      if (entry.field_name && restricted[entry.field_name]) {
        if (await mayRead(restricted[entry.field_name])) visible.push(entry);
        continue;
      }

      if (entry.action === "delete" && entry.old_value) {
        visible.push({ ...entry, old_value: await this.stripSnapshot(entry.old_value, restricted, mayRead) });
        continue;
      }

      visible.push(entry);
    }
    return visible;
  }

  private async stripSnapshot(
    snapshotStr: string,
    restricted: Record<string, string>,
    mayRead: (moduleId: string) => Promise<boolean>,
  ): Promise<string> {
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(snapshotStr);
    } catch {
      return snapshotStr;
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return snapshotStr;

    const kept: Record<string, unknown> = { ...(snapshot as Record<string, unknown>) };
    let changed = false;
    for (const [fieldName, moduleId] of Object.entries(restricted)) {
      if (!(fieldName in kept)) continue;
      if (await mayRead(moduleId)) continue;
      delete kept[fieldName];
      changed = true;
    }
    return changed ? JSON.stringify(kept) : snapshotStr;
  }

  private diffChanges(before: any, after: Record<string, any>, descriptor: EntityDescriptor<any, any>): AuditChange[] {
    const changes: AuditChange[] = [];
    // A restricted field never enters the history: whoever reads it later may not hold the module.
    const restricted = restrictedFieldsOf(descriptor).fields;

    // Diff attribute fields
    for (const fieldName of descriptor.fieldNames) {
      if (!(fieldName in after)) continue;
      if (restricted[fieldName]) continue;

      const oldVal = before[fieldName];
      const newVal = after[fieldName];
      const oldStr = this.stringify(oldVal);
      const newStr = this.stringify(newVal);

      if (oldStr !== newStr) {
        changes.push({
          fieldName,
          oldValue: oldStr,
          newValue: newStr,
          isStatusChange: fieldName === "status",
        });
      }
    }

    // Diff relationships
    for (const [relationshipKey, _relationshipDef] of Object.entries(descriptor.relationships)) {
      if (!(relationshipKey in after)) continue;

      const oldRel = before[relationshipKey];
      const newRel = after[relationshipKey];

      // Extract ID from old relationship (could be object with .id or just a string)
      const oldId = typeof oldRel === "object" && oldRel !== null ? oldRel.id : oldRel;
      const newId = typeof newRel === "object" && newRel !== null ? newRel.id : newRel;

      const oldStr = this.stringify(oldId);
      const newStr = this.stringify(newId);

      if (oldStr !== newStr) {
        changes.push({
          fieldName: relationshipKey,
          oldValue: oldStr,
          newValue: newStr,
          isStatusChange: false,
        });
      }
    }

    return changes;
  }

  private snapshotEntity(entity: any, descriptor: EntityDescriptor<any, any>): string {
    const snapshot: Record<string, any> = {};
    const restricted = restrictedFieldsOf(descriptor).fields;
    for (const fieldName of descriptor.fieldNames) {
      if (restricted[fieldName]) continue;
      snapshot[fieldName] = entity[fieldName] ?? null;
    }
    return JSON.stringify(snapshot);
  }

  private stringify(value: any): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value === "string") return value;
    return JSON.stringify(value);
  }
}

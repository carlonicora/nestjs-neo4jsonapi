import { Injectable, OnModuleInit } from "@nestjs/common";
import { DiscoveryService } from "@nestjs/core";
import { randomUUID } from "crypto";
import { JsonApiCursorInterface } from "../../../core/jsonapi/interfaces/jsonapi.cursor.interface";
import { AbstractRepository } from "../../../core/neo4j/abstracts/abstract.repository";
import { Neo4jService, Neo4jWriteTransaction } from "../../../core/neo4j/services/neo4j.service";
import { AuditLog } from "../entities/audit.entity";
import { auditLogMeta } from "../entities/audit.meta";
import { auditLogModel } from "../entities/audit.model";
import { userMeta } from "../../user/entities/user.meta";

@Injectable()
export class AuditRepository implements OnModuleInit {
  constructor(
    private readonly neo4jService: Neo4jService,
    private readonly discovery: DiscoveryService,
  ) {}

  async onModuleInit() {
    await this.neo4jService.writeOne({
      query: `CREATE CONSTRAINT ${auditLogMeta.nodeName}_id IF NOT EXISTS FOR (${auditLogMeta.nodeName}:${auditLogMeta.labelName}) REQUIRE ${auditLogMeta.nodeName}.id IS UNIQUE`,
    });
    await this.neo4jService.writeOne({
      query: `CREATE INDEX audit_entity IF NOT EXISTS FOR (a:${auditLogMeta.labelName}) ON (a.entity_type, a.entity_id)`,
    });
    await this.neo4jService.writeOne({
      query: `CREATE INDEX audit_timestamp IF NOT EXISTS FOR (a:${auditLogMeta.labelName}) ON (a.company_id, a.createdAt)`,
    });
  }

  async createEntry(params: {
    userId: string;
    companyId: string | null;
    ipAddress: string;
    action: string;
    entityType: string;
    entityId: string;
    fieldName: string | null;
    oldValue: string | null;
    newValue: string | null;
  }): Promise<void> {
    const query = this.neo4jService.initQuery();
    query.queryParams = {
      ...query.queryParams,
      id: randomUUID(),
      userId: params.userId,
      // Neo4j drops undefined params (ParameterMissing); users without a company (system admins) send null.
      companyId: params.companyId ?? null,
      ipAddress: params.ipAddress,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      fieldName: params.fieldName,
      oldValue: params.oldValue,
      newValue: params.newValue,
    };

    query.query += `
        MATCH (${userMeta.nodeName}:${userMeta.labelName} {id: $userId})
        CREATE (${auditLogMeta.nodeName}:${auditLogMeta.labelName} {
            id: $id,
            action: $action,
            entity_type: $entityType,
            entity_id: $entityId,
            field_name: $fieldName,
            old_value: $oldValue,
            new_value: $newValue,
            ip_address: $ipAddress,
            company_id: $companyId,
            createdAt: datetime(),
            updatedAt: datetime()
        })
        WITH ${userMeta.nodeName}, ${auditLogMeta.nodeName}
        CREATE (${userMeta.nodeName})-[:PERFORMED]->(${auditLogMeta.nodeName})
        WITH ${auditLogMeta.nodeName}
        OPTIONAL MATCH (audited {id: $entityId})
        WHERE $entityType IN labels(audited)
        FOREACH (_ IN CASE WHEN audited IS NOT NULL THEN [1] ELSE [] END |
            CREATE (${auditLogMeta.nodeName})-[:AUDITED]->(audited)
        )
    `;

    await this.neo4jService.writeOne(query);
  }

  /**
   * Deletes the current company's entries about these records, inside `tx` when it is given. An entry holds its
   * company as an id, not as a link. Without a company in the context nothing is deleted.
   */
  async deleteByEntityIds(params: { entityIds: string[]; tx?: Neo4jWriteTransaction }): Promise<void> {
    if (params.entityIds.length === 0) return;
    const query = this.neo4jService.initQuery();
    query.queryParams = { ...query.queryParams, entityIds: params.entityIds };
    query.query += `
        MATCH (${auditLogMeta.nodeName}:${auditLogMeta.labelName})
        WHERE ${auditLogMeta.nodeName}.company_id = $companyId
        AND ${auditLogMeta.nodeName}.entity_id IN $entityIds
        DETACH DELETE ${auditLogMeta.nodeName}
    `;
    if (params.tx) await params.tx.run(query.query, query.queryParams);
    else await this.neo4jService.writeOne(query);
  }

  /**
   * Whether the caller may read the record of this type and id, by the answer of the type's own
   * repositories: company, permission rule and the repository's own reader rule
   * (`AbstractRepository.findReadableIds`), so history opens exactly when the record does.
   *
   * With several repositories for one label every one must agree: a specialised one may leave out the
   * reader rule its sibling applies. False for a label no repository owns: its reader rule is unknown.
   */
  async isRecordReadable(params: { entityType: string; entityId: string }): Promise<boolean> {
    const owners = this.ownersOf(params.entityType);
    if (owners.length === 0) return false;

    for (const owner of owners) {
      const readable = await owner.findReadableIds({ ids: [params.entityId] });
      if (!readable.includes(params.entityId)) return false;
    }
    return true;
  }

  /**
   * The repositories of the running app that own a label, one per class. They are found among the
   * app's providers: no repository has to announce itself.
   */
  private ownersOf(label: string): AbstractRepository<any, any>[] {
    const owners = new Map<unknown, AbstractRepository<any, any>>();
    for (const { instance } of this.discovery.getProviders()) {
      if (instance instanceof AbstractRepository && instance.owns(label)) owners.set(instance.constructor, instance);
    }
    return Array.from(owners.values());
  }

  async findByEntity(params: {
    entityType: string;
    entityId: string;
    companyId: string | null;
    cursor?: JsonApiCursorInterface;
    fetchAll?: boolean;
  }): Promise<AuditLog[]> {
    const query = this.neo4jService.initQuery({
      serialiser: auditLogModel,
      cursor: params.cursor,
      fetchAll: params.fetchAll,
    });

    query.queryParams = {
      ...query.queryParams,
      entityType: params.entityType,
      entityId: params.entityId,
      companyId: params.companyId ?? null,
    };

    query.query = `
        MATCH (${auditLogMeta.nodeName}_user:${userMeta.labelName})-[:PERFORMED]->(${auditLogMeta.nodeName}:${auditLogMeta.labelName} {
            entity_type: $entityType,
            entity_id: $entityId,
            company_id: $companyId
        })
        ORDER BY ${auditLogMeta.nodeName}.createdAt DESC, ${auditLogMeta.nodeName}.id ASC
        {CURSOR}
        OPTIONAL MATCH (${auditLogMeta.nodeName})-[:AUDITED]->(${auditLogMeta.nodeName}_audited)
        RETURN ${auditLogMeta.nodeName}, ${auditLogMeta.nodeName}_user, ${auditLogMeta.nodeName}_audited, labels(${auditLogMeta.nodeName}_audited) as ${auditLogMeta.nodeName}_audited_labels
    `;

    return this.neo4jService.readMany(query);
  }

  async findByUser(params: {
    userId: string;
    companyId: string | null;
    cursor?: JsonApiCursorInterface;
    fetchAll?: boolean;
  }): Promise<AuditLog[]> {
    const query = this.neo4jService.initQuery({
      serialiser: auditLogModel,
      cursor: params.cursor,
      fetchAll: params.fetchAll,
    });

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      companyId: params.companyId ?? null,
    };

    query.query = `
        MATCH (${auditLogMeta.nodeName}_user:${userMeta.labelName} {id: $userId})-[:PERFORMED]->(${auditLogMeta.nodeName}:${auditLogMeta.labelName} {
            company_id: $companyId
        })
        ORDER BY ${auditLogMeta.nodeName}.createdAt DESC, ${auditLogMeta.nodeName}.id ASC
        {CURSOR}
        OPTIONAL MATCH (${auditLogMeta.nodeName})-[:AUDITED]->(${auditLogMeta.nodeName}_audited)
        RETURN ${auditLogMeta.nodeName}, ${auditLogMeta.nodeName}_user, ${auditLogMeta.nodeName}_audited, labels(${auditLogMeta.nodeName}_audited) as ${auditLogMeta.nodeName}_audited_labels
    `;

    return this.neo4jService.readMany(query);
  }
}

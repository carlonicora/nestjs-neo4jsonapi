import { Injectable } from "@nestjs/common";
import { ClsService } from "nestjs-cls";
import { AbstractRepository } from "../../../core/neo4j/abstracts/abstract.repository";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { AssistantAction, AssistantActionDescriptor, AssistantActionStatus } from "../entities/assistant-action";
import { assistantActionMeta } from "../entities/assistant-action.meta";

/**
 * AssistantActionRepository
 *
 * Owner-RBAC is inherited from the parent Assistant (a user may only see the
 * actions that belong to their own assistants). Company scope is applied
 * automatically via `buildDefaultMatch()` (`isCompanyScoped: true`).
 */
@Injectable()
export class AssistantActionRepository extends AbstractRepository<
  AssistantAction,
  typeof AssistantActionDescriptor.relationships
> {
  protected readonly descriptor = AssistantActionDescriptor;

  constructor(neo4j: Neo4jService, securityService: SecurityService, clsService: ClsService) {
    super(neo4j, securityService, clsService);
  }

  protected buildUserHasAccess(): string {
    const { nodeName } = this.descriptor.model;
    return `WITH ${nodeName}
            WHERE EXISTS {
              MATCH (${nodeName})<-[:HAS_ACTION]-(:Assistant)-[:CREATED_BY]->(:User {id: $currentUserId})
            }
            WITH ${nodeName}`;
  }

  /**
   * Atomically transition the action's status from `from` to `to`, guarded in
   * Cypher so that only one of N concurrent attempts wins (`WHERE status =
   * $from`). Also requires `expiresAt` to be in the future — expired actions
   * can no longer be resolved.
   *
   * Under Neo4j's read-committed isolation a plain `MATCH … WHERE … SET` is
   * check-then-set: the WHERE is evaluated before the write lock is acquired
   * at SET and is NOT re-evaluated afterwards, so two concurrent approves
   * could both pass the guard. The no-op `SET updatedAt = updatedAt` acquires
   * the node's write lock BEFORE the guard (standard Neo4j CAS idiom), making
   * the guard + transition atomic.
   *
   * Owner-RBAC (`buildUserHasAccess`) is injected via
   * `securityService.userHasAccess()`, mirroring the framework's standard
   * write path in AbstractRepository.
   *
   * Returns true when this call won the transition, false otherwise.
   */
  async resolveStatus(params: {
    id: string;
    from: AssistantActionStatus;
    to: AssistantActionStatus;
  }): Promise<boolean> {
    const query = this.neo4j.initQuery({ serialiser: AssistantActionDescriptor.model });
    query.queryParams = { ...query.queryParams, searchValue: params.id, from: params.from, to: params.to };
    query.query += `
      ${this.buildDefaultMatch({ searchField: "id" })}
      ${this.securityService.userHasAccess({ validator: () => this.buildUserHasAccess() })}
      SET ${assistantActionMeta.nodeName}.updatedAt = ${assistantActionMeta.nodeName}.updatedAt
      WITH ${assistantActionMeta.nodeName}
      WHERE ${assistantActionMeta.nodeName}.status = $from AND ${assistantActionMeta.nodeName}.expiresAt > datetime()
      SET ${assistantActionMeta.nodeName}.status = $to,
          ${assistantActionMeta.nodeName}.resolvedAt = datetime(),
          ${assistantActionMeta.nodeName}.updatedAt = datetime()
      WITH ${assistantActionMeta.nodeName}
    `;
    this.appendReturnStatement(query);
    // writeOne (not readOne): the query contains SET, which Neo4j rejects
    // inside a read transaction. writeOne shares QueryType and returns the
    // serialised entity (or null when the guard did not match).
    const updated = await this.neo4j.writeOne(query);
    return !!updated;
  }

  /**
   * Store the approved call as it will run: the tool args with the user's
   * approval-card edits merged in, and the proposal the card renders on reload.
   * Company scope via `buildDefaultMatch()`, owner-RBAC as in `resolveStatus`.
   * `proposal` is left as it is when not given.
   *
   * Returns true when the action was found and updated.
   */
  async updateApprovedCall(params: { id: string; toolArgs: string; proposal?: string }): Promise<boolean> {
    const { nodeName } = assistantActionMeta;
    const query = this.neo4j.initQuery({ serialiser: AssistantActionDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      searchValue: params.id,
      toolArgs: params.toolArgs,
      proposal: params.proposal ?? null,
    };
    query.query += `
      ${this.buildDefaultMatch({ searchField: "id" })}
      ${this.securityService.userHasAccess({ validator: () => this.buildUserHasAccess() })}
      SET ${nodeName}.toolArgs = $toolArgs,
          ${nodeName}.proposal = coalesce($proposal, ${nodeName}.proposal),
          ${nodeName}.updatedAt = datetime()
      WITH ${nodeName}
    `;
    this.appendReturnStatement(query);
    const updated = await this.neo4j.writeOne(query);
    return !!updated;
  }

  /**
   * The overdue pending actions of the CLS company, for AssistantActionExpiryCron,
   * which runs it once per company with `companyId` set in CLS. Company scope comes
   * from `buildDefaultMatch()`; there is no owner check because the cron has no user.
   *
   * Each row also carries what settling the run's pending mention links needs:
   * the checkpoint thread, the stored run context (userModuleIds / contentScope
   * JSON strings) and the thread owner, who the settle acts as.
   */
  async findOverduePendingActions(): Promise<
    {
      assistantActionId: string;
      companyId: string;
      threadId: string;
      ownerId?: string;
      userModuleIds?: string;
      contentScope?: string;
    }[]
  > {
    const { nodeName } = assistantActionMeta;
    const query = this.neo4j.initQuery({ serialiser: AssistantActionDescriptor.model });
    query.queryParams = { ...query.queryParams, pendingStatus: "pending" satisfies AssistantActionStatus };
    query.query += `
      ${this.buildDefaultMatch()}
      WITH ${nodeName}
      WHERE ${nodeName}.status = $pendingStatus AND ${nodeName}.expiresAt < datetime()
      OPTIONAL MATCH (assistant:Assistant)-[:HAS_ACTION]->(${nodeName}), (assistant)-[:CREATED_BY]->(owner:User)
      RETURN ${nodeName}.id AS assistantActionId, $companyId AS companyId,
             ${nodeName}.threadId AS threadId,
             ${nodeName}.userModuleIds AS userModuleIds,
             ${nodeName}.contentScope AS contentScope,
             owner.id AS ownerId
      ORDER BY ${nodeName}.expiresAt ASC
    `;
    const optional = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
    return this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => ({
        assistantActionId: String(row.assistantActionId),
        companyId: String(row.companyId),
        threadId: String(row.threadId),
        ownerId: optional(row.ownerId),
        userModuleIds: optional(row.userModuleIds),
        contentScope: optional(row.contentScope),
      }),
    });
  }

  /**
   * Company-scoped expiry write for a single overdue pending action, called by
   * AssistantActionExpiryCron with the companyId resolved by the sweep above.
   * Guarded on status AND expiresAt so a concurrent approval/denial between
   * the sweep read and this write is never overwritten.
   */
  async expireAction(params: { assistantActionId: string; companyId: string }): Promise<void> {
    const query = this.neo4j.initQuery();
    query.queryParams = {
      ...query.queryParams,
      assistantActionId: params.assistantActionId,
      companyId: params.companyId,
      pendingStatus: "pending" satisfies AssistantActionStatus,
      expiredStatus: "expired" satisfies AssistantActionStatus,
    };
    query.query += `
      MATCH (${assistantActionMeta.nodeName}:${assistantActionMeta.labelName} {id: $assistantActionId})-[:BELONGS_TO]->(company:Company {id: $companyId})
      WHERE ${assistantActionMeta.nodeName}.status = $pendingStatus AND ${assistantActionMeta.nodeName}.expiresAt < datetime()
      SET ${assistantActionMeta.nodeName}.status = $expiredStatus,
          ${assistantActionMeta.nodeName}.resolvedAt = datetime(),
          ${assistantActionMeta.nodeName}.updatedAt = datetime()
    `;
    await this.neo4j.writeOne(query);
  }
}

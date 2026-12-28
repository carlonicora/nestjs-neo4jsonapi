import { Inject, Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ClsService } from "nestjs-cls";
import { RoleId } from "../../../common/constants/system.roles";
import { CacheService } from "../../../core/cache/services/cache.service";
import { JsonApiCursorInterface } from "../../../core/jsonapi/interfaces/jsonapi.cursor.interface";
import { AbstractRepository } from "../../../core/neo4j/abstracts/abstract.repository";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { companyMeta } from "../../company/entities/company.meta";
import { featureMeta } from "../../feature/entities/feature.meta";
import {
  grantCompanyRoles,
  grantPlatformRole,
  membershipRoleMatch,
  membershipRoleMatchRequired,
} from "../../membership/queries/membership.query";
import { ModuleModel } from "../../module/entities/module.model";
import { adminModuleQuery, featureModuleQuery } from "../../module/queries/feature.module.query";
import { roleMeta } from "../../role/entities/role.meta";
import { User, UserDescriptor } from "../../user/entities/user";
import { userMeta } from "../../user/entities/user.meta";
import { UserCypherService } from "../../user/services/user.cypher.service";
import { buildFulltextTerm } from "../../../core/neo4j/helpers/build-fulltext-term";
import { buildListOrderByClause, codeOrderBy } from "../../../core/neo4j/helpers/build-order-by";
import { SortCriterion } from "../../../core/neo4j/types/filter.criterion";
import { sanitiseSignupSource, SignupSource } from "../../waitlist/utils/signup-source";
import { revokeUserOAuthTokensClause } from "../../oauth/queries/revoke-user-oauth-tokens.query";
import { rbacExempt } from "../../rbac/access/rbac-access.constants";

/**
 * User repository.
 *
 * Extends `AbstractRepository` so an application can subclass it (see
 * `ExtendedUserRepository` in a consuming app) and have BOTH the inherited
 * generic methods AND every method declared here resolve the *extended*
 * descriptor. Model resolution is by subclass polymorphism — `this.descriptor`
 * — never by a registry lookup: Nest constructs providers long before
 * `onModuleInit`, where models are registered, so a registry lookup at
 * construction time would yield `undefined`.
 *
 * The three domain methods whose names collide with the abstract's generic
 * CRUD (`create` / `put` / `delete`) are named `createUser` / `putUser` /
 * `deleteUser` so the inherited descriptor-driven CRUD stays reachable.
 */
@Injectable()
export class UserRepository extends AbstractRepository<User, typeof UserDescriptor.relationships> {
  protected readonly descriptor = UserDescriptor;

  /** Clears a user's cached responses when their roles change (spec 5.10). */
  @Optional() @Inject(CacheService) private readonly cacheService?: CacheService;

  constructor(
    neo4j: Neo4jService,
    securityService: SecurityService,
    clsService: ClsService,
    protected readonly userCypherService: UserCypherService,
  ) {
    super(neo4j, securityService, clsService);
  }

  /**
   * Binds `user` to `$userId` ONLY when that user belongs to the request
   * company (`$companyId`, from CLS). With no company in context
   * `$companyId` is null and the fragment matches nothing, so a by-id write
   * can never reach a user of another tenant.
   *
   * Used with `query.query =` (assigned, not appended): the initQuery
   * preamble also requires the CALLER to belong to the company, which a
   * platform administrator acting through the x-companyid header does not.
   */
  protected companyScopedUserMatch(): string {
    return `
      MATCH (company:Company {id: $companyId})
      MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company)
    `;
  }

  /**
   * Cypher that revokes every OAuth access and refresh token of `userAlias`
   * (see `revokeUserOAuthTokensClause`). Protected so an application repository
   * that overrides `putUser` or adds its own delete path can append the same
   * clause to its query, after a `WITH` that carries `userAlias`.
   */
  protected revokeOAuthTokensClause(userAlias = "user"): string {
    return revokeUserOAuthTokensClause(userAlias);
  }

  /**
   * Revokes every OAuth access and refresh token of a user. For application
   * paths that end a user's access outside `deleteUser` / `putUser`.
   */
  async revokeOAuthTokens(params: { userId: string }): Promise<void> {
    const query = this.neo4j.initQuery();
    query.queryParams = { ...query.queryParams, userId: params.userId };
    query.query = `
      MATCH (user:User {id: $userId})
      WITH user
      ${this.revokeOAuthTokensClause("user")}
    `;
    await this.neo4j.writeOne(query);
  }

  /**
   * `AbstractRepository.onModuleInit` creates the constraints and indexes
   * declared by the descriptor. `defineEntity` only ever emits the `id` UNIQUE
   * constraint, so the User-specific `email` UNIQUE constraint is added here.
   * The fulltext index is created by the parent from `descriptor.indexes`
   * (`stringFields`), which excludes `password` and `code` — both carry
   * `excludeFromSearch: true`.
   */
  async onModuleInit() {
    await super.onModuleInit();

    await this.neo4j.writeOne({
      query: `CREATE CONSTRAINT user_email IF NOT EXISTS FOR (user:User) REQUIRE user.email IS UNIQUE`,
    });
  }

  async makeCompanyAdmin(params: { userId: string; companyId: string }) {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      userId: params.userId,
      companyId: params.companyId,
      membershipId: randomUUID(),
      roleIds: [RoleId.CompanyAdministrator],
    };

    query.query = `
      MATCH (company:Company {id: $companyId})
      MATCH (user:User {id: $userId})
      ${grantCompanyRoles({ userAlias: "user", companyAlias: "company" })}
    `;

    await this.neo4j.writeOne(query);
  }

  /**
   * `GET users/:id` for a platform administrator: the user in any company, so no company match. A read that answers the caller, so the caller's User
   * read rule applies (spec 5.5); a platform administrator's rule is `true`.
   */
  async findOneForAdmin(params: { userId: string }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      userId: params.userId,
      currentUserId: query.queryParams.currentUserId,
    };

    query.query = `
      MATCH (user:User {id: $userId})
      WHERE ${this.securityService.recordAccess({ label: userMeta.labelName, alias: userMeta.nodeName, action: "read" })}

      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)
      // membershipRoleMatch bound to the matched company alias: this query has no
      // $companyId param (it is not CLS-scoped). See membership.query.ts.
      OPTIONAL MATCH (user)-[:HAS_MEMBERSHIP]->(user_role_ms:Membership)
      WHERE (user_role_ms)-[:IN_COMPANY]->(user_company)
         OR NOT (user_role_ms)-[:IN_COMPANY]->(:Company)
      OPTIONAL MATCH (user_role_ms)-[:HAS_ROLE]->(user_role:Role)
      RETURN user, user_role, user_company
    `;

    return this.neo4j.readOne(query);
  }

  /**
   * Find user for 2FA login completion.
   * Does NOT require companyId in CLS - finds company through user relationship.
   * Returns user with roles, company, and features needed for token creation.
   */
  async findForTwoFactorLogin(params: { userId: string }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      userId: params.userId,
    };

    query.query = `
      ${rbacExempt("authentication")}
      MATCH (${userMeta.nodeName}:User {id: $userId})

      OPTIONAL MATCH (${userMeta.nodeName})-[:BELONGS_TO]->(${userMeta.nodeName}_${companyMeta.nodeName}:${companyMeta.labelName})
      // membershipRoleMatch bound to the matched company alias: this query deliberately
      // does not depend on CLS/$companyId. See membership.query.ts.
      OPTIONAL MATCH (${userMeta.nodeName})-[:HAS_MEMBERSHIP]->(${userMeta.nodeName}_${roleMeta.nodeName}_ms:Membership)
      WHERE (${userMeta.nodeName}_${roleMeta.nodeName}_ms)-[:IN_COMPANY]->(${userMeta.nodeName}_${companyMeta.nodeName})
         OR NOT (${userMeta.nodeName}_${roleMeta.nodeName}_ms)-[:IN_COMPANY]->(:${companyMeta.labelName})
      OPTIONAL MATCH (${userMeta.nodeName}_${roleMeta.nodeName}_ms)-[:HAS_ROLE]->(${userMeta.nodeName}_${roleMeta.nodeName}:${roleMeta.labelName})

      OPTIONAL MATCH (${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}:${featureMeta.labelName})
      WHERE ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}.isCore = true
      OR EXISTS {((${userMeta.nodeName}_${companyMeta.nodeName})-[:HAS_FEATURE]->(${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}))}

      RETURN ${userMeta.nodeName},
        ${userMeta.nodeName}_${roleMeta.nodeName},
        ${userMeta.nodeName}_${companyMeta.nodeName},
        ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}
    `;

    return this.neo4j.readOne(query);
  }

  async findFullUser(params: { userId: string }): Promise<User> {
    let query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.userId,
    };

    query.query += `
      ${this.userCypherService.default({ searchField: "id" })}

      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)
      OPTIONAL MATCH (user_company)-[:HAS_CONFIGURATION]->(user_company_configuration:Configuration)
      MATCH (${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}:${featureMeta.labelName})
      WHERE ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}.isCore = true 
      OR EXISTS {((${userMeta.nodeName}_${companyMeta.nodeName})-[:HAS_FEATURE]->(${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}))}
      
      RETURN user, user_role, user_company, ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}
    `;

    const user = await this.neo4j.readOne(query);

    query = this.neo4j.initQuery({ serialiser: ModuleModel });
    query.queryParams = {
      companyId: user.company?.id ?? null,
      searchValue: params.userId,
      currentUserId: params.userId,
    };

    let modules: any[] = [];

    // Same rule as the request permission check (RbacPermissionRepository.findEffectivePermissions):
    // with a company, the roles on the user's membership in that company and on their platform
    // memberships; without one, the platform memberships only. Choosing by role instead left an
    // Administrator whose role sits on a company membership with no modules.
    if (!user.company?.id) {
      query.query = adminModuleQuery;
      modules = await this.neo4j.readMany(query);
    } else {
      query.query += `
        ${this.userCypherService.default({ searchField: "id" })}
        ${featureModuleQuery}
      `;
      modules = await this.neo4j.readMany(query);
    }

    user.module = modules;

    return user;
  }

  /**
   * The user with roles, company and features, for the library's own lookups (tokens,
   * authentication, membership checks, worker code). A system read: it never answers the
   * caller. A read whose result goes back to the caller uses {@link findReadableByUserId}.
   */
  async findByUserId(params: { userId: string; companyId?: string }): Promise<User> {
    return this.readUserInCompany({ ...params, applyRule: false });
  }

  /**
   * {@link findByUserId} for a read that answers the caller (a user document, the read-back
   * after a write): same shape, and the caller's User read rule applies (spec 5.5).
   */
  async findReadableByUserId(params: { userId: string; companyId?: string }): Promise<User> {
    return this.readUserInCompany({ ...params, applyRule: true });
  }

  private async readUserInCompany(params: { userId: string; companyId?: string; applyRule: boolean }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
    };

    if (params.companyId) query.queryParams.companyId = params.companyId;

    query.query = `
      ${params.applyRule ? `` : rbacExempt("membership and token lookup")}
      MATCH (company:Company {id: $companyId})
      MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company)
      ${params.applyRule ? `WHERE ${this.securityService.recordAccess({ label: userMeta.labelName, alias: userMeta.nodeName, action: "read" })}` : ``}
      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)

      MATCH (${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}:${featureMeta.labelName})
      WHERE ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}.isCore = true 
      OR EXISTS {((${userMeta.nodeName}_${companyMeta.nodeName})-[:HAS_FEATURE]->(${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}))}

      RETURN user, user_role, user_company, ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}
    `;

    return this.neo4j.readOne(query);
  }

  async findByEmail(params: { email: string; includeDeleted?: boolean }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      email: params.email.toLowerCase(),
    };

    query.query = `
      ${rbacExempt("authentication")}
      MATCH (${userMeta.nodeName}:User)
      WHERE toLower(${userMeta.nodeName}.email) = $email
      ${params.includeDeleted ? `` : `AND ${userMeta.nodeName}.isDeleted = false`}
      
      OPTIONAL MATCH (${userMeta.nodeName})-[:BELONGS_TO]->(${userMeta.nodeName}_${companyMeta.nodeName}:${companyMeta.labelName})
      // membershipRoleMatch bound to the matched company alias: the login/lookup path
      // has no $companyId param. See membership.query.ts.
      OPTIONAL MATCH (${userMeta.nodeName})-[:HAS_MEMBERSHIP]->(${userMeta.nodeName}_${roleMeta.nodeName}_ms:Membership)
      WHERE (${userMeta.nodeName}_${roleMeta.nodeName}_ms)-[:IN_COMPANY]->(${userMeta.nodeName}_${companyMeta.nodeName})
         OR NOT (${userMeta.nodeName}_${roleMeta.nodeName}_ms)-[:IN_COMPANY]->(:${companyMeta.labelName})
      OPTIONAL MATCH (${userMeta.nodeName}_${roleMeta.nodeName}_ms)-[:HAS_ROLE]->(${userMeta.nodeName}_${roleMeta.nodeName}:${roleMeta.labelName})

      MATCH (${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}:${featureMeta.labelName})
      WHERE ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}.isCore = true 
      OR EXISTS {((${userMeta.nodeName}_${companyMeta.nodeName})-[:HAS_FEATURE]->(${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}))}
      RETURN ${userMeta.nodeName}, 
        ${userMeta.nodeName}_${roleMeta.nodeName}, 
        ${userMeta.nodeName}_${companyMeta.nodeName}, 
        ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}
    `;

    return this.neo4j.readOne(query);
  }

  async findByCode(params: { code: string }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      code: params.code,
    };

    query.query = `
      ${rbacExempt("authentication")}
      MATCH (user:User {code: $code, isDeleted: false})

      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)
      // membershipRoleMatch bound to the matched company alias: the activation-code
      // lookup has no $companyId param. See membership.query.ts.
      OPTIONAL MATCH (user)-[:HAS_MEMBERSHIP]->(user_role_ms:Membership)
      WHERE (user_role_ms)-[:IN_COMPANY]->(user_company)
         OR NOT (user_role_ms)-[:IN_COMPANY]->(:Company)
      OPTIONAL MATCH (user_role_ms)-[:HAS_ROLE]->(user_role:Role)
      RETURN user, user_role, user_company
    `;

    return this.neo4j.readOne(query);
  }

  async findMany(params: {
    term?: string;
    includeDeleted?: boolean;
    cursor?: JsonApiCursorInterface;
    /** Validated sort (from `parseJsonApiSort`); the default is `name ASC`, or the search score. */
    orderByFields?: SortCriterion[];
  }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, cursor: params.cursor });

    query.queryParams = {
      ...query.queryParams,
      term: buildFulltextTerm(params.term),
    };

    if (params.term && this.descriptor.fulltextIndexName) {
      query.query += `CALL db.index.fulltext.queryNodes("${this.descriptor.fulltextIndexName}", $term)
      YIELD node, score
      // Same tenant scoping as UserCypherService.default(): a company-scoped
      // caller sees only its own users, a platform administrator (no company
      // in context) sees everyone. EXISTS, not a bare pattern expression: with
      // no company in context initQuery binds no company variable, and a
      // pattern expression may not introduce one (Neo4j 42001), so the bare
      // form 500s every platform-wide search. (No backtick may appear in this
      // comment: the whole query is a template literal.)
      WHERE ($companyId IS NULL
      OR EXISTS {
        MATCH (node)-[:BELONGS_TO]->(company)
      })
      AND ${this.securityService.recordAccess({ label: userMeta.labelName, alias: "node", action: "read" })}

      WITH node as ${userMeta.nodeName}, score
      ${buildListOrderByClause({
        nodeAlias: userMeta.nodeName,
        sort: params.orderByFields,
        defaultOrderBy: codeOrderBy("user.name ASC"),
        scoreVariable: "score",
      })}
    `;
    } else {
      query.query += `
      ${this.userCypherService.default()}

      ${buildListOrderByClause({
        nodeAlias: userMeta.nodeName,
        sort: params.orderByFields,
        defaultOrderBy: codeOrderBy("user.name ASC"),
      })}
    `;
    }

    query.query += `
      {CURSOR}

      // The company is what makes the platform-wide list readable: an
      // administrator browsing every user needs to see which company each one
      // belongs to. OPTIONAL, because a system administrator belongs to none.
      OPTIONAL MATCH (${userMeta.nodeName})-[:BELONGS_TO]->(${userMeta.nodeName}_${companyMeta.nodeName}:${companyMeta.labelName})
      ${membershipRoleMatch({ userAlias: userMeta.nodeName, roleAlias: `${userMeta.nodeName}_role` })}
      RETURN ${userMeta.nodeName}, ${userMeta.nodeName}_role, ${userMeta.nodeName}_${companyMeta.nodeName}
    `;

    return this.neo4j.readMany(query);
  }

  async findManyByContentIds(params: {
    contentIds: string[];
    term?: string;
    includeDeleted?: boolean;
    /** Validated sort (from `parseJsonApiSort`); the default is `name ASC`. */
    orderByFields?: SortCriterion[];
  }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, fetchAll: true });

    query.queryParams = {
      ...query.queryParams,
      term: params.term,
      contentIds: params.contentIds,
    };

    query.query += `
     ${this.userCypherService.default()}
     MATCH (${userMeta.nodeName})-[:PUBLISHED|:EDITED]->(content)
     WHERE content.id IN $contentIds
      
      ${buildListOrderByClause({
        nodeAlias: userMeta.nodeName,
        sort: params.orderByFields,
        defaultOrderBy: codeOrderBy("user.name ASC"),
      })}
      {CURSOR}

      ${this.userCypherService.returnStatement()}
    `;

    return this.neo4j.readMany(query);
  }

  async findManyByCompany(params: {
    companyId: string;
    term?: string;
    includeDeleted?: boolean;
    isDeleted?: boolean;
    cursor?: JsonApiCursorInterface;
    /** Validated sort (from `parseJsonApiSort`); the default is `name ASC`. */
    orderByFields?: SortCriterion[];
  }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, cursor: params.cursor });

    // The requested company replaces the CLS one. Assigned, not appended: the
    // initQuery preamble also requires the CALLER to belong to the company,
    // which a platform administrator listing another company does not. The
    // explicit company MATCH binds `company`, so default()'s company predicate
    // uses the requested company; $currentUserId stays bound for the rule.
    query.queryParams = {
      ...query.queryParams,
      companyId: params.companyId,
      term: params.term,
      isDeleted: params.isDeleted ?? false,
    };

    query.query = `
      MATCH (company:Company {id: $companyId})
      ${this.userCypherService.default()}
      ${params.isDeleted ? `AND user.isDeleted = $isDeleted` : ``}
      ${params.term ? `AND toLower(user.name) CONTAINS toLower($term)` : ``}
      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      RETURN user, user_role
      ${buildListOrderByClause({
        nodeAlias: userMeta.nodeName,
        sort: params.orderByFields,
        defaultOrderBy: codeOrderBy("user.name ASC"),
      })}
    `;

    return this.neo4j.readMany(query);
  }

  /**
   * The role's members in the current company, for `GET roles/:roleId/users`.
   * A caller read: the caller's User read rule applies (spec 5.5), so a caller
   * whose rule is a path (e.g. only themselves) sees only the members it reaches.
   */
  async findInRole(params: {
    roleId: string;
    term?: string;
    cursor: JsonApiCursorInterface;
    /** Validated sort (from `parseJsonApiSort`); the default is `name ASC`. */
    orderByFields?: SortCriterion[];
  }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, cursor: params.cursor });

    query.queryParams = {
      ...query.queryParams,
      roleId: params.roleId,
      term: params.term,
    };

    query.query += `
      MATCH (user:User {isDeleted: false})-[:BELONGS_TO]->(company)
      WHERE ${this.securityService.recordAccess({ label: userMeta.labelName, alias: userMeta.nodeName, action: "read" })}
      ${params.term ? "AND toLower(user.name) CONTAINS toLower($term)" : ""}
      ${membershipRoleMatchRequired({ userAlias: "user", roleAlias: "role" })}

      WITH DISTINCT user
      ${buildListOrderByClause({
        nodeAlias: userMeta.nodeName,
        sort: params.orderByFields,
        defaultOrderBy: codeOrderBy("user.name ASC"),
      })}
      {CURSOR}

      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)
      RETURN user, user_role, user_company
    `;

    return this.neo4j.readMany(query);
  }

  /**
   * The current company's users who do not hold the role, for
   * `GET roles/:roleId/users?notInRole`. A caller read: the caller's User read
   * rule applies (spec 5.5), as in `findInRole`.
   */
  async findNotInRole(params: {
    roleId: string;
    term?: string;
    cursor: JsonApiCursorInterface;
    /** Validated sort (from `parseJsonApiSort`); the default is `name ASC`. */
    orderByFields?: SortCriterion[];
  }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, cursor: params.cursor });

    query.queryParams = {
      ...query.queryParams,
      roleId: params.roleId,
      term: params.term,
    };

    query.query += `
      MATCH (referenceRole:Role {id: $roleId})
      MATCH (user:User {isDeleted: false})-[:BELONGS_TO]->(company)
      WHERE NOT EXISTS {
        MATCH (user)-[:HAS_MEMBERSHIP]->(nr_ms:Membership)-[:HAS_ROLE]->(referenceRole)
        WHERE (nr_ms)-[:IN_COMPANY]->(:Company {id: $companyId})
           OR NOT (nr_ms)-[:IN_COMPANY]->(:Company)
      }
      AND ${this.securityService.recordAccess({ label: userMeta.labelName, alias: userMeta.nodeName, action: "read" })}
      ${params.term ? "AND toLower(user.name) CONTAINS toLower($term)" : ""}

      WITH DISTINCT user
      ${buildListOrderByClause({
        nodeAlias: userMeta.nodeName,
        sort: params.orderByFields,
        defaultOrderBy: codeOrderBy("user.name ASC"),
      })}
      {CURSOR}

      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company)
      RETURN user, user_role, user_company
    `;

    return this.neo4j.readMany(query);
  }

  async createUser(params: {
    userId: string;
    email: string;
    name: string;
    title?: string;
    bio?: string;
    password: string;
    avatar?: string;
    companyId: string;
    roleIds: string[];
    isActive?: boolean;
    phone?: string;
    termsAcceptedAt?: string;
    marketingConsent?: boolean;
    marketingConsentAt?: string;
  }): Promise<User> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      currentUserId: this.clsService.has("userId") ? this.clsService.get("userId") : null,
      userId: params.userId,
      email: params.email.toLowerCase(),
      name: params.name,
      title: params.title ?? "",
      bio: params.bio ?? "",
      password: params.password,
      isActive: params.isActive ?? false,
      phone: params.phone ?? "",
      avatar: params.avatar ?? "",
      code: randomUUID(),
      codeExpiration: new Date(new Date().getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      companyId: params.companyId,
      roleIds: params.roleIds ?? [],
      membershipId: randomUUID(),
      termsAcceptedAt: params.termsAcceptedAt ?? null,
      marketingConsent: params.marketingConsent ?? false,
      marketingConsentAt: params.marketingConsentAt ?? null,
    };

    query.query = `
      MATCH (company:Company {id: $companyId})
      CREATE (user:User {
        id: $userId,
        email: $email,
        name: $name,
        title: $title,
        bio: $bio,
        password: $password,
        isDeleted: false,
        isActive: $isActive,
        phone: $phone,
        code: $code,
        ${params.avatar ? "avatar: $avatar," : ""}
        ${params.termsAcceptedAt ? "termsAcceptedAt: datetime($termsAcceptedAt)," : ""}
        marketingConsent: $marketingConsent,
        ${params.marketingConsentAt ? "marketingConsentAt: datetime($marketingConsentAt)," : ""}
        codeExpiration: datetime($codeExpiration),
        createdAt: datetime(),
        updatedAt: datetime()
      })-[:BELONGS_TO]->(company)

      // Always create the (user, company) Membership — the BELONGS_TO ⇄ Membership
      // invariant holds even when the user starts with no roles.
      WITH user, company
      ${grantCompanyRoles({ userAlias: "user", companyAlias: "company" })}
    `;

    await this.neo4j.writeOne(query);

    return this.findByUserId({ userId: params.userId, companyId: params.companyId });
  }

  async resetCode(params: { userId: string }): Promise<User> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      code: randomUUID(),
      codeExpiration: new Date(new Date().getTime() + 24 * 60 * 60 * 1000).toISOString(),
    };

    query.query += `
      MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company)
      SET user.code=$code, user.codeExpiration=datetime($codeExpiration)
    `;

    await this.withRecordAccess({ ids: [params.userId], action: "update", afterCheck: true }, (tx) =>
      this.runWrite(query, tx),
    );

    return this.findByUserId({ userId: params.userId });
  }

  async putUser(params: {
    isAdmin: boolean;
    userId: string;
    email: string;
    name?: string;
    title?: string;
    bio?: string;
    password?: string;
    avatar?: string;
    roles?: string[];
    isActive?: boolean;
    phone?: string;
    preserveAvatar?: boolean;
    /** The caller is editing their own user — see the company scoping note below. */
    isSelf?: boolean;
  }): Promise<void> {
    const setClauses = [];
    // `name` is optional on the PUT DTO: an omitted name must leave the stored
    // name untouched, never overwrite it with null.
    if (params.name !== undefined) setClauses.push("user.name = $name");
    setClauses.push("user.email = $email");
    setClauses.push("user.title = $title");
    setClauses.push("user.bio = $bio");
    if (!params.preserveAvatar) setClauses.push("user.avatar = $avatar");
    const hasNewPassword = params.password !== undefined && params.password !== "";
    if (hasNewPassword) setClauses.push("user.password = $password");
    if (params.isActive !== undefined) {
      params.isActive = params.isActive ? true : false;
      setClauses.push("user.isActive = $isActive");
    }
    if (params.phone !== undefined) setClauses.push("user.phone = $phone");

    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      email: params.email.toLowerCase(),
      name: params.name,
      title: params.title ?? null,
      bio: params.bio ?? null,
      password: params.password,
      avatar: params.avatar ?? null,
      roleIds: params.roles ?? [],
      membershipId: randomUUID(),
      isActive: params.isActive,
      phone: params.phone ?? null,
    };

    // `initQuery` emits its own company MATCH only when a company is in context;
    // this method replaces the whole query, so it has to make the same call.
    // A user can legitimately have no company (the seeded Administrator has
    // none), and then `$companyId` is null — an unconditional
    // `MATCH (company:Company {id: $companyId})` matches zero rows, so the SET
    // never runs and the endpoint still answers 200 with the unchanged user.
    // Dropping the match is only safe when the caller edits their OWN user: for
    // anyone else's user this match is what confines a CompanyAdministrator to
    // their own company. Roles are company-scoped, so the role block below stays
    // gated on the company being matched.
    //
    // When the caller edits SOMEONE ELSE the user must also BELONG_TO that
    // company: matching the company alone left `user` unbound to it, so a
    // CompanyAdministrator could rewrite the email/password of any user on the
    // platform by id.
    const scopeToCompany = !!query.queryParams.companyId || !params.isSelf;

    query.query = `
      ${
        !params.isSelf
          ? this.companyScopedUserMatch()
          : `
            ${scopeToCompany ? `MATCH (company:Company {id: $companyId})` : ``}
            MATCH (user:User {id: $userId})
          `
      }
      SET ${setClauses.join(", ")}

      ${
        // A new password ends every OAuth grant of the user: a connected MCP
        // client must not outlive the credential it was authorised under. Inside
        // this query, so it runs only when the user matched (a caller confined
        // to another company revokes nothing).
        hasNewPassword
          ? `
            WITH user${scopeToCompany ? ", company" : ""}
            ${this.revokeOAuthTokensClause("user")}
          `
          : ``
      }

      ${
        scopeToCompany && params.isAdmin && params.roles !== undefined
          ? `
            // Drop the roles this user no longer holds IN THIS COMPANY.
            // Platform memberships (no IN_COMPANY edge) are untouched here.
            WITH user, company
            OPTIONAL MATCH (user)-[:HAS_MEMBERSHIP]->(put_ms:Membership)-[:IN_COMPANY]->(company)
            OPTIONAL MATCH (put_ms)-[stale:HAS_ROLE]->(stale_role:Role)
            WHERE NOT stale_role.id IN $roleIds
            DELETE stale

            WITH DISTINCT user, company
            ${grantCompanyRoles({ userAlias: "user", companyAlias: "company" })}
          `
          : ``
      }
    `;

    await this.withRecordAccess(
      {
        ids: [params.userId],
        action: "update",
        afterCheck: true,
        ...(params.roles?.length ? { relatedIds: [{ label: roleMeta.labelName, ids: params.roles }] } : {}),
      },
      (tx) => this.runWrite(query, tx),
    );
  }

  async updateAvatar(params: { userId: string; avatar?: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      avatar: params.avatar ?? null,
    };

    query.query = `
      MATCH (user:User {id: $userId})
      SET user.avatar = $avatar, user.updatedAt = datetime()
    `;

    await this.neo4j.writeOne(query);
  }

  /**
   * Stores the sign-up source on the user. Only the six source keys present in
   * `source` are written, as one map parameter merged into the node.
   */
  async setSignupSource(params: { userId: string; source: SignupSource }): Promise<void> {
    const source = sanitiseSignupSource(params.source);
    if (!source) return;

    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      source,
    };

    // Assigned, not appended: a by-id write of a freshly created user must not
    // depend on the request context bound by initQuery (same as updateAvatar).
    query.query = `
      MATCH (user:User {id: $userId})
      SET user += $source
    `;

    await this.neo4j.writeOne(query);
  }

  /**
   * `isPlatformAdmin` reaches any user by id; otherwise only a user belonging
   * to the request company is reactivated (see `companyScopedUserMatch`).
   */
  async reactivate(params: { userId: string; isPlatformAdmin?: boolean }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
    };

    query.query = `
      ${params.isPlatformAdmin ? `MATCH (user:User {id: $userId})` : this.companyScopedUserMatch()}
      SET user.isDeleted = false
    `;

    await this.withRecordAccess({ ids: [params.userId], action: "update", afterCheck: true }, (tx) =>
      this.runWrite(query, tx),
    );
  }

  /**
   * `isPlatformAdmin` reaches any user by id; otherwise only a user belonging
   * to the request company is updated (see `companyScopedUserMatch`).
   */
  async patchRate(params: { userId: string; rate: number; isPlatformAdmin?: boolean }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      rate: params.rate,
    };

    query.query = `
      ${params.isPlatformAdmin ? `MATCH (user:User {id: $userId})` : this.companyScopedUserMatch()}
      SET user.rate = $rate,
          user.updatedAt = datetime()
    `;

    await this.withRecordAccess({ ids: [params.userId], action: "update", afterCheck: true }, (tx) =>
      this.runWrite(query, tx),
    );
  }

  async patchLanguage(params: { userId: string; language: string }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      language: params.language,
    };

    // Scoped to the signed-in user bound by initQuery (inside their company when
    // there is one, so platform administrators without a company can save too).
    query.query += `
      WITH currentUser AS user
      WHERE user.id = $userId
      SET user.language = $language,
          user.updatedAt = datetime()
    `;

    await this.withRecordAccess({ ids: [params.userId], action: "update", afterCheck: true }, (tx) =>
      this.runWrite(query, tx),
    );
  }

  /**
   * The bare user node (no company, roles or features), by id or by email, so
   * callers can read a stored attribute such as `language`. Undefined when no
   * user matches.
   */
  async findForLanguage(params: { userId?: string; email?: string }): Promise<User | undefined> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model });

    query.queryParams = params.userId
      ? { ...query.queryParams, userId: params.userId }
      : { ...query.queryParams, email: (params.email ?? "").toLowerCase() };

    // Assigned, not appended: a language lookup must not depend on who is signed
    // in or on the company context (same as findByEmail).
    query.query = params.userId
      ? `
      ${rbacExempt("language lookup")}
      MATCH (user:User {id: $userId})
      RETURN user
    `
      : `
      ${rbacExempt("language lookup")}
      MATCH (user:User)
      WHERE toLower(user.email) = $email
      RETURN user
    `;

    return (await this.neo4j.readOne(query)) ?? undefined;
  }

  /**
   * `isSelf` (the controller has checked the caller IS `userId`) matches the
   * user by id, so a platform administrator without a company can still set
   * their own avatar. Anyone else's avatar is reachable only inside the
   * request company (see `companyScopedUserMatch`).
   */
  async patchAvatar(params: { userId: string; avatar: string; isSelf?: boolean }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
      avatar: params.avatar,
    };

    query.query = `
      ${params.isSelf ? `MATCH (user:User {id: $userId})` : this.companyScopedUserMatch()}
      SET user.avatar = $avatar,
          user.updatedAt = datetime()
    `;

    await this.withRecordAccess({ ids: [params.userId], action: "update", afterCheck: true }, (tx) =>
      this.runWrite(query, tx),
    );
  }

  /**
   * Whether `deleteUser` with the same parameters would delete somebody. The caller's delete rule is
   * enforced by the first line (403 / 404 as `deleteUser`); what follows only asks whether the user is
   * there. A caller confined to a company gets `false` for another company's user.
   */
  async isDeletionReachable(params: { userId: string; isPlatformAdmin?: boolean }): Promise<boolean> {
    await this.assertRecordAccess({ ids: [params.userId], action: "delete" });

    if (params.isPlatformAdmin === true) {
      // Any user, also while the request names a company (x-companyid): the match takes its
      // `$companyId IS NULL` branch. Only the seed's parameters are used, not its text, which asks
      // that the caller belongs to the company.
      const seed = this.neo4j.initQuery({ serialiser: this.descriptor.model });
      return this.findsUser({
        query: this.buildDefaultMatch({ searchField: "id", action: "delete", blockCompanyAndUser: true }),
        queryParams: { ...seed.queryParams, companyId: null, searchValue: params.userId },
      });
    }

    const probe = this.buildCompanyExistenceProbe({ searchField: "id" });
    // With no company the probe looks in every company: nobody but a platform administrator may.
    if (!probe.companyId) return false;
    return this.findsUser({
      query: probe.query,
      queryParams: { companyId: probe.companyId, currentUserId: null, searchValue: params.userId },
    });
  }

  private async findsUser(params: { query: string; queryParams: Record<string, unknown> }): Promise<boolean> {
    const ids = await this.neo4j.readScalars({
      query: `${params.query} RETURN user.id AS id`,
      queryParams: params.queryParams,
      map: (row) => String(row.id),
    });
    return ids.length > 0;
  }

  /**
   * Soft-deletes a user. `isPlatformAdmin` reaches any user by id; otherwise
   * only a user belonging to the request company (`$companyId`) is deleted.
   * The previous unbound `MATCH (company:Company)` matched every company, so
   * any caller could soft-delete any user on the platform.
   *
   * The same query revokes every OAuth token of the user (`isDeleted` is
   * global, so all companies' tokens): a connected MCP client would otherwise
   * keep refreshing forever.
   */
  async deleteUser(params: { userId: string; isPlatformAdmin?: boolean }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
    };

    query.query = `
      ${params.isPlatformAdmin ? `MATCH (user:User {id: $userId})` : this.companyScopedUserMatch()}
      SET user.isDeleted = true
      WITH user
      ${this.revokeOAuthTokensClause("user")}
    `;

    await this.withRecordAccess({ ids: [params.userId], action: "delete" }, (tx) => this.runWrite(query, tx));
  }

  async addUserToRole(params: { userId: string; roleId: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      roleId: params.roleId,
      userId: params.userId,
      membershipId: randomUUID(),
      roleIds: [params.roleId],
    };

    // Administrator is a PLATFORM role: it lives on the membership with no IN_COMPANY
    // edge. Every other role is granted on the CLS company's membership.
    if (params.roleId === RoleId.Administrator) {
      query.query += `
        MATCH (user:User {id: $userId})
        ${grantPlatformRole({ userAlias: "user" })}
      `;
    } else {
      query.query += `
        MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company)
        ${grantCompanyRoles({ userAlias: "user", companyAlias: "company" })}
      `;
    }

    await this.neo4j.writeOne(query);
    // The user's cached responses were filtered by the old roles.
    await this.cacheService?.deleteUserCache(params.userId);
  }

  async removeUserFromRole(params: { roleId: string; userId: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      roleId: params.roleId,
      userId: params.userId,
      administratorRoleId: RoleId.Administrator,
    };

    // A company role is removed only from a user who BELONGS_TO the request
    // company, mirroring the grant in addUserToRole. Administrator lives on the
    // platform membership (no IN_COMPANY) and needs no company.
    query.query += `
      MATCH (user:User {id: $userId})-[:HAS_MEMBERSHIP]->(rm_ms:Membership)
      WHERE ((user)-[:BELONGS_TO]->(:Company {id: $companyId}) AND (rm_ms)-[:IN_COMPANY]->(:Company {id: $companyId}))
         OR ($roleId = $administratorRoleId AND NOT (rm_ms)-[:IN_COMPANY]->(:Company))
      MATCH (rm_ms)-[rel:HAS_ROLE]->(:Role {id: $roleId})
      DELETE rel
    `;

    await this.neo4j.writeOne(query);
    // The user's cached responses were filtered by the old roles.
    await this.cacheService?.deleteUserCache(params.userId);
  }

  /**
   * Find all platform administrators (the platform owners)
   * These users have the Administrator role and receive internal payment notifications.
   */
  async findPlatformAdministrators(): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, fetchAll: true });

    query.queryParams = {
      administratorRoleId: RoleId.Administrator,
    };

    query.query = `
      ${rbacExempt("admins to notify")}
      MATCH (user:User {isDeleted: false})-[:HAS_MEMBERSHIP]->(pa_ms:Membership)
      WHERE NOT (pa_ms)-[:IN_COMPANY]->(:Company)
      MATCH (pa_ms)-[:HAS_ROLE]->(:Role {id: $administratorRoleId})
      RETURN DISTINCT user
    `;

    return this.neo4j.readMany(query);
  }

  /**
   * Find company admins for a Stripe customer
   * Query path: StripeCustomer -> Company <- User with CompanyAdministrator role
   */
  async findCompanyAdminsByStripeCustomerId(params: { stripeCustomerId: string }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, fetchAll: true });

    query.queryParams = {
      stripeCustomerId: params.stripeCustomerId,
      companyAdminRoleId: RoleId.CompanyAdministrator,
    };

    query.query = `
      ${rbacExempt("admins to notify")}
      MATCH (stripeCustomer:StripeCustomer {stripeCustomerId: $stripeCustomerId})
      MATCH (company:Company)<-[:BELONGS_TO]-(stripeCustomer)
      MATCH (user:User {isDeleted: false})-[:BELONGS_TO]->(company)
      MATCH (user)-[:HAS_MEMBERSHIP]->(ca_ms:Membership)-[:IN_COMPANY]->(company)
      MATCH (ca_ms)-[:HAS_ROLE]->(:Role {id: $companyAdminRoleId})
      // membershipRoleMatch bound to the matched company alias: this query has no
      // $companyId param. See membership.query.ts.
      OPTIONAL MATCH (user)-[:HAS_MEMBERSHIP]->(user_role_ms:Membership)
      WHERE (user_role_ms)-[:IN_COMPANY]->(company)
         OR NOT (user_role_ms)-[:IN_COMPANY]->(:Company)
      OPTIONAL MATCH (user_role_ms)-[:HAS_ROLE]->(user_role:Role)
      RETURN user, user_role
    `;

    return this.neo4j.readMany(query);
  }

  /**
   * Find company admins by company ID
   * Used for deletion warning notifications
   */
  async findAdminsByCompanyId(params: { companyId: string }): Promise<User[]> {
    const query = this.neo4j.initQuery({ serialiser: this.descriptor.model, fetchAll: true });

    query.queryParams = {
      companyId: params.companyId,
      companyAdminRoleId: RoleId.CompanyAdministrator,
    };

    query.query = `
      ${rbacExempt("admins to notify")}
      MATCH (company:Company {id: $companyId})
      MATCH (user:User {isDeleted: false})-[:BELONGS_TO]->(company)
      MATCH (user)-[:HAS_MEMBERSHIP]->(ca_ms:Membership)-[:IN_COMPANY]->(company)
      MATCH (ca_ms)-[:HAS_ROLE]->(:Role {id: $companyAdminRoleId})
      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      RETURN user, user_role
    `;

    return this.neo4j.readMany(query);
  }
}

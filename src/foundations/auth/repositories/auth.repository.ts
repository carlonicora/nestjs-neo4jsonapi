import { Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ClsService } from "nestjs-cls";
import { RoleId } from "../../../common/constants/system.roles";
import { DataModelInterface } from "../../../common/interfaces/datamodel.interface";
import { modelRegistry } from "../../../common/registries/registry";
import { AbstractRepository } from "../../../core/neo4j/abstracts/abstract.repository";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { SecurityService } from "../../../core/security/services/security.service";
import { Company, CompanyDescriptor, companyMeta } from "../../company";
import { featureMeta } from "../../feature/entities/feature.meta";
import { membershipRoleMatch } from "../../membership/queries/membership.query";
import { ModuleModel } from "../../module/entities/module.model";
import type { Module } from "../../module/entities/module.entity";
import {
  adminModuleQuery,
  effectivePermissionCypher,
  featureModuleQuery,
} from "../../module/queries/feature.module.query";
import { Role } from "../../role/entities/role";
import { userMeta } from "../../user";
import { User } from "../../user/entities/user";
import { AuthCode } from "../entities/auth.code";
import { authCodeMeta } from "../entities/auth.code.meta";
import { Auth, AuthDescriptor } from "../entities/auth";
import { authMeta } from "../entities/auth.meta";
import { revokeUserOAuthTokensClause } from "../../oauth/queries/revoke-user-oauth-tokens.query";

/**
 * Auth is deliberately NOT company-scoped (see entities/auth.ts) and every
 * method here is bespoke — JWT signing lives in AuthService, and reads
 * enrich the user with role/company/feature/module permissions via a
 * hand-written Cypher CASE cascade that doesn't map onto the generic
 * descriptor CRUD (create/put/patch/find/findById). None of
 * AbstractRepository's inherited generic methods are used; extending it
 * here is for descriptor typing consistency only.
 *
 * Two methods collide by name with AbstractRepository's generic surface but
 * have incompatible signatures/return types (this repo's `findById` takes
 * `{ authId }` and does permission-enrichment; its `create` takes
 * `{ authId, userId, token, expiration }` and returns the created Auth) —
 * both were renamed (`findAuthById`, `createSession`) to resolve the
 * TS2416 override collision. AuthRepository has no external callers other
 * than AuthService, so these are internal-only renames.
 */
@Injectable()
export class AuthRepository extends AbstractRepository<Auth, typeof AuthDescriptor.relationships> {
  protected readonly descriptor = AuthDescriptor;

  constructor(neo4j: Neo4jService, securityService: SecurityService, clsService: ClsService) {
    super(neo4j, securityService, clsService);
  }

  /**
   * Models are resolved from the registry rather than referenced statically so
   * that an application which registers an extended model (extra
   * childrenTokens, extra relationships) is served ITS model here — mirrors
   * ContentRepository.getContentModel().
   */
  private getAuthModel(): DataModelInterface<Auth> {
    const model = modelRegistry.get(authMeta.nodeName);
    if (!model) {
      throw new Error(`AuthModel not found in registry for nodeName: ${authMeta.nodeName}`);
    }
    return model as DataModelInterface<Auth>;
  }

  private getAuthCodeModel(): DataModelInterface<AuthCode> {
    const model = modelRegistry.get(authCodeMeta.nodeName);
    if (!model) {
      throw new Error(`AuthCodeModel not found in registry for nodeName: ${authCodeMeta.nodeName}`);
    }
    return model as DataModelInterface<AuthCode>;
  }

  private getUserModel(): DataModelInterface<User> {
    const model = modelRegistry.get(userMeta.nodeName);
    if (!model) {
      throw new Error(`UserModel not found in registry for nodeName: ${userMeta.nodeName}`);
    }
    return model as DataModelInterface<User>;
  }

  /**
   * Bespoke constraint set: the inherited AbstractRepository.onModuleInit would
   * also derive a FULLTEXT index over the descriptor's string fields — which
   * here are the live session token and the company-selection token. Neither
   * has any business being searchable text.
   */
  async onModuleInit() {
    await this.neo4j.writeOne({
      query: `CREATE CONSTRAINT authcode_id IF NOT EXISTS FOR (authcode:AuthCode) REQUIRE authcode.id IS UNIQUE`,
    });

    await this.neo4j.writeOne({
      query: `CREATE CONSTRAINT auth_id IF NOT EXISTS FOR (auth:Auth) REQUIRE auth.id IS UNIQUE`,
    });
  }

  async setLastLogin(params: { userId: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      userId: params.userId,
    };

    query.query = `
      MATCH (user:User {id: $userId}) SET user.lastLogin = datetime() RETURN user
    `;

    await this.neo4j.writeOne(query);
  }

  async findByCode(params: { code: string }): Promise<AuthCode> {
    const query = this.neo4j.initQuery({ serialiser: this.getAuthCodeModel() });

    query.queryParams = {
      authCodeId: params.code,
    };

    query.query = `
      MATCH (authcode:AuthCode {id: $authCodeId})<-[:HAS_AUTH_CODE]-(authcode_auth:Auth)
      RETURN authcode, authcode_auth
    `;

    return this.neo4j.readOne(query);
  }

  /**
   * Uses an auth code up and returns the id of its Auth, or null when the code
   * is unknown, already used or expired. A code is single-use: it is deleted
   * by the exchange, expired or not, so a replay finds nothing. The SET takes
   * the node's write lock before anything is read, so two concurrent exchanges
   * of one code cannot both succeed: the second waits, then fails on the
   * deleted node.
   */
  async consumeCode(params: { code: string }): Promise<string | null> {
    const [result] = await this.neo4j.executeInTransaction([
      {
        query: `
          MATCH (authcode:AuthCode {id: $authCodeId})<-[:HAS_AUTH_CODE]-(authcode_auth:Auth)
          SET authcode.consumedAt = datetime()
          WITH authcode, authcode_auth, authcode.expiration > datetime() AS valid
          DETACH DELETE authcode
          WITH authcode_auth, valid
          WHERE valid
          RETURN authcode_auth.id AS authId
        `,
        params: { authCodeId: params.code },
      },
    ]);

    return result?.records?.[0]?.get("authId") ?? null;
  }

  async findAuthById(params: { authId: string }): Promise<Auth | null> {
    const query = this.neo4j.initQuery({ serialiser: this.getAuthModel() });

    query.queryParams = {
      ...query.queryParams,
      authId: params.authId,
    };

    // Role hydration is bound to the `auth_user_company` ALIAS rather than to
    // `$companyId` (the membershipRoleMatch helper): the auth-code exchange runs
    // UNAUTHENTICATED, so CLS carries no companyId and `$companyId` would be null,
    // which would silently reduce the session to platform-level roles only. The
    // alias-bound form is the same shape the permission core uses
    // (feature.module.query.ts) and keeps the returned roles consistent with the
    // company returned on the very same row. Platform memberships (no IN_COMPANY
    // edge) are still included, so the global Administrator keeps its roles.
    // The auth-code exchange hands this Auth (and its id, the refresh token) to an
    // unauthenticated caller: an expired Auth must not be returned.
    query.query = `
      MATCH (auth:Auth {id: $authId})
      WHERE auth.expiration > datetime()
      MATCH (auth)<-[:HAS_AUTH]-(auth_user:User)
      OPTIONAL MATCH (auth_user)-[:BELONGS_TO]->(auth_user_company:Company)
      OPTIONAL MATCH (auth_user)-[:HAS_MEMBERSHIP]->(auth_user_role_ms:Membership)
      WHERE (auth_user_role_ms)-[:IN_COMPANY]->(auth_user_company)
         OR NOT (auth_user_role_ms)-[:IN_COMPANY]->(:Company)
      OPTIONAL MATCH (auth_user_role_ms)-[:HAS_ROLE]->(auth_user_role:Role)
      OPTIONAL MATCH (auth_user_company)-[:HAS_CONFIGURATION]->(auth_user_company_configuration:Configuration)
      OPTIONAL MATCH (auth_user_company)-[:HAS_FEATURE]->(auth_user_company_feature:Feature)
      RETURN auth, auth_user, auth_user_role, auth_user_company, auth_user_company_configuration, auth_user_company_feature
    `;

    const auth: Auth | null = await this.neo4j.readOne(query);
    if (!auth) return null;

    auth.user.module = await this.findSessionModules(auth.user);

    return auth;
  }

  async deleteByCode(params: { code: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      authCodeId: params.code,
    };

    query.query = `
      MATCH (authcode:AuthCode {id: $authCodeId})
      DETACH DELETE authcode
    `;

    await this.neo4j.writeOne(query);
  }

  /**
   * Logout. A token that carries its session id (`sid`) deletes that session, scoped to its
   * user; an older token without one is matched by the token text itself.
   */
  async deleteByToken(params: { token: string; sessionId?: string; userId?: string }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: AuthDescriptor.model });

    if (params.sessionId && params.userId) {
      query.queryParams = {
        ...query.queryParams,
        searchValue: params.sessionId,
        userId: params.userId,
      };

      // Assigned, not appended (see findSession): a user removed from the CLS company can still log out.
      query.query = `
        ${this.buildDefaultMatch({ searchField: "id", action: "delete" })}
        MATCH (:User {id: $userId})-[:HAS_AUTH]->(auth)
        DETACH DELETE auth
      `;
    } else {
      query.queryParams = {
        token: params.token,
      };

      query.query = `
        MATCH (auth:Auth {token: $token})
        DETACH DELETE auth
      `;
    }

    await this.neo4j.writeOne(query);
  }

  async createCode(params: { authCodeId: string; authId: string; expiration: Date }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      authCodeId: params.authCodeId,
      authId: params.authId,
      expiration: params.expiration.toISOString(),
    };

    query.query = `
      MATCH (auth:Auth {id: $authId})
      CREATE (authcode:AuthCode {
        id: $authCodeId,
        expiration: datetime($expiration),
        createdAt: datetime(),
        updatedAt: datetime()
      })
      WITH auth, authcode
      MERGE (auth)-[:HAS_AUTH_CODE]->(authcode)
    `;

    await this.neo4j.writeOne(query);
  }

  async refreshToken(params: { authId: string; token: string }): Promise<Auth> {
    const query = this.neo4j.initQuery({ serialiser: this.getAuthModel() });

    query.queryParams = {
      authId: params.authId,
      token: params.token,
      idleSeconds: this.securityService.refreshIdleSeconds,
      maxSeconds: this.securityService.refreshMaxSeconds,
    };

    // The expiry and ceiling guards are repeated here (not only in findByRefreshToken)
    // so an Auth that expires between the read and this write is never extended. The
    // new expiration slides to now + idle, but never past the session's ceiling
    // (session start + max).
    query.query = `
      MATCH (auth:Auth {id: $authId})
      WHERE auth.expiration > datetime() AND coalesce(auth.startedAt, auth.createdAt) + duration({seconds: $maxSeconds}) > datetime()
      WITH auth, coalesce(auth.startedAt, auth.createdAt) + duration({seconds: $maxSeconds}) AS ceiling
      SET auth.token = $token,
      auth.expiration = CASE WHEN datetime() + duration({seconds: $idleSeconds}) < ceiling THEN datetime() + duration({seconds: $idleSeconds}) ELSE ceiling END
      RETURN auth
    `;

    return this.neo4j.writeOne(query);
  }

  async findByRefreshToken(params: { authId: string }): Promise<Auth> {
    const query = this.neo4j.initQuery({ serialiser: this.getAuthModel() });

    query.queryParams = {
      authId: params.authId,
      maxSeconds: this.securityService.refreshMaxSeconds,
    };

    // The refresh endpoint is unauthenticated and the Auth id IS the credential:
    // an expired Auth, or one past its ceiling, must never match, or a refresh
    // token would be valid forever (each refresh pushes the expiration out again).
    query.query = `
      MATCH (auth:Auth {id: $authId})<-[:HAS_AUTH]-(auth_user:User)
      WHERE auth.expiration > datetime() AND coalesce(auth.startedAt, auth.createdAt) + duration({seconds: $maxSeconds}) > datetime()
      RETURN auth, auth_user
    `;

    return this.neo4j.readOne(query);
  }

  async findValidToken(params: { userId: string }): Promise<Auth> {
    const query = this.neo4j.initQuery({ serialiser: this.getAuthModel() });

    query.queryParams = {
      userId: params.userId,
      expiration: {
        gte: new Date(),
      },
    };

    query.query = `
      MATCH (auth:Auth {userId: $userId, expiration: $expiration})
      RETURN auth
    `;

    return this.neo4j.readOne(query);
  }

  /**
   * Reads the user together with the roles effective in a single company.
   *
   * `companyId` scopes BOTH the company hydration and the membership role read to
   * one explicit company (login/company-switch/refresh); platform memberships (no
   * IN_COMPANY edge) always resolve regardless. When omitted, `$companyId` keeps
   * the CLS value injected by `initQuery()` — identical to the previous behaviour.
   */
  async findUserById(params: { userId: string; companyId?: string }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.getUserModel() });

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
    };

    if (params.companyId) query.queryParams.companyId = params.companyId;

    query.query = `
      MATCH (user:User {id: $userId})
      ${membershipRoleMatch({ userAlias: "user", roleAlias: "user_role" })}
      OPTIONAL MATCH (user)-[:BELONGS_TO]->(user_company:Company${params.companyId ? ` {id: $companyId}` : ``})
      MATCH (${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}:${featureMeta.labelName})
      WHERE ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}.isCore = true
      OR EXISTS {((${userMeta.nodeName}_${companyMeta.nodeName})-[:HAS_FEATURE]->(${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}))}

      RETURN user, user_role, user_company, ${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}
    `;

    return this.neo4j.readOne(query);
  }

  async countUserCompanies(params: { userId: string }): Promise<number> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
    };

    query.query = `
      MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company:Company)
      RETURN count(DISTINCT company) AS total
    `;

    // Scalar aggregate read (a count, not an entity fetch); mirrors the sanctioned
    // getCompanyAdminGuard pattern in UserRepository. Company scope is derived
    // graph-side from the user, so buildDefaultMatch does not apply: this runs
    // pre-session, when CLS holds no companyId at all.
    const result = await this.neo4j.read(query.query, query.queryParams); // nja-lint-ignore raw-neo4j-query — scalar COUNT, justified above
    const total = result.records[0]?.get("total");

    return total?.toNumber?.() ?? Number(total ?? 0);
  }

  /**
   * The companies the user belongs to — the list rendered by the company-selection
   * screen and the company switcher.
   */
  async findUserCompanies(params: { userId: string }): Promise<Company[]> {
    const query = this.neo4j.initQuery({ serialiser: CompanyDescriptor.model, fetchAll: true });

    query.queryParams = {
      ...query.queryParams,
      userId: params.userId,
    };

    query.query = `
      MATCH (:User {id: $userId})-[:BELONGS_TO]->(${companyMeta.nodeName}:${companyMeta.labelName})
      RETURN ${companyMeta.nodeName}
      ORDER BY ${companyMeta.nodeName}.name
    `;

    return this.neo4j.readMany(query);
  }

  /**
   * `companyId` pins the session being created to one company: the roles baked
   * into the JWT (signed by AuthService from the same user object) and the roles
   * hydrated onto the returned Auth payload must describe the SAME company, or a
   * user who belongs to more than one company would get a session whose company
   * and roles disagree.
   */
  async createSession(params: {
    authId: string;
    userId: string;
    token: string;
    /** Session start; a company switch passes the source session's start. Defaults to now. */
    startedAt?: Date;
    companyId?: string;
    /** True when this login cleared a pending account deletion; stored so findAuthByCode returns it too. */
    deletionCancelled?: boolean;
  }): Promise<Auth> {
    const user = await this.findUserById({ userId: params.userId, companyId: params.companyId });
    // Fixed literal, no request input: only written when a login hook cancelled a deletion.
    const deletionCancelledSet = params.deletionCancelled === true ? "SET auth.deletionCancelled = true" : "";

    const query = this.neo4j.initQuery({ serialiser: this.getAuthModel() });
    query.queryParams = {
      ...query.queryParams,
      authId: params.authId,
      userId: params.userId,
      token: params.token,
      startedAt: (params.startedAt ?? new Date()).toISOString(),
      idleSeconds: this.securityService.refreshIdleSeconds,
      maxSeconds: this.securityService.refreshMaxSeconds,
    };

    // The refresh token's expiry is computed by the database, on the same clock as
    // refreshToken: the earlier of now + idle and the session's ceiling (start + max).
    const createAuth = `
      MATCH (auth_user:User {id: $userId})
      WITH auth_user, datetime($startedAt) + duration({seconds: $maxSeconds}) AS ceiling
      CREATE (auth:Auth {
        id: $authId,
        token: $token,
        expiration: CASE WHEN datetime() + duration({seconds: $idleSeconds}) < ceiling THEN datetime() + duration({seconds: $idleSeconds}) ELSE ceiling END,
        startedAt: datetime($startedAt),
        createdAt: datetime(),
        updatedAt: datetime()
      })
      CREATE (auth_user)-[:HAS_AUTH]->(auth)
    `;

    // Login runs before CLS carries a companyId, so bind the membership role read to
    // the company `findUserById` resolved for this user (sanctioned explicit-company
    // pattern); platform memberships resolve regardless of the value.
    if (user.company?.id) query.queryParams.companyId = user.company.id;

    // Platform administrator: holds the Administrator role on a platform membership
    // (no IN_COMPANY edge) and therefore has no company in scope. Previously
    // expressed as "exactly one role and it is Administrator" — under the membership
    // model an administrator may legitimately hold several platform roles.
    if (user.role?.some((role: Role) => role.id === RoleId.Administrator) && !user.company) {
      query.query = `
        ${createAuth}
      ${deletionCancelledSet}

        WITH auth, auth_user
        ${membershipRoleMatch({ userAlias: "auth_user", roleAlias: "auth_user_role" })}
        WITH auth, auth_user, collect(DISTINCT auth_user_role) AS auth_user_roles
        OPTIONAL MATCH (perm_role:Role)-[perm:HAS_PERMISSIONS]->(module:Module)
        WHERE perm_role IN auth_user_roles
        WITH auth, auth_user, auth_user_roles, module, collect(perm) AS rolePerms,
             coalesce(apoc.convert.fromJsonList(module.permissions), []) AS modPerms

WITH auth, auth_user, auth_user_roles, module, rolePerms,
CASE
    WHEN head([p IN modPerms WHERE p.type = "create"]) IS NULL THEN false
    ELSE head([p IN modPerms WHERE p.type = "create"]).value
  END AS defaultCreate,
CASE
    WHEN head([p IN modPerms WHERE p.type = "read"]) IS NULL THEN false
    ELSE head([p IN modPerms WHERE p.type = "read"]).value
  END AS defaultRead,
CASE
    WHEN head([p IN modPerms WHERE p.type = "update"]) IS NULL THEN false
    ELSE head([p IN modPerms WHERE p.type = "update"]).value
  END AS defaultUpdate,
CASE
    WHEN head([p IN modPerms WHERE p.type = "delete"]) IS NULL THEN false
    ELSE head([p IN modPerms WHERE p.type = "delete"]).value
  END AS defaultDelete

WITH auth, auth_user, auth_user_roles, module, defaultCreate, defaultRead, defaultUpdate, defaultDelete,
     apoc.coll.flatten([p IN rolePerms | coalesce(apoc.convert.fromJsonList(p.permissions), [])]) AS rolePermsParsed

WITH auth, auth_user, auth_user_roles, module,
     [defaultCreate] + [r IN rolePermsParsed WHERE r.type="create" | r.value] AS createValues,
     [defaultRead]   + [r IN rolePermsParsed WHERE r.type="read"   | r.value] AS readValues,
     [defaultUpdate] + [r IN rolePermsParsed WHERE r.type="update" | r.value] AS updateValues,
     [defaultDelete] + [r IN rolePermsParsed WHERE r.type="delete" | r.value] AS deleteValues

WITH auth, auth_user, auth_user_roles, module,
     ${effectivePermissionCypher("createValues")} AS effectiveCreate,
     ${effectivePermissionCypher("readValues")} AS effectiveRead,
     ${effectivePermissionCypher("updateValues")} AS effectiveUpdate,
     ${effectivePermissionCypher("deleteValues")} AS effectiveDelete

          CALL apoc.create.vNode(
            labels(module),
            apoc.map.merge(
              properties(module),
              { permissions: apoc.convert.toJson([
                  { type: "create", value: effectiveCreate },
                  { type: "read",   value: effectiveRead },
                  { type: "update", value: effectiveUpdate },
                  { type: "delete", value: effectiveDelete }
                ])
              }
            )
          ) YIELD node AS auth_user_module

      UNWIND CASE WHEN size(auth_user_roles) = 0 THEN [null] ELSE auth_user_roles END AS auth_user_role
      RETURN auth, auth_user, auth_user_role, auth_user_module
      `;

      return this.neo4j.writeOne(query);
    }

    query.query = `
      ${createAuth}
      ${deletionCancelledSet}

      WITH auth, auth_user
      ${membershipRoleMatch({ userAlias: "auth_user", roleAlias: "auth_user_role" })}
      OPTIONAL MATCH (auth_user)-[:BELONGS_TO]->(auth_user_company:Company)

      MATCH (auth_${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}:${featureMeta.labelName})
      WHERE auth_${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}.isCore = true
      OR EXISTS {((auth_${userMeta.nodeName}_${companyMeta.nodeName})-[:HAS_FEATURE]->(auth_${userMeta.nodeName}_${companyMeta.nodeName}_${featureMeta.nodeName}))}

      OPTIONAL MATCH (auth_user_company)-[:HAS_CONFIGURATION]->(auth_user_company_configuration:Configuration)
      RETURN auth, auth_user, auth_user_role, auth_user_company, auth_user_company_feature, auth_user_company_configuration
    `;

    const auth: Auth = await this.neo4j.writeOne(query);

    auth.user.module = await this.findSessionModules(auth.user);

    return auth;
  }

  async findByToken(params: { token: string }): Promise<Auth | null> {
    return this.findSession({ searchField: "token", searchValue: params.token });
  }

  /**
   * The session a token's `sid` names, scoped to its user.
   */
  async findBySessionId(params: { sessionId: string; userId: string }): Promise<Auth | null> {
    return this.findSession({ searchField: "id", searchValue: params.sessionId, userId: params.userId });
  }

  /**
   * The one loader behind `findByToken` and `findBySessionId`: the session with its
   * user, roles, company, features, configuration and modules. Null when no session
   * matches. `userId`, when given, scopes the session to that user.
   *
   * Assigned, not appended to the initQuery() preamble: the preamble requires the
   * caller to belong to the CLS company, and Auth is tenancy "internal", so
   * buildDefaultMatch() adds no company predicate. The session is scoped by its user.
   */
  private async findSession(params: {
    searchField: "id" | "token";
    searchValue: string;
    userId?: string;
  }): Promise<Auth | null> {
    const query = this.neo4j.initQuery({ serialiser: this.getAuthModel() });
    query.queryParams = {
      ...query.queryParams,
      searchValue: params.searchValue,
      userId: params.userId ?? null,
    };

    query.query = `
      ${this.buildDefaultMatch({ searchField: params.searchField })}
      MATCH (auth)<-[:HAS_AUTH]-(auth_user:User)
      WHERE $userId IS NULL OR auth_user.id = $userId
      WITH auth, auth_user
      ${membershipRoleMatch({ userAlias: "auth_user", roleAlias: "auth_user_role" })}
      OPTIONAL MATCH (auth_user)-[:BELONGS_TO]->(auth_user_company:Company)
      OPTIONAL MATCH (auth_user_company)-[:HAS_CONFIGURATION]->(auth_user_company_configuration:Configuration)
      OPTIONAL MATCH (auth_user_company)-[:HAS_FEATURE]->(auth_user_company_feature:Feature)
      RETURN auth, auth_user, auth_user_role, auth_user_company, auth_user_company_feature, auth_user_company_configuration
    `;

    const auth: Auth | null = await this.neo4j.readOne(query);
    if (!auth) return null;

    auth.user.module = await this.findSessionModules(auth.user);

    return auth;
  }

  /**
   * The modules a session's user may use, with their effective permissions: through
   * the company's features when the user has a company; through the platform
   * membership for an administrator without one; none otherwise.
   */
  private async findSessionModules(user: User): Promise<Module[]> {
    const query = this.neo4j.initQuery({ serialiser: ModuleModel });

    if (user.company?.id) {
      query.queryParams = {
        companyId: user.company.id,
        userId: user.id,
      };
      query.query = `
        MATCH (user:User {id: $userId})-[:BELONGS_TO]->(company:Company {id: $companyId})
        ${featureModuleQuery}
      `;
    } else if (user.role?.some((role: Role) => role.id === RoleId.Administrator)) {
      query.queryParams = { searchValue: user.id };
      query.query = adminModuleQuery;
    } else {
      return [];
    }

    return this.neo4j.readMany(query);
  }

  /**
   * The id and start of a live session of the user: found by `sid` when the token
   * carries one, else by the token text. Live means within its expiration and its
   * ceiling. Null when no such session exists (logged out, idle-expired, at ceiling).
   */
  async findLiveSessionStart(params: {
    sessionId?: string;
    token: string;
    userId: string;
  }): Promise<{ id: string; startedAt: string } | null> {
    const query = this.neo4j.initQuery({ serialiser: AuthDescriptor.model });
    query.queryParams = {
      ...query.queryParams,
      searchValue: params.sessionId ?? params.token,
      userId: params.userId,
      maxSeconds: this.securityService.refreshMaxSeconds,
    };

    // Auth is tenancy "internal": buildDefaultMatch emits no company predicate, so the read is scoped by the user.
    query.query = `
      ${this.buildDefaultMatch({ searchField: params.sessionId ? "id" : "token" })}
      MATCH (auth)<-[:HAS_AUTH]-(:User {id: $userId})
      WHERE auth.expiration > datetime() AND coalesce(auth.startedAt, auth.createdAt) + duration({seconds: $maxSeconds}) > datetime()
      RETURN auth.id AS id, coalesce(auth.startedAt, auth.createdAt) AS startedAt
    `;

    const [row] = await this.neo4j.readScalars({
      query: query.query,
      queryParams: query.queryParams,
      map: (row) => ({ id: String(row.id), startedAt: String(row.startedAt) }),
    });

    return row ?? null;
  }

  /**
   * Ends a session a fixed number of seconds from now instead of deleting it, so
   * requests in flight with its token still resolve (company switch source).
   */
  async expireSession(params: { authId: string; userId: string; seconds: number }): Promise<void> {
    const query = this.neo4j.initQuery({ serialiser: AuthDescriptor.model });

    query.queryParams = {
      ...query.queryParams,
      searchValue: params.authId,
      userId: params.userId,
      seconds: params.seconds,
    };

    // Assigned, not appended (see findSession): the session is scoped by its user.
    query.query = `
      ${this.buildDefaultMatch({ searchField: "id", action: "update" })}
      MATCH (:User {id: $userId})-[:HAS_AUTH]->(auth)
      SET auth.expiration = datetime() + duration({seconds: $seconds})
    `;

    await this.neo4j.writeOne(query);
  }

  async deleteById(params: { authId: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      authId: params.authId,
    };

    query.query = `
      MATCH (auth:Auth {id: $authId})
      DELETE auth
    `;

    await this.neo4j.writeOne(query);
  }

  async startResetPassword(params: { userId: string }): Promise<User> {
    const query = this.neo4j.initQuery({ serialiser: this.getUserModel() });

    query.queryParams = {
      userId: params.userId,
      code: randomUUID(),
      codeExpiration: new Date(Date.now() + 3600000).toISOString(),
    };

    query.query = `
      MATCH (user:User {id: $userId})
      SET user.code = $code,
        user.codeExpiration = datetime($codeExpiration)
      RETURN user
    `;
    return this.neo4j.writeOne(query);
  }

  async resetPassword(params: { userId: string; password: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      userId: params.userId,
      password: params.password,
    };

    // A reset password ends every OAuth grant of the user (MCP clients) and every
    // sign-in session, in the same query: both run only when the password write matched.
    query.query = `
      MATCH (user:User {id: $userId})
      SET user.password = $password,
        user.code = null,
        user.codeExpiration = null
      WITH user
      ${revokeUserOAuthTokensClause("user")}
      CALL { WITH user OPTIONAL MATCH (user)-[:HAS_AUTH]->(reset_auth:Auth) DETACH DELETE reset_auth }
      RETURN user
    `;

    await this.neo4j.writeOne(query);
  }

  async acceptInvitation(params: { userId: string; password: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      userId: params.userId,
      password: params.password,
    };

    query.query = `
      MATCH (user:User {id: $userId})
      SET user.password = $password,
        user.isActive = true,
        user.isDeleted = false,
        user.code = null,
        user.codeExpiration = null
    `;

    await this.neo4j.writeOne(query);
  }

  async activateAccount(params: { userId: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      userId: params.userId,
    };

    query.query = `
      MATCH (user:User {id: $userId})
      SET user.isActive = true,
        user.code = null,
        user.codeExpiration = null
    `;

    await this.neo4j.writeOne(query);
  }

  async deleteExpiredAuths(params: { userId: string }): Promise<void> {
    const query = this.neo4j.initQuery();

    query.queryParams = {
      userId: params.userId,
      maxSeconds: this.securityService.refreshMaxSeconds,
    };

    query.query = `
      MATCH (user:User {id: $userId})
      MATCH (user)-[:HAS_AUTH]->(auth:Auth)
      WHERE auth.expiration < datetime() OR coalesce(auth.startedAt, auth.createdAt) + duration({seconds: $maxSeconds}) < datetime()
      DETACH DELETE auth
    `;

    await this.neo4j.writeOne(query);
  }
}

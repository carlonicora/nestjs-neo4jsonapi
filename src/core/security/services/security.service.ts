import { ForbiddenException, Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import * as bcrypt from "bcryptjs";
import { ClsService } from "nestjs-cls";
import { SystemRoles } from "../../../common/constants/system.roles";
import {
  RBAC_ROLES_CLS_KEY,
  RBAC_SYSTEM_CLS_KEY,
  RbacRecordAction,
  rbacMarker,
} from "../../../foundations/rbac/access/rbac-access.constants";
import { RbacAccessRegistry } from "../../../foundations/rbac/access/rbac-access.registry";
import { RbacRoleLoader } from "../../../foundations/rbac/access/rbac-role.loader";

type CompanyConfigurationsLike = { hasRole(role: string): boolean };

export const hashPassword = async (password: string): Promise<string> => {
  const salt = await bcrypt.genSalt(10);
  const hash = await bcrypt.hash(password, salt);
  return hash;
};

export const checkPassword = async (password: string, hash: string): Promise<boolean> => {
  return bcrypt.compare(password, hash);
};

@Injectable()
export class SecurityService {
  private readonly logger = new Logger(SecurityService.name);

  /**
   * Property injection, so app subclasses of `SecurityService` keep their constructors.
   * Provided by the global `RbacPermissionModule`.
   */
  @Optional()
  @Inject(RbacRoleLoader)
  protected readonly rbacRoleLoader?: RbacRoleLoader;

  constructor(
    protected readonly jwtService: JwtService,
    protected readonly clsService: ClsService,
  ) {}

  get refreshTokenExpiration(): Date {
    return new Date(new Date().getTime() + 7 * 24 * 60 * 60 * 1000);
  }

  get tokenExpiration(): Date {
    return new Date(new Date().getTime() + 24 * 60 * 60 * 1000);
  }

  signJwt(params: {
    userId: string;
    roles: string[];
    companyId: string;
    features: string[];
    userName?: string;
  }): string {
    return this.jwtService.sign({
      userId: params.userId,
      roles: params.roles.map((role) => role),
      companyId: params.companyId,
      features: params.features,
      userName: params.userName,
      expiration: this.tokenExpiration,
    });
  }

  get invitationSelectionTokenExpiration(): Date {
    return new Date(new Date().getTime() + 10 * 60 * 1000);
  }

  signInvitationSelectionJwt(params: { userId: string }): string {
    return this.jwtService.sign({
      userId: params.userId,
      scope: "invitation-selection",
      expiration: this.invitationSelectionTokenExpiration,
    });
  }

  get companySelectionTokenExpiration(): Date {
    return new Date(new Date().getTime() + 10 * 60 * 1000);
  }

  signCompanySelectionJwt(params: { userId: string }): string {
    return this.jwtService.sign({
      userId: params.userId,
      scope: "company-selection",
      expiration: this.companySelectionTokenExpiration,
    });
  }

  decodeJwt(token: string): any {
    return this.jwtService.decode(token);
  }

  isCurrentUserCompanyAdmin(): boolean {
    const configurations = this.clsService.get<CompanyConfigurationsLike>("companyConfigurations");
    return configurations?.hasRole(SystemRoles.CompanyAdministrator) ?? false;
  }

  /**
   * Throws 403 unless the user holds Administrator or CompanyAdministrator.
   * A plain Error here used to surface as a 500.
   */
  validateAdmin(params: { user: any }): void {
    if (
      !this.isUserInRoles({
        user: params.user,
        roles: [SystemRoles.Administrator, SystemRoles.CompanyAdministrator],
      })
    )
      throw new ForbiddenException("User is not an admin");
  }

  isUserInRoles(params: { user: any; roles: string[] }): boolean {
    if (!params.user || !params.user.roles) return false;
    return params.roles.some((role: string) => params.user.roles.includes(role));
  }

  userHasAccess(params: { validator: (params?: any) => string }): string {
    const isAutomatedJob = this.clsService.get("isAutomatedJob");
    if (isAutomatedJob) return "";
    return params.validator();
  }

  /**
   * The record-access expression for `alias` (a node of `label`) and `action`: a boolean Cypher
   * expression that always starts with an `rbacMarker` comment and binds only `$currentUserId`.
   *
   * 1. system work (`isAutomatedJob` or `rbacSystem`) → `true`;
   * 2. no user → `true`;
   * 3. the label has no path for the action → `true`;
   * 4. roles not loaded → 403 (fail closed);
   * 5. rule `true` or `false` → `true` (`false` is the request gate's job);
   * 6. paths → the compiled alternatives joined with `OR`; one that does not compile is `false`.
   *
   * With `related: true` the label is not the route's own (the record a list is filtered by), so the
   * request gate never looked at it: a rule `false` becomes `false` instead of step 5, and step 3 is
   * skipped when the roles are loaded so a module with no path can still answer `false`.
   */
  recordAccess(params: { label: string; alias: string; action: RbacRecordAction; related?: boolean }): string {
    const decision = this.recordAccessDecision({ label: params.label, action: params.action, related: params.related });
    if (decision.kind === "system") return `${rbacMarker(params.label, "system")} true`;
    if (decision.kind === "anonymous") return `${rbacMarker(params.label, "anonymous")} true`;
    if (decision.kind === "deny") return `${rbacMarker(params.label)} false`;
    if (decision.kind !== "paths") return `${rbacMarker(params.label)} true`;

    const alternatives = decision.paths.map(
      (path) => RbacAccessRegistry.compiledAlternatives({ label: params.label, path, alias: params.alias }) ?? "false",
    );
    return `${rbacMarker(params.label)} (${alternatives.join(" OR ")})`;
  }

  /**
   * True only when `recordAccess` would emit paths for this user (step 6), or, with `related: true`,
   * paths or the related refusal (`false`): a check must then read the records. Throws like step 4
   * when the label has a path for the action and the roles were not loaded.
   */
  recordAccessApplies(params: { label: string; action: RbacRecordAction; related?: boolean }): boolean {
    const kind = this.recordAccessDecision(params).kind;
    return kind === "paths" || kind === "deny";
  }

  /** Loads the role ids for the CLS user into CLS `rbacRoles`, for code that sets a user outside a guard. */
  async loadRoles(): Promise<void> {
    if (!this.rbacRoleLoader) throw new Error("rbac: RbacRoleLoader is not available");
    await this.rbacRoleLoader.load();
  }

  /**
   * Runs `fn` in a nested CLS context that copies the current one and sets `rbacSystem`.
   * Skips only the record path rule; `userHasAccess` and everything else are unchanged.
   */
  async runAsSystem<T>(fn: () => Promise<T>): Promise<T> {
    return this.clsService.run({ ifNested: "inherit" }, async () => {
      this.clsService.set(RBAC_SYSTEM_CLS_KEY, true);
      return fn();
    });
  }

  /** True for system work: an automated job, or inside `runAsSystem`. */
  isRbacSystem(): boolean {
    return !!this.clsService.get("isAutomatedJob") || !!this.clsService.get(RBAC_SYSTEM_CLS_KEY);
  }

  private recordAccessDecision(params: {
    label: string;
    action: RbacRecordAction;
    related?: boolean;
  }): { kind: "system" | "anonymous" | "open" | "deny" } | { kind: "paths"; paths: string[] } {
    if (this.isRbacSystem()) return { kind: "system" };
    if (!this.clsService.get("userId")) return { kind: "anonymous" };
    const hasPath = RbacAccessRegistry.pathActions(params.label).has(params.action);
    if (!hasPath && !params.related) return { kind: "open" };

    const roleIds = this.clsService.get<string[] | undefined>(RBAC_ROLES_CLS_KEY);
    if (!roleIds) {
      // A related label with no path for the action: without roles its rule is unknown, as before.
      if (!hasPath) return { kind: "open" };
      this.logger.error(`rbac: roles not loaded for ${params.label} ${params.action}`);
      throw new ForbiddenException();
    }

    const rule = RbacAccessRegistry.rule({ label: params.label, action: params.action, roleIds });
    if (rule === false) return { kind: params.related ? "deny" : "open" };
    if (rule === true) return { kind: "open" };
    return { kind: "paths", paths: rule };
  }

  /**
   * Generate a pending JWT for 2FA flows.
   * This token has limited access and a short TTL (5 minutes).
   * It includes the userId and indicates that 2FA verification is required.
   *
   * @param params - The parameters for the pending JWT
   * @param params.userId - The user's ID
   * @param params.pendingId - The pending 2FA session ID
   * @returns The signed pending JWT
   */
  signPendingJwt(params: { userId: string; pendingId: string }): string {
    const expiration = new Date(new Date().getTime() + 5 * 60 * 1000); // 5 minutes

    return this.jwtService.sign({
      userId: params.userId,
      pendingId: params.pendingId,
      pending: true,
      type: "pending_2fa",
      expiration: expiration,
    });
  }

  /**
   * Check if a JWT payload is a pending 2FA token.
   * Pending tokens have limited access and require 2FA verification
   * before being exchanged for a full access token.
   *
   * @param payload - The decoded JWT payload
   * @returns true if this is a pending 2FA token
   */
  isPendingToken(payload: any): boolean {
    return payload?.pending === true && payload?.type === "pending_2fa";
  }

  /**
   * Get the expiration time for pending 2FA tokens (5 minutes).
   */
  get pendingTokenExpiration(): Date {
    return new Date(new Date().getTime() + 5 * 60 * 1000);
  }
}

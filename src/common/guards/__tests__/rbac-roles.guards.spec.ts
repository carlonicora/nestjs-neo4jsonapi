import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock, Mocked } from "vitest";
import { ExecutionContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Reflector } from "@nestjs/core";
import { ClsService } from "nestjs-cls";
import { Neo4jService } from "../../../core/neo4j/services/neo4j.service";
import { OAuthTokenGuard } from "../../../foundations/oauth/guards/oauth.token.guard";
import { OAuthTokenService } from "../../../foundations/oauth/services/oauth.token.service";
import { RbacRoleLoader } from "../../../foundations/rbac/access/rbac-role.loader";
import { ModulePermissionGate } from "../../../foundations/rbac/services/module-permission.gate";
import { AUTH_CONTEXT_HOOK, SYSTEM_ROLES } from "../../tokens";
import { AdminJwtAuthGuard } from "../jwt.auth.admin.guard";
import { AnyScopeAuthGuard } from "../jwt.auth.any-scope.guard";
import { JwtAuthGuard } from "../jwt.auth.guard";
import { OptionalJwtAuthGuard } from "../jwt.auth.optional.guard";
import { JwtOrOAuthGuard } from "../jwt.or.oauth.guard";

const MOCK_USER = { userId: "user-1", companyId: "company-1", roles: ["editor"] };

const createContext = (options: { authorization?: string; user?: any }): Mocked<ExecutionContext> => {
  const request = { method: "GET", headers: { authorization: options.authorization }, user: options.user };
  return {
    switchToHttp: vi
      .fn()
      .mockReturnValue({ getRequest: () => request, getResponse: () => ({}), getNext: () => vi.fn() }),
    getHandler: vi.fn().mockReturnValue(vi.fn()),
    getClass: vi.fn().mockReturnValue(vi.fn()),
    getArgs: vi.fn().mockReturnValue([]),
    getArgByIndex: vi.fn().mockReturnValue(null),
    switchToRpc: vi.fn().mockReturnValue({ getData: vi.fn(), getContext: vi.fn() }),
    switchToWs: vi.fn().mockReturnValue({ getData: vi.fn(), getClient: vi.fn(), getPattern: vi.fn() }),
    getType: vi.fn().mockReturnValue("http"),
  };
};

let order: string[];
let store: Record<string, unknown>;
let cls: {
  set: Mock<(key: string, value: unknown) => void>;
  get: Mock<(key: string) => unknown>;
  isActive: Mock<() => boolean>;
};
let loader: { load: ReturnType<typeof vi.fn> };
let userIdWhenLoaded: unknown;

beforeEach(() => {
  order = [];
  store = {};
  userIdWhenLoaded = undefined;
  cls = {
    set: vi.fn((key: string, value: unknown) => {
      store[key] = value;
    }),
    get: vi.fn((key: string) => store[key]),
    isActive: vi.fn(() => true),
  };
  loader = {
    load: vi.fn(async () => {
      userIdWhenLoaded = store.userId;
      order.push("load");
    }),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const baseProviders = (): any[] => [
  { provide: ClsService, useValue: cls },
  { provide: Reflector, useValue: { get: vi.fn(), getAllAndOverride: vi.fn() } },
  { provide: Neo4jService, useValue: {} },
  { provide: SYSTEM_ROLES, useValue: { Administrator: "admin-role" } },
];

const SESSION_GUARDS = [
  { name: "JwtAuthGuard", type: JwtAuthGuard, hook: true },
  { name: "AdminJwtAuthGuard", type: AdminJwtAuthGuard, hook: true },
  { name: "OptionalJwtAuthGuard", type: OptionalJwtAuthGuard, hook: false },
] as const;

describe.each(SESSION_GUARDS)("$name → RbacRoleLoader", ({ type, hook }) => {
  const passportPrototype: { canActivate: (context: unknown) => Promise<boolean> } = Object.getPrototypeOf(
    type.prototype,
  );

  const buildGuard = async (withLoader = true): Promise<any> => {
    const providers = baseProviders();
    providers.push(type);
    providers.push({
      provide: ModulePermissionGate,
      useValue: { assert: vi.fn(async () => order.push("gate")) },
    });
    providers.push({
      provide: AUTH_CONTEXT_HOOK,
      useValue: { onAuthenticated: vi.fn(async () => order.push("hook")) },
    });
    if (withLoader) providers.push({ provide: RbacRoleLoader, useValue: loader });
    const module = await Test.createTestingModule({ providers }).compile();
    return module.get(type);
  };

  beforeEach(() => {
    // Stands in for passport: handleRequest sets the CLS user before canActivate resolves.
    vi.spyOn(passportPrototype, "canActivate").mockImplementation(async () => {
      cls.set("userId", MOCK_USER.userId);
      return true;
    });
  });

  it("loads the roles once after CLS userId is set, before the permission gate", async () => {
    const guard = await buildGuard();
    const context = createContext({ authorization: "Bearer token", user: MOCK_USER });

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(userIdWhenLoaded).toBe(MOCK_USER.userId);
    expect(order).toEqual(hook ? ["hook", "load", "gate"] : ["load", "gate"]);
  });

  it("authenticates with no loader registered", async () => {
    const guard = await buildGuard(false);
    const context = createContext({ authorization: "Bearer token", user: MOCK_USER });

    await expect(guard.canActivate(context)).resolves.toBe(true);
  });

  if (type === OptionalJwtAuthGuard) {
    it("does not load roles when no user authenticated", async () => {
      vi.spyOn(passportPrototype, "canActivate").mockResolvedValue(true);
      const guard = await buildGuard();
      const context = createContext({ authorization: "Bearer bad", user: undefined });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(loader.load).not.toHaveBeenCalled();
    });
  }
});

describe("AnyScopeAuthGuard → RbacRoleLoader", () => {
  const passportPrototype: { canActivate: (context: unknown) => Promise<boolean> } = Object.getPrototypeOf(
    AnyScopeAuthGuard.prototype,
  );

  const buildGuard = async (withLoader = true): Promise<AnyScopeAuthGuard> => {
    const providers = baseProviders();
    providers.push(AnyScopeAuthGuard);
    if (withLoader) providers.push({ provide: RbacRoleLoader, useValue: loader });
    const module = await Test.createTestingModule({ providers }).compile();
    return module.get(AnyScopeAuthGuard);
  };

  it("loads the roles once after CLS userId is set", async () => {
    vi.spyOn(passportPrototype, "canActivate").mockImplementation(async () => {
      cls.set("userId", MOCK_USER.userId);
      return true;
    });
    const guard = await buildGuard();

    await expect(guard.canActivate(createContext({ authorization: "Bearer token", user: MOCK_USER }))).resolves.toBe(
      true,
    );

    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(userIdWhenLoaded).toBe(MOCK_USER.userId);
  });

  it("does not load roles when authentication fails, and authenticates with no loader", async () => {
    const spy = vi.spyOn(passportPrototype, "canActivate").mockResolvedValue(false);
    const guard = await buildGuard();
    await expect(guard.canActivate(createContext({ authorization: "Bearer token" }))).resolves.toBe(false);
    expect(loader.load).not.toHaveBeenCalled();

    spy.mockResolvedValue(true);
    const bare = await buildGuard(false);
    await expect(bare.canActivate(createContext({ authorization: "Bearer token" }))).resolves.toBe(true);
  });
});

const TOKEN_DATA = { userId: "user-1", companyId: "company-1", clientId: "client-1", scope: "read" };

describe("OAuthTokenGuard → RbacRoleLoader", () => {
  const buildGuard = async (withLoader = true): Promise<OAuthTokenGuard> => {
    const providers = baseProviders();
    providers.push(OAuthTokenGuard);
    providers.push({
      provide: OAuthTokenService,
      useValue: { validateAccessToken: vi.fn().mockResolvedValue(TOKEN_DATA) },
    });
    if (withLoader) providers.push({ provide: RbacRoleLoader, useValue: loader });
    const module = await Test.createTestingModule({ providers }).compile();
    return module.get(OAuthTokenGuard);
  };

  it("loads the roles once after CLS userId and companyId are set", async () => {
    const guard = await buildGuard();

    await expect(guard.canActivate(createContext({ authorization: "Bearer token" }))).resolves.toBe(true);

    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(userIdWhenLoaded).toBe("user-1");
    expect(store.companyId).toBe("company-1");
  });

  it("authenticates with no loader registered", async () => {
    const guard = await buildGuard(false);
    await expect(guard.canActivate(createContext({ authorization: "Bearer token" }))).resolves.toBe(true);
  });
});

describe("JwtOrOAuthGuard → RbacRoleLoader (OAuth branch)", () => {
  const buildGuard = async (withLoader = true): Promise<JwtOrOAuthGuard> => {
    const providers = baseProviders();
    providers.push(JwtOrOAuthGuard);
    providers.push({
      provide: OAuthTokenService,
      useValue: { validateAccessToken: vi.fn().mockResolvedValue(TOKEN_DATA) },
    });
    if (withLoader) providers.push({ provide: RbacRoleLoader, useValue: loader });
    const module = await Test.createTestingModule({ providers }).compile();
    return module.get(JwtOrOAuthGuard);
  };

  it("loads the roles once after CLS userId and companyId are set", async () => {
    const guard = await buildGuard();

    await expect(guard.canActivate(createContext({ authorization: "Bearer token" }))).resolves.toBe(true);

    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(userIdWhenLoaded).toBe("user-1");
  });

  it("authenticates with no loader registered", async () => {
    const guard = await buildGuard(false);
    await expect(guard.canActivate(createContext({ authorization: "Bearer token" }))).resolves.toBe(true);
  });
});

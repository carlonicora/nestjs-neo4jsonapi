import { vi, describe, it, expect, beforeEach } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { ClsService } from "nestjs-cls";
import { UserService } from "../user.service";
import { UserRepository } from "../../repositories/user.repository";
import { JsonApiService } from "../../../../core/jsonapi/services/jsonapi.service";
import { EmailService } from "../../../../core/email/services/email.service";
import { CacheService } from "../../../../core/cache/services/cache.service";
import { ResponseLanguageService } from "../response-language.service";

describe("UserService — role changes and the response cache", () => {
  const USER_ID = "550e8400-e29b-41d4-a716-446655440000";
  const ROLE_ID = "660e8400-e29b-41d4-a716-446655440001";

  let service: UserService;
  let userRepository: { addUserToRole: ReturnType<typeof vi.fn>; removeUserFromRole: ReturnType<typeof vi.fn> };
  let cacheService: { deleteUserCache: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    userRepository = {
      addUserToRole: vi.fn().mockResolvedValue(undefined),
      removeUserFromRole: vi.fn().mockResolvedValue(undefined),
    };
    cacheService = { deleteUserCache: vi.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: UserRepository, useValue: userRepository },
        { provide: JsonApiService, useValue: { buildSingle: vi.fn() } },
        { provide: EmailService, useValue: {} },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        { provide: ClsService, useValue: { get: vi.fn(), set: vi.fn(), has: vi.fn().mockReturnValue(false) } },
        { provide: ResponseLanguageService, useValue: {} },
        { provide: CacheService, useValue: cacheService },
      ],
    }).compile();

    service = module.get(UserService);
    vi.spyOn(service, "findByUserId").mockResolvedValue({ data: { type: "users", id: USER_ID } } as any);
  });

  it("addUserToRole and removeUserFromRole clear that user's response cache", async () => {
    await service.addUserToRole({ userId: USER_ID, roleId: ROLE_ID, returnsFull: false });

    expect(userRepository.addUserToRole).toHaveBeenCalledWith({ userId: USER_ID, roleId: ROLE_ID });
    expect(cacheService.deleteUserCache).toHaveBeenCalledTimes(1);
    expect(cacheService.deleteUserCache).toHaveBeenCalledWith(USER_ID);
    expect(userRepository.addUserToRole.mock.invocationCallOrder[0]).toBeLessThan(
      cacheService.deleteUserCache.mock.invocationCallOrder[0],
    );

    await service.removeUserFromRole({ userId: USER_ID, roleId: ROLE_ID, returnsFull: false });

    expect(userRepository.removeUserFromRole).toHaveBeenCalledWith({ userId: USER_ID, roleId: ROLE_ID });
    expect(cacheService.deleteUserCache).toHaveBeenCalledTimes(2);
    expect(cacheService.deleteUserCache).toHaveBeenLastCalledWith(USER_ID);
    expect(userRepository.removeUserFromRole.mock.invocationCallOrder[0]).toBeLessThan(
      cacheService.deleteUserCache.mock.invocationCallOrder[1],
    );
  });
});

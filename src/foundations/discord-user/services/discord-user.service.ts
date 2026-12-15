import { Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ClsService } from "nestjs-cls";
import { SecurityService } from "../../../core/security/services/security.service";
import { RoleId } from "../../../common";
import { CompanyRepository } from "../../company";
import { UserRepository } from "../../user";
import { DiscordUser } from "../entities/discord-user";
import { DiscordUserRepository } from "../repositories/discord-user.repository";
import { discordUser } from "../types/discord.user.type";
import { shouldUseDiscordAvatar } from "../utils/discord-avatar";

@Injectable()
export class DiscordUserService {
  constructor(
    private readonly discordUserRepository: DiscordUserRepository,
    private readonly userRepository: UserRepository,
    private readonly companyRepository: CompanyRepository,
    private readonly clsService: ClsService,
    private readonly securityService: SecurityService,
  ) {}

  async create(params: {
    userId: string;
    companyId: string;
    userDetails: discordUser;
    termsAcceptedAt?: string;
    marketingConsent?: boolean;
    marketingConsentAt?: string | null;
  }): Promise<void> {
    // Sign-up acts for the system on the new account, not as the user editing a record (spec §5.7).
    await this.securityService.runAsSystem(async () => {
      this.clsService.set("companyId", params.companyId);
      this.clsService.set("userId", params.userId);

      await this.companyRepository.createCompanyNode({
        companyId: params.companyId,
        name: `${params.userDetails.username}`,
      });

      await this.userRepository.createUser({
        userId: params.userId,
        email: params.userDetails.email ?? params.userDetails.id,
        name: params.userDetails.username,
        password: randomUUID(),
        companyId: params.companyId,
        avatar: params.userDetails.avatar,
        roleIds: [RoleId.CompanyAdministrator],
        isActive: true,
        termsAcceptedAt: params.termsAcceptedAt,
        marketingConsent: params.marketingConsent,
        marketingConsentAt: params.marketingConsentAt ?? undefined,
      });

      await this.discordUserRepository.create({
        id: params.userId,
        discordId: params.userDetails.id,
        name: params.userDetails.username,
        user: params.userId,
      });
    });
  }

  /**
   * Returns the Discord account entity with this Discord id (with its user hydrated), or a falsy value
   * when none is linked, for Discord interaction entry points.
   */
  async findByDiscordId(params: { discordId: string }): Promise<DiscordUser | null> {
    return this.discordUserRepository.findByDiscordId(params);
  }

  /**
   * Returns the user's Discord account entity, or undefined when the user never linked Discord, for
   * worker code. Scoped to the company the worker put in CLS: DiscordUser is company-scoped.
   */
  async findByUserIdForWorker(params: { userId: string }): Promise<DiscordUser | undefined> {
    return this.discordUserRepository.findByUserIdInCompany(params);
  }

  /**
   * Links a Discord account to an existing user (Discord connect). Creates no User and no Company:
   * the DiscordUser goes in the user's own company. The user's name is never changed; the Discord
   * picture is written only when {@link shouldUseDiscordAvatar} allows it.
   *
   * @returns "blocked" when the Discord id is already linked or the user already has Discord.
   */
  async link(params: { userId: string; userDetails: discordUser }): Promise<"linked" | "blocked"> {
    const user = await this.userRepository.findByUserId({ userId: params.userId });

    const linked = await this.discordUserRepository.linkToUser({
      userId: params.userId,
      discordId: params.userDetails.id,
      name: params.userDetails.username,
    });
    if (!linked) return "blocked";

    if (shouldUseDiscordAvatar(user?.avatar)) {
      await this.userRepository.updateAvatar({ userId: params.userId, avatar: params.userDetails.avatar });
    }

    return "linked";
  }
}

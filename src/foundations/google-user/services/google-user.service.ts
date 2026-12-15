import { Injectable } from "@nestjs/common";
import { randomUUID } from "crypto";
import { ClsService } from "nestjs-cls";
import { SecurityService } from "../../../core/security/services/security.service";
import { RoleId } from "../../../common";
import { CompanyRepository } from "../../company";
import { UserRepository } from "../../user";
import { GoogleUserRepository } from "../repositories/google-user.repository";
import { googleUser } from "../types/google.user.type";

@Injectable()
export class GoogleUserService {
  constructor(
    private readonly googleUserRepository: GoogleUserRepository,
    private readonly userRepository: UserRepository,
    private readonly companyRepository: CompanyRepository,
    private readonly clsService: ClsService,
    private readonly securityService: SecurityService,
  ) {}

  async create(params: {
    userId: string;
    companyId: string;
    userDetails: googleUser;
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
        name: `${params.userDetails.name}`,
      });

      await this.userRepository.createUser({
        userId: params.userId,
        email: params.userDetails.email ?? params.userDetails.id,
        name: params.userDetails.name,
        password: randomUUID(),
        companyId: params.companyId,
        avatar: params.userDetails.picture,
        roleIds: [RoleId.CompanyAdministrator],
        isActive: true,
        termsAcceptedAt: params.termsAcceptedAt,
        marketingConsent: params.marketingConsent,
        marketingConsentAt: params.marketingConsentAt ?? undefined,
      });

      await this.googleUserRepository.create({
        id: params.userId,
        googleId: params.userDetails.id,
        name: params.userDetails.name,
        user: params.userId,
      });
    });
  }
}

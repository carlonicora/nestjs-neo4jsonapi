import { Injectable } from "@nestjs/common";
import { EncryptionService } from "../../../core/encryption/services/encryption.service";

/**
 * The library's {@link EncryptionService} under the name the AI connections use: same key
 * (ENCRYPTION_KEY), same stored format. Kept so existing imports and stored secrets keep working.
 * New code injects `EncryptionService`.
 */
@Injectable()
export class AiConnectionEncryptionService extends EncryptionService {
  protected override readonly missingKeyMessage =
    "ENCRYPTION_KEY is not configured — cannot store AI connection secrets";
}

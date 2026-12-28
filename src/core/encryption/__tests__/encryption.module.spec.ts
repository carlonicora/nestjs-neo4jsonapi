import { Test } from "@nestjs/testing";
import { describe, expect, it } from "vitest";
import { CoreModule } from "../../core.module";
import { EncryptionModule } from "../encryption.module";
import { EncryptionService } from "../services/encryption.service";

describe("EncryptionModule", () => {
  it("provides EncryptionService", async () => {
    const module = await Test.createTestingModule({ imports: [EncryptionModule] }).compile();
    expect(module.get(EncryptionService)).toBeInstanceOf(EncryptionService);
  });

  it("is imported and exported by CoreModule, so every module can inject the service", () => {
    const core = CoreModule.forRoot();
    expect(core.global).toBe(true);
    expect(core.imports).toContain(EncryptionModule);
    expect(core.exports).toContain(EncryptionModule);
  });
});

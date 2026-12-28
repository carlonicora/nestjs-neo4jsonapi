import { beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ encryption: { key: "" } }));
vi.mock("../../../../config/base.config", () => ({ baseConfig: config }));

import { EncryptionService } from "../../../../core/encryption/services/encryption.service";
import { AiConnectionEncryptionService } from "../ai-connection-encryption.service";

describe("AiConnectionEncryptionService", () => {
  let service: AiConnectionEncryptionService;
  beforeEach(() => {
    config.encryption.key = "a".repeat(64);
    service = new AiConnectionEncryptionService();
  });

  it("round-trips a secret", () => {
    const encrypted = service.encrypt("sk-super-secret");
    expect(encrypted).not.toContain("sk-super-secret");
    expect(service.decrypt(encrypted)).toBe("sk-super-secret");
  });

  it("produces a different ciphertext per call (random IV)", () => {
    expect(service.encrypt("x")).not.toBe(service.encrypt("x"));
  });

  it("reports configured", () => {
    expect(service.isConfigured()).toBe(true);
  });

  it("is an EncryptionService: each reads what the other wrote", () => {
    const neutral = new EncryptionService();
    expect(service).toBeInstanceOf(EncryptionService);
    expect(neutral.decrypt(service.encrypt("one"))).toBe("one");
    expect(service.decrypt(neutral.encrypt("two"))).toBe("two");
  });

  it("keeps its own message when no key is configured", () => {
    config.encryption.key = "";
    expect(() => service.encrypt("x")).toThrow("ENCRYPTION_KEY is not configured — cannot store AI connection secrets");
  });
});

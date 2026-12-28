import { beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ encryption: { key: "" } }));
vi.mock("../../../../config/base.config", () => ({ baseConfig: config }));

import { EncryptionService } from "../encryption.service";

describe("EncryptionService", () => {
  let service: EncryptionService;
  beforeEach(() => {
    config.encryption.key = "a".repeat(64);
    service = new EncryptionService();
  });

  it("round-trips a secret, UTF-8 included", () => {
    const encrypted = service.encrypt("pässword €");
    expect(encrypted).not.toContain("pässword");
    expect(service.decrypt(encrypted)).toBe("pässword €");
  });

  it("produces a different ciphertext per call (random IV)", () => {
    expect(service.encrypt("x")).not.toBe(service.encrypt("x"));
  });

  it("reads a value stored in today's format with a hex key", () => {
    expect(service.decrypt("AAECAwQFBgcICQoLjLo7kgLHfIegvn+eOLim5emz/YeB/JSUmjVjBYxZjg==")).toBe("sk-super-secret");
  });

  it("reads a value stored in today's format with a passphrase key (SHA-256)", () => {
    config.encryption.key = "a short passphrase";
    expect(service.decrypt("AAECAwQFBgcICQoLk4Z0eJk0voxeNdBIdf3BBoIRYWNvMlgNjXr9VmRiwQ==")).toBe("sk-super-secret");
  });

  it("accepts a base64 key of 32 bytes as the same key as its hex form", () => {
    const encrypted = service.encrypt("same key");
    config.encryption.key = Buffer.from("a".repeat(64), "hex").toString("base64");
    expect(service.decrypt(encrypted)).toBe("same key");
  });

  it("refuses a tampered value", () => {
    const bytes = Buffer.from(service.encrypt("secret"), "base64");
    bytes[bytes.length - 1] ^= 1;
    expect(() => service.decrypt(bytes.toString("base64"))).toThrow();
  });

  it("verify() is true with a key", () => {
    expect(service.isConfigured()).toBe(true);
    expect(service.verify()).toBe(true);
  });

  it("without a key: isConfigured() is false; encrypt, decrypt and verify throw a neutral message", () => {
    config.encryption.key = "";
    const message = "ENCRYPTION_KEY is not configured: secrets cannot be encrypted or decrypted";
    expect(service.isConfigured()).toBe(false);
    expect(() => service.encrypt("x")).toThrow(message);
    expect(() => service.decrypt("x")).toThrow(message);
    expect(() => service.verify()).toThrow(message);
  });
});

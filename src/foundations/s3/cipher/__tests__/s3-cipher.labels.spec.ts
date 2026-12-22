import { describe, expect, it } from "vitest";
import { Readable, Writable } from "stream";
import { pipeline } from "stream/promises";
import {
  DEFAULT_S3_ENCRYPTION_LABELS,
  encryptedObjectMetadata,
  isEncryptedObjectMetadata,
  parseS3CipherOptions,
  resolveS3EncryptionLabels,
  S3_ENCRYPTION_CONTEXT,
  S3_ENCRYPTION_METADATA_KEY,
  S3_ENCRYPTION_METADATA_VALUE,
  S3Cipher,
  S3EncryptionLabels,
  S3ObjectTokenError,
} from "../s3-cipher.core";

const KEY_A = "a:" + Buffer.alloc(32, 1).toString("base64");
const FALLBACK = "jwt-secret-for-tests";

const CUSTOM: S3EncryptionLabels = {
  metadataKey: "appenc",
  metadataValue: "esdk-1",
  context: { app: "s3", v: "1" },
  keyNamespace: "my-app",
  signingKeyInfo: "my-app/s3-url-signing",
  fallbackSigningKeyInfo: "my-app/s3-url-signing/jwt",
};

function cipher(labels?: Partial<S3EncryptionLabels>, fallbackSigningSecret?: string): S3Cipher {
  return new S3Cipher({
    ...parseS3CipherOptions({ enabled: true, key: KEY_A, retiredKeys: "", plaintextPrefixes: "", labels }),
    fallbackSigningSecret,
  });
}

function fallbackOnly(labels?: Partial<S3EncryptionLabels>): S3Cipher {
  return new S3Cipher({
    enabled: false,
    retiredKeys: [],
    plaintextPrefixes: [],
    fallbackSigningSecret: FALLBACK,
    labels,
  });
}

async function streamRoundTrip(writer: S3Cipher, reader: S3Cipher, plaintext: Buffer): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  await pipeline(Readable.from([plaintext]), writer.encryptStream(), reader.decryptStream(), sink);
  return Buffer.concat(chunks);
}

function signatureReason(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(S3ObjectTokenError);
    return (error as S3ObjectTokenError).reason;
  }
  return undefined;
}

describe("S3 encryption labels", () => {
  describe("defaults (an app that sets no labels behaves as 8.61.0)", () => {
    it("are the library labels", () => {
      expect(DEFAULT_S3_ENCRYPTION_LABELS).toEqual({
        metadataKey: "njaenc",
        metadataValue: "esdk-1",
        context: { nja: "s3", v: "1" },
        keyNamespace: "nestjs-neo4jsonapi",
        signingKeyInfo: "nestjs-neo4jsonapi/s3-url-signing",
        fallbackSigningKeyInfo: "nestjs-neo4jsonapi/s3-url-signing/jwt",
      });
      expect(S3_ENCRYPTION_METADATA_KEY).toBe("njaenc");
      expect(S3_ENCRYPTION_METADATA_VALUE).toBe("esdk-1");
      expect(S3_ENCRYPTION_CONTEXT).toEqual({ nja: "s3", v: "1" });
    });

    it("parseS3CipherOptions resolves them when the config sets none", () => {
      expect(parseS3CipherOptions({ enabled: false, key: "", retiredKeys: "", plaintextPrefixes: "" }).labels).toEqual(
        DEFAULT_S3_ENCRYPTION_LABELS,
      );
      expect(cipher().labels).toEqual(DEFAULT_S3_ENCRYPTION_LABELS);
      expect(new S3Cipher({ enabled: false, retiredKeys: [], plaintextPrefixes: [] }).labels).toEqual(
        DEFAULT_S3_ENCRYPTION_LABELS,
      );
    });

    it("flag and check use njaenc=esdk-1", () => {
      expect(cipher().encryptedMetadata()).toEqual({ njaenc: "esdk-1" });
      expect(encryptedObjectMetadata()).toEqual({ njaenc: "esdk-1" });
      expect(cipher().isEncryptedMetadata({ njaenc: "esdk-1" })).toBe(true);
      expect(isEncryptedObjectMetadata({ njaenc: "esdk-1" })).toBe(true);
      expect(isEncryptedObjectMetadata({ appenc: "esdk-1" })).toBe(false);
      expect(isEncryptedObjectMetadata(undefined)).toBe(false);
    });

    it("writes the default context and namespace into the message", async () => {
      const c = cipher();
      const ciphertext = await c.encrypt(Buffer.from("x"));
      expect(ciphertext.includes(Buffer.from("nestjs-neo4jsonapi"))).toBe(true);
      expect(ciphertext.includes(Buffer.from("nja"))).toBe(true);
      expect(await c.decrypt(ciphertext)).toEqual(Buffer.from("x"));
    });
  });

  describe("custom labels", () => {
    it("a partial set keeps the library default for every omitted field", () => {
      expect(resolveS3EncryptionLabels({ metadataKey: "appenc" })).toEqual({
        ...DEFAULT_S3_ENCRYPTION_LABELS,
        metadataKey: "appenc",
      });
    });

    it("rejects an empty label or an empty context", () => {
      expect(() => resolveS3EncryptionLabels({ keyNamespace: "" })).toThrow(/keyNamespace/);
      expect(() => resolveS3EncryptionLabels({ context: {} })).toThrow(/context/);
      expect(() => resolveS3EncryptionLabels({ context: { app: "" } })).toThrow(/context/);
    });

    it("are used for the metadata flag and its check", () => {
      const c = cipher(CUSTOM);
      expect(c.encryptedMetadata()).toEqual({ appenc: "esdk-1" });
      expect(c.isEncryptedMetadata({ appenc: "esdk-1" })).toBe(true);
      expect(c.isEncryptedMetadata({ njaenc: "esdk-1" })).toBe(false);
      expect(isEncryptedObjectMetadata({ appenc: "esdk-1" }, CUSTOM)).toBe(true);
      expect(isEncryptedObjectMetadata({ njaenc: "esdk-1" }, CUSTOM)).toBe(false);
      expect(encryptedObjectMetadata(CUSTOM)).toEqual({ appenc: "esdk-1" });
    });

    it("are written into the message (namespace and context) and round-trip with the same labels", async () => {
      const c = cipher(CUSTOM);
      const ciphertext = await c.encrypt(Buffer.from("hello"));
      expect(ciphertext.includes(Buffer.from("my-app"))).toBe(true);
      expect(ciphertext.includes(Buffer.from("nestjs-neo4jsonapi"))).toBe(false);
      expect(await cipher(CUSTOM).decrypt(ciphertext)).toEqual(Buffer.from("hello"));
    });

    it("round-trips through the streams with the same labels", async () => {
      const plaintext = Buffer.alloc(200 * 1024, 7);
      expect((await streamRoundTrip(cipher(CUSTOM), cipher(CUSTOM), plaintext)).equals(plaintext)).toBe(true);
    });

    it("an object encrypted with custom labels does not decrypt with the default labels, and vice versa", async () => {
      const custom = await cipher(CUSTOM).encrypt(Buffer.from("hello"));
      await expect(cipher().decrypt(custom)).rejects.toThrow();

      const standard = await cipher().encrypt(Buffer.from("hello"));
      await expect(cipher(CUSTOM).decrypt(standard)).rejects.toThrow();

      await expect(streamRoundTrip(cipher(CUSTOM), cipher(), Buffer.from("hello"))).rejects.toThrow();
    });

    it.each([
      ["keyNamespace", { keyNamespace: "other-app" }],
      ["context", { context: { app: "s3", v: "2" } }],
    ] as const)("a different %s alone refuses to decrypt", async (_name, change) => {
      const ciphertext = await cipher(CUSTOM).encrypt(Buffer.from("hello"));
      await expect(cipher({ ...CUSTOM, ...change }).decrypt(ciphertext)).rejects.toThrow();
    });

    it("sign object links with the custom key info: a link verifies only under the same labels", () => {
      const token = cipher(CUSTOM).signObjectToken({ op: "get", key: "k" });
      expect(cipher(CUSTOM).verifyObjectToken(token, "get").k).toBe("k");
      expect(signatureReason(() => cipher().verifyObjectToken(token, "get"))).toBe("signature");

      const standardToken = cipher().signObjectToken({ op: "get", key: "k" });
      expect(signatureReason(() => cipher(CUSTOM).verifyObjectToken(standardToken, "get"))).toBe("signature");
    });

    it("sign JWT_SECRET-fallback links with the custom fallback info", () => {
      const token = fallbackOnly(CUSTOM).signObjectToken({ op: "get", key: "k" });
      expect(fallbackOnly(CUSTOM).verifyObjectToken(token, "get").k).toBe("k");
      expect(signatureReason(() => fallbackOnly().verifyObjectToken(token, "get"))).toBe("signature");
      expect(
        signatureReason(() =>
          fallbackOnly({ ...CUSTOM, fallbackSigningKeyInfo: "my-app/other" }).verifyObjectToken(token, "get"),
        ),
      ).toBe("signature");
    });
  });
});

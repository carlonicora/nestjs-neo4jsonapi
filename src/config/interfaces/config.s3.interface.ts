/**
 * Names the S3 encryption writes into, and reads back from, every object and object link.
 * They identify the app's data format: an object written under one set of labels is not
 * recognised (metadata flag), not decryptable (keyring namespace, encryption context) and
 * its links do not verify (signing key infos) under another. Set them once per app, never
 * change them while encrypted objects exist. Every field is optional; an omitted field
 * keeps the library default (`DEFAULT_S3_ENCRYPTION_LABELS`).
 */
export interface ConfigS3EncryptionLabelsInterface {
  /** Object metadata key that flags an encrypted object. @default "njaenc" */
  metadataKey: string;
  /** Value of the metadata flag. @default "esdk-1" */
  metadataValue: string;
  /** AWS Encryption SDK encryption context, written into and checked on every message. @default { nja: "s3", v: "1" } */
  context: Readonly<Record<string, string>>;
  /** Raw AES keyring namespace (the encrypted data key's provider id). @default "nestjs-neo4jsonapi" */
  keyNamespace: string;
  /** HKDF info deriving the object-link signing key from an encryption key. @default "nestjs-neo4jsonapi/s3-url-signing" */
  signingKeyInfo: string;
  /** HKDF info deriving the object-link signing key from JWT_SECRET. @default "nestjs-neo4jsonapi/s3-url-signing/jwt" */
  fallbackSigningKeyInfo: string;
}

export interface ConfigS3EncryptionInterface {
  enabled: boolean;
  /** Raw `<keyId>:<base64 of 32 bytes>`, or "" when not configured. */
  key: string;
  /** Raw comma-separated list of `<keyId>:<base64>` keys kept for decryption only, or "". */
  retiredKeys: string;
  /** Raw comma-separated list of key prefixes that stay plaintext, or "". */
  plaintextPrefixes: string;
  /**
   * Per-app encryption labels. Omitted (or any field omitted), the library defaults apply.
   * Set through `createBaseConfig({ s3EncryptionLabels })`.
   */
  labels?: Partial<ConfigS3EncryptionLabelsInterface>;
}

export interface ConfigS3Interface {
  type: string;
  region: string;
  bucket: string;
  key: string;
  secret: string;
  endpoint: string;
  /**
   * Seconds for which a signed read link stays identical, so browser and image
   * proxy caches can hit. Defaults to 3600.
   */
  signingWindowSeconds: number;
  encryption: ConfigS3EncryptionInterface;
  uploadMaxBytes: number;
}

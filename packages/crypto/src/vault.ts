import { Buffer } from 'node:buffer';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

const ENVELOPE_PREFIX = 'enc';
const ENVELOPE_VERSION = 'v2';
const CIPHER_ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const DERIVED_KEY_LENGTH_BYTES = 32;
const MINIMUM_MASTER_KEY_BYTES = 32;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export type KeyMaterial = string | Uint8Array;

export interface VaultConfig {
  readonly primaryKeyId: string;
  readonly keys: Readonly<Record<string, KeyMaterial>>;
  readonly fallbackKeyIds?: readonly string[];
}

export interface Vault {
  encrypt(plaintext: string, tenantId: string): string;
  decrypt(envelope: string, tenantId: string): string;
}

interface ParsedEnvelope {
  readonly keyId: string;
  readonly authenticatedHeader: Buffer;
  readonly iv: Buffer;
  readonly authTag: Buffer;
  readonly ciphertext: Buffer;
}

export function createVault(config: VaultConfig): Vault {
  const keyRegistry = normalizeKeyRegistry(config.keys);
  const primaryKey = keyRegistry.get(config.primaryKeyId);
  const fallbackKeyIds = normalizeFallbackKeyIds(
    config.fallbackKeyIds ?? [],
    keyRegistry,
  );

  if (!primaryKey) {
    throw new Error('Vault primary key is not registered');
  }

  return {
    encrypt(plaintext: string, tenantId: string): string {
      assertTenantId(tenantId);

      const iv = randomBytes(IV_LENGTH_BYTES);
      const authenticatedHeader = createAuthenticatedHeader(config.primaryKeyId);
      const cipher = createCipheriv(
        CIPHER_ALGORITHM,
        deriveTenantKey(primaryKey, tenantId, config.primaryKeyId),
        iv,
        { authTagLength: AUTH_TAG_LENGTH_BYTES },
      );

      cipher.setAAD(authenticatedHeader);

      const ciphertext = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final(),
      ]);
      const payload = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);

      return `${authenticatedHeader.toString('utf8')}:${payload.toString('base64')}`;
    },

    decrypt(envelope: string, tenantId: string): string {
      assertTenantId(tenantId);

      const parsedEnvelope = parseEnvelope(envelope);
      const candidateKeys = selectCandidateKeys(
        parsedEnvelope.keyId,
        keyRegistry,
        fallbackKeyIds,
      );

      for (const candidateKey of candidateKeys) {
        try {
          const decipher = createDecipheriv(
            CIPHER_ALGORITHM,
            deriveTenantKey(candidateKey, tenantId, parsedEnvelope.keyId),
            parsedEnvelope.iv,
            { authTagLength: AUTH_TAG_LENGTH_BYTES },
          );

          decipher.setAAD(parsedEnvelope.authenticatedHeader);
          decipher.setAuthTag(parsedEnvelope.authTag);

          return Buffer.concat([
            decipher.update(parsedEnvelope.ciphertext),
            decipher.final(),
          ]).toString('utf8');
        } catch {
          continue;
        }
      }

      throw new Error('Unable to decrypt envelope');
    },
  };
}

function normalizeKeyRegistry(
  keys: Readonly<Record<string, KeyMaterial>>,
): ReadonlyMap<string, Buffer> {
  const entries = Object.entries(keys);

  if (entries.length === 0) {
    throw new Error('Vault requires at least one key');
  }

  return new Map(
    entries.map(([keyId, material]) => {
      assertKeyId(keyId);

      const key = normalizeKeyMaterial(material);

      if (key.length < MINIMUM_MASTER_KEY_BYTES) {
        throw new Error('Vault key material must be at least 32 bytes');
      }

      return [keyId, key] as const;
    }),
  );
}

function normalizeKeyMaterial(material: KeyMaterial): Buffer {
  if (typeof material === 'string') {
    return material.startsWith('base64:')
      ? Buffer.from(material.slice('base64:'.length), 'base64')
      : Buffer.from(material, 'utf8');
  }

  return Buffer.from(material);
}

function normalizeFallbackKeyIds(
  fallbackKeyIds: readonly string[],
  keyRegistry: ReadonlyMap<string, Buffer>,
): readonly string[] {
  return fallbackKeyIds.map((keyId) => {
    assertKeyId(keyId);

    if (!keyRegistry.has(keyId)) {
      throw new Error('Vault fallback key is not registered');
    }

    return keyId;
  });
}

function selectCandidateKeys(
  envelopeKeyId: string,
  keyRegistry: ReadonlyMap<string, Buffer>,
  fallbackKeyIds: readonly string[],
): readonly Buffer[] {
  const candidateKeyIds = [envelopeKeyId, ...fallbackKeyIds];
  const uniqueCandidateKeyIds = new Set(candidateKeyIds);
  const candidates: Buffer[] = [];

  for (const candidateKeyId of uniqueCandidateKeyIds) {
    const candidateKey = keyRegistry.get(candidateKeyId);

    if (candidateKey) {
      candidates.push(candidateKey);
    }
  }

  return candidates;
}

function deriveTenantKey(
  masterKey: Buffer,
  tenantId: string,
  keyId: string,
): Buffer {
  const tenantSalt = createHash('sha256')
    .update('ai-account-dashboard:vault:tenant:', 'utf8')
    .update(tenantId, 'utf8')
    .digest();
  const keyInfo = Buffer.from(
    `ai-account-dashboard:vault:${ENVELOPE_VERSION}:${keyId}:${CIPHER_ALGORITHM}`,
    'utf8',
  );

  return Buffer.from(
    hkdfSync(
      'sha256',
      masterKey,
      tenantSalt,
      keyInfo,
      DERIVED_KEY_LENGTH_BYTES,
    ),
  );
}

function parseEnvelope(envelope: string): ParsedEnvelope {
  const parts = envelope.split(':');

  if (parts.length !== 4) {
    throw new Error('Invalid encrypted envelope');
  }

  const [prefix, version, keyId, encodedPayload] = parts;

  if (prefix !== ENVELOPE_PREFIX || version !== ENVELOPE_VERSION) {
    throw new Error('Unsupported encrypted envelope version');
  }

  assertKeyId(keyId);

  if (!encodedPayload || !BASE64_PATTERN.test(encodedPayload)) {
    throw new Error('Invalid encrypted envelope payload');
  }

  const payload = Buffer.from(encodedPayload, 'base64');

  if (payload.length < IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES) {
    throw new Error('Invalid encrypted envelope payload');
  }

  return {
    keyId,
    authenticatedHeader: createAuthenticatedHeader(keyId),
    iv: payload.subarray(0, IV_LENGTH_BYTES),
    authTag: payload.subarray(
      IV_LENGTH_BYTES,
      IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES,
    ),
    ciphertext: payload.subarray(IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES),
  };
}

function createAuthenticatedHeader(keyId: string): Buffer {
  assertKeyId(keyId);

  return Buffer.from(
    `${ENVELOPE_PREFIX}:${ENVELOPE_VERSION}:${keyId}`,
    'utf8',
  );
}

function assertTenantId(tenantId: string): void {
  if (!tenantId) {
    throw new Error('Vault tenant id is required');
  }
}

function assertKeyId(keyId: string): void {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error('Vault key id is invalid');
  }
}

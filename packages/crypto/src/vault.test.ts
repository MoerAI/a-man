import { describe, expect, it } from 'vitest';
import { createVault } from './vault';

const currentSecret = new Uint8Array(32).fill(1);
const previousSecret = new Uint8Array(32).fill(2);

function splitEnvelope(envelope: string): {
  version: string;
  keyId: string;
  payload: Uint8Array;
} {
  const parts = envelope.split(':');
  expect(parts).toHaveLength(4);

  const [prefix, version, keyId, encodedPayload] = parts;
  expect(prefix).toBe('enc');
  expect(version).toBe('v2');
  expect(keyId).toMatch(/^[a-z0-9-]+$/);

  return {
    version,
    keyId,
    payload: Uint8Array.from(Buffer.from(encodedPayload, 'base64')),
  };
}

describe('vault encryption envelope', () => {
  it('round-trips plaintext with an enc:v2 key-id envelope', () => {
    const vault = createVault({
      primaryKeyId: 'current-key',
      keys: {
        'current-key': currentSecret,
      },
    });

    const envelope = vault.encrypt('subscription usage token', 'tenant-a');

    expect(envelope).toMatch(/^enc:v2:current-key:[A-Za-z0-9+/]+={0,2}$/);
    expect(envelope).not.toContain('subscription usage token');
    expect(vault.decrypt(envelope, 'tenant-a')).toBe('subscription usage token');
  });

  it('uses a fresh IV for each encryption call', () => {
    const vault = createVault({
      primaryKeyId: 'current-key',
      keys: {
        'current-key': currentSecret,
      },
    });

    const ivs = new Set<string>();

    for (let index = 0; index < 20; index += 1) {
      const envelope = vault.encrypt('same plaintext', 'tenant-a');
      const { payload } = splitEnvelope(envelope);
      const iv = Buffer.from(payload.slice(0, 12)).toString('base64');

      expect(payload.length).toBeGreaterThan(28);
      expect(ivs.has(iv)).toBe(false);
      ivs.add(iv);
    }
  });

  it('throws when the auth tag is tampered', () => {
    const vault = createVault({
      primaryKeyId: 'current-key',
      keys: {
        'current-key': currentSecret,
      },
    });

    const envelope = vault.encrypt('sensitive token', 'tenant-a');
    const { keyId, payload } = splitEnvelope(envelope);
    const tamperedPayload = Uint8Array.from(payload);
    tamperedPayload[12] ^= 1;

    const tamperedEnvelope = `enc:v2:${keyId}:${Buffer.from(tamperedPayload).toString('base64')}`;

    expect(() => vault.decrypt(tamperedEnvelope, 'tenant-a')).toThrow(
      /decrypt/i,
    );
  });

  it('decrypts envelopes that were encrypted with a rotated fallback key id', () => {
    const previousVault = createVault({
      primaryKeyId: 'previous-key',
      keys: {
        'previous-key': previousSecret,
      },
    });
    const rotatedVault = createVault({
      primaryKeyId: 'current-key',
      fallbackKeyIds: ['previous-key'],
      keys: {
        'current-key': currentSecret,
        'previous-key': previousSecret,
      },
    });

    const envelope = previousVault.encrypt('rotated secret', 'tenant-a');

    expect(splitEnvelope(envelope).keyId).toBe('previous-key');
    expect(rotatedVault.decrypt(envelope, 'tenant-a')).toBe('rotated secret');
  });

  it('rejects an envelope decrypted for a different tenant', () => {
    const vault = createVault({
      primaryKeyId: 'current-key',
      keys: {
        'current-key': currentSecret,
      },
    });

    const envelope = vault.encrypt('tenant-bound secret', 'tenant-a');

    expect(() => vault.decrypt(envelope, 'tenant-b')).toThrow(/decrypt/i);
  });
});

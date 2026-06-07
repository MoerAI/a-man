import { describe, expect, it } from 'vitest';

import {
  assertNoSecrets,
  containsSecretShape,
  preSendGuard,
  SecretLeakError,
} from './guard';

describe('containsSecretShape', () => {
  it('detects Anthropic sk-ant- prefix nested 3 levels deep', () => {
    const payload = {
      user: {
        data: {
          nested: {
            token: 'sk-ant-abc123xyz',
          },
        },
      },
    };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches).toContainEqual(expect.objectContaining({ pattern: 'sk-ant-' }));
  });

  it('detects Anthropic sk- prefix', () => {
    const payload = { token: 'sk-proj-abc123' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'sk-')).toBe(true);
  });

  it('detects session tokens with sess- prefix', () => {
    const payload = { sessionId: 'sess-abc123def456' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'sess-')).toBe(true);
  });

  it('detects JWT tokens starting with eyJ', () => {
    const payload = { jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'eyJ')).toBe(true);
  });

  it('detects Google OAuth tokens with ya29. prefix', () => {
    const payload = { googleToken: 'ya29.a0AfH6SMBx...' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'ya29.')).toBe(true);
  });

  it('detects Google OAuth tokens with 1// prefix', () => {
    const payload = { googleToken: '1//0gF...' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === '1//')).toBe(true);
  });

  it('detects Google API keys with AIza prefix', () => {
    const payload = { apiKey: 'AIzaSyDummyKeyForTesting123456789' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'AIza')).toBe(true);
  });

  it('detects GitHub personal access tokens with ghp_ prefix', () => {
    const payload = { ghToken: 'ghp_abc123def456ghi789jkl' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'ghp_')).toBe(true);
  });

  it('detects GitHub OAuth tokens with gho_ prefix', () => {
    const payload = { ghOAuthToken: 'gho_abc123def456ghi789jkl' };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'gho_')).toBe(true);
  });

  it('passes clean normalized-metric batch (numbers only)', () => {
    const payload = {
      tenantId: 'tenant_123',
      accountId: 'account_456',
      provider: 'openai',
      deviceId: 'device_789',
      metrics: [
        {
          provider: 'openai',
          accountId: 'account_456',
          metricType: 'tokens',
          tier: 'official',
          unit: 'tokens',
          value: 9000,
          lastCheckedAt: '2026-06-05T10:00:00.000Z',
          isStale: false,
          source: 'server',
          confidence: 'high',
        },
      ],
    };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(false);
    expect(result.matches).toHaveLength(0);
  });

  it('passes clean metric with ISO datetime strings', () => {
    const payload = {
      metricType: 'balance_usd',
      value: 49.58,
      lastCheckedAt: '2026-06-05T10:00:00.000Z',
      resetAt: '2026-06-12T10:00:00.000Z',
      isStale: false,
    };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(false);
  });

  it('respects allowlist for caller-provided patterns', () => {
    const payload = { customField: 'sk-custom-allowed-pattern' };
    const allowlist = ['sk-custom-'];
    const result = containsSecretShape(payload, { allowlist });
    expect(result.found).toBe(false);
  });

  it('detects secrets even when allowlist is provided for other patterns', () => {
    const payload = { token: 'sk-ant-secret', custom: 'sk-custom-allowed' };
    const allowlist = ['sk-custom-'];
    const result = containsSecretShape(payload, { allowlist });
    expect(result.found).toBe(true);
    expect(result.matches.some((m) => m.pattern === 'sk-ant-')).toBe(true);
  });

  it('scans arrays recursively', () => {
    const payload = {
      items: [
        { id: 1, name: 'item1' },
        { id: 2, token: 'sk-ant-secret' },
      ],
    };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
  });

  it('scans deeply nested structures', () => {
    const payload = {
      level1: {
        level2: {
          level3: {
            level4: {
              level5: {
                secret: 'eyJhbGciOiJIUzI1NiJ9',
              },
            },
          },
        },
      },
    };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
  });

  it('detects secrets in string values within objects', () => {
    const payload = {
      description: 'This is a token: sk-ant-abc123',
      other: 'normal text',
    };
    const result = containsSecretShape(payload);
    expect(result.found).toBe(true);
  });
});

describe('assertNoSecrets', () => {
  it('throws SecretLeakError with structured error shape on secret detection', () => {
    const payload = { token: 'sk-ant-secret' };
    expect(() => assertNoSecrets(payload)).toThrow(SecretLeakError);
  });

  it('throws error with found:true and matches array', () => {
    const payload = { token: 'sk-ant-secret' };
    try {
      assertNoSecrets(payload);
      expect.fail('Should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(SecretLeakError);
      const error = err as SecretLeakError;
      expect(error.found).toBe(true);
      expect(Array.isArray(error.matches)).toBe(true);
      expect(error.matches.length).toBeGreaterThan(0);
    }
  });

  it('does not throw for clean payload', () => {
    const payload = {
      tenantId: 'tenant_123',
      metrics: [{ value: 100, confidence: 'high' }],
    };
    expect(() => assertNoSecrets(payload)).not.toThrow();
  });

  it('error message does not contain raw secret bytes', () => {
    const payload = { token: 'sk-ant-abc123xyz' };
    try {
      assertNoSecrets(payload);
      expect.fail('Should have thrown');
    } catch (err) {
      const error = err as SecretLeakError;
      expect(error.message).not.toContain('abc123xyz');
      expect(error.message).not.toContain('sk-ant-abc123xyz');
    }
  });
});

describe('preSendGuard', () => {
  it('returns block:true and does not return payload on secret detection', () => {
    const payload = { token: 'sk-ant-secret' };
    const result = preSendGuard(payload);
    expect(result.block).toBe(true);
    expect(result.payload).toBeUndefined();
  });

  it('returns block:false and payload on clean data', () => {
    const payload = {
      tenantId: 'tenant_123',
      metrics: [{ value: 100 }],
    };
    const result = preSendGuard(payload);
    expect(result.block).toBe(false);
    expect(result.payload).toEqual(payload);
  });

  it('includes reason in response when blocking', () => {
    const payload = { token: 'sk-ant-secret' };
    const result = preSendGuard(payload);
    expect(result.block).toBe(true);
    expect(result.reason).toBeDefined();
    expect(typeof result.reason).toBe('string');
  });

  it('does not include reason when not blocking', () => {
    const payload = { data: 'clean' };
    const result = preSendGuard(payload);
    expect(result.block).toBe(false);
    expect(result.reason).toBeUndefined();
  });

  it('respects allowlist in preSendGuard', () => {
    const payload = { custom: 'sk-custom-allowed' };
    const result = preSendGuard(payload, { allowlist: ['sk-custom-'] });
    expect(result.block).toBe(false);
    expect(result.payload).toEqual(payload);
  });
});

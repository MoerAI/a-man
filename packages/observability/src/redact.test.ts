import { describe, it, expect } from 'vitest';
import { redact, redactString, pinoRedactionPaths } from './redact';

describe('redactString', () => {
  it('returns replacement for a string containing a secret shape (sk-ant-)', () => {
    expect(redactString('my key is sk-ant-api03-abcdef1234567890')).toBe('[REDACTED]');
  });

  it('returns replacement for a string containing a JWT (eyJ)', () => {
    expect(redactString('token eyJhbGciOiJIUzI1NiJ9.payload.sig')).toBe('[REDACTED]');
  });

  it('returns replacement for a Google OAuth token (ya29.)', () => {
    expect(redactString('ya29.a0ARrdaM_sometoken')).toBe('[REDACTED]');
  });

  it('returns replacement for a string with Bearer pattern', () => {
    expect(redactString('Bearer some-opaque-token')).toBe('[REDACTED]');
  });

  it('returns replacement for a string with cookie pattern', () => {
    expect(redactString('session=abc123; path=/')).toBe('[REDACTED]');
  });

  it('returns the original string when no secret shape or pattern found', () => {
    expect(redactString('hello world')).toBe('hello world');
  });

  it('respects custom replacement', () => {
    expect(redactString('sk-ant-api03-secret', { replacement: '***' })).toBe('***');
  });
});

describe('redact', () => {
  it('redacts secret-shaped values in a nested object', () => {
    const input = {
      name: 'test',
      apiKey: 'sk-ant-api03-abcdef1234567890abcdef1234567890',
      nested: {
        token: 'ya29.a0ARrdaM_someGoogleToken',
        safe: 'hello',
      },
    };

    const result = redact(input) as Record<string, unknown>;
    expect(result).toEqual({
      name: 'test',
      apiKey: '[REDACTED]',
      nested: {
        token: '[REDACTED]',
        safe: 'hello',
      },
    });

    // Ensure original secrets are absent from serialized output
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('sk-ant-api03');
    expect(serialized).not.toContain('ya29.a0ARrdaM');
  });

  it('does not mutate the input object', () => {
    const input = {
      secret: 'sk-ant-api03-abcdef1234567890',
      data: { value: 'ghp_abc123tokenvalue' },
    };
    const inputCopy = JSON.parse(JSON.stringify(input)) as typeof input;

    redact(input);

    expect(input).toEqual(inputCopy);
  });

  it('redacts by key name regardless of value shape', () => {
    const input = {
      authorization: 'Bearer xyz',
      cookie: 'session=abc',
      token: 'some-opaque-value',
      secret: 'my-secret-value',
      password: 'hunter2',
      apikey: 'key-12345',
      api_key: 'key-67890',
      credential: 'cred-abc',
      safe: 'not-redacted',
    };

    const result = redact(input) as Record<string, unknown>;
    expect(result.authorization).toBe('[REDACTED]');
    expect(result.cookie).toBe('[REDACTED]');
    expect(result.token).toBe('[REDACTED]');
    expect(result.secret).toBe('[REDACTED]');
    expect(result.password).toBe('[REDACTED]');
    expect(result.apikey).toBe('[REDACTED]');
    expect(result.api_key).toBe('[REDACTED]');
    expect(result.credential).toBe('[REDACTED]');
    expect(result.safe).toBe('not-redacted');
  });

  it('handles arrays', () => {
    const input = ['safe', 'sk-ant-api03-secret', { token: 'ya29.token' }];

    const result = redact(input) as unknown[];
    expect(result).toEqual(['safe', '[REDACTED]', { token: '[REDACTED]' }]);
  });

  it('passes through non-string primitives unchanged', () => {
    expect(redact(42)).toBe(42);
    expect(redact(true)).toBe(true);
    expect(redact(null)).toBe(null);
    expect(redact(undefined)).toBe(undefined);
  });

  it('redacts a cookie field even when the value has no secret prefix', () => {
    const input = { cookie: 'session=abc' };
    const result = redact(input) as Record<string, unknown>;
    expect(result.cookie).toBe('[REDACTED]');
  });

  it('redacts Authorization header with mixed case key', () => {
    const input = { Authorization: 'Bearer xyz-token' };
    const result = redact(input) as Record<string, unknown>;
    expect(result.Authorization).toBe('[REDACTED]');
  });
});

describe('pinoRedactionPaths', () => {
  it('returns an array of pino-compatible redaction path strings', () => {
    const paths = pinoRedactionPaths();
    expect(Array.isArray(paths)).toBe(true);
    expect(paths.length).toBeGreaterThan(0);

    // Should include common paths
    expect(paths).toContain('*.authorization');
    expect(paths).toContain('*.cookie');
    expect(paths).toContain('*.token');
    expect(paths).toContain('req.headers.cookie');
    expect(paths).toContain('req.headers.authorization');
  });
});

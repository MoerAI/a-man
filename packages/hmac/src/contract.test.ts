import { describe, expect, it } from 'vitest';

import {
  FRESHNESS_WINDOW_SECONDS,
  PushHeadersSchema,
  buildCanonicalSigningString,
  isTimestampFresh,
} from './contract';
import type { PushHeaders } from './types';

describe('HMAC push wire contract', () => {
  it('builds the canonical signing string from timestamp and raw body bytes', () => {
    const rawBody = '{"a":1}';

    expect(buildCanonicalSigningString(1700000000, rawBody)).toBe('1700000000.{"a":1}');
  });

  it('does not re-serialize or normalize JSON payload order', () => {
    const rawBody = '{"b":2,"a":1}';

    expect(buildCanonicalSigningString(1700000000, rawBody)).toBe('1700000000.{"b":2,"a":1}');
  });

  it('accepts raw body bytes without UTF-8 object conversion', () => {
    const rawBody = Buffer.from('{"a":1}\n');

    expect(buildCanonicalSigningString(1700000000, rawBody)).toBe('1700000000.{"a":1}\n');
  });

  it('requires the device selector, signature, and delivery nonce headers', () => {
    const completeHeaders: PushHeaders = {
      'X-Ingest-Device-Id': 'device_123',
      'X-Ingest-Signature': 't=1700000000,v1=abcdef0123456789',
      'X-Ingest-Delivery-Id': '01890f2f-8fa7-7b6f-9b2c-8e89a5d3c123',
    };

    expect(PushHeadersSchema.parse(completeHeaders)).toEqual(completeHeaders);
    expect(() =>
      PushHeadersSchema.parse({
        'X-Ingest-Signature': 't=1700000000,v1=abcdef0123456789',
        'X-Ingest-Delivery-Id': '01890f2f-8fa7-7b6f-9b2c-8e89a5d3c123',
      }),
    ).toThrow();
  });

  it('rejects malformed signatures and exposes the 300-second freshness window', () => {
    expect(FRESHNESS_WINDOW_SECONDS).toBe(300);
    expect(() =>
      PushHeadersSchema.parse({
        'X-Ingest-Device-Id': 'device_123',
        'X-Ingest-Signature': 'v1=abcdef0123456789',
        'X-Ingest-Delivery-Id': '01890f2f-8fa7-7b6f-9b2c-8e89a5d3c123',
      }),
    ).toThrow();
  });

  it('treats timestamps inside 300 seconds as fresh', () => {
    expect(isTimestampFresh(1700000000, 1700000300)).toBe(true);
    expect(isTimestampFresh(1700000000, 1700000301)).toBe(false);
    expect(isTimestampFresh(1700000301, 1700000000)).toBe(false);
  });
});

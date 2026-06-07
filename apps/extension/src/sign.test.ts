/* global crypto */
import { describe, expect, it } from 'vitest';
import {
  DELIVERY_ID_HEADER,
  DEVICE_ID_HEADER,
  SIGNATURE_HEADER,
} from 'hmac/contract';
// Node signer is imported ONLY in the test (node env) to prove wire-contract
// parity. Production code never imports `hmac/sign` (it pulls `node:crypto`).
import {
  computeSignature as nodeComputeSignature,
  sign as nodeSign,
} from 'hmac/sign';

import { type CryptoLike, computeSignature, sign } from './sign';

describe('extension web-crypto signer', () => {
  it('produces the same v1 signature as the node hmac signer', async () => {
    const rawBody = JSON.stringify({ hello: 'world', n: 42, nested: { a: [1, 2, 3] } });
    const secret = 'super-secret-device-key';
    const timestamp = 1_700_000_000;

    const webV1 = await computeSignature(rawBody, secret, timestamp);
    const nodeV1 = nodeComputeSignature(rawBody, secret, timestamp);

    expect(webV1).toMatch(/^[a-f0-9]{64}$/);
    expect(webV1).toBe(nodeV1);
  });

  it('matches the node signer for an empty body and unicode payloads', async () => {
    const secret = 'k';
    const ts = 1700;
    for (const rawBody of ['', '{}', '{"emoji":"✅","name":"café"}']) {
      expect(await computeSignature(rawBody, secret, ts)).toBe(
        nodeComputeSignature(rawBody, secret, ts),
      );
    }
  });

  it('builds canonical X-Ingest-* headers identical to the node signer', async () => {
    const rawBody = '{"a":1}';
    const secret = 'device-secret';
    const timestamp = 1700;
    const deliveryId = '11111111-1111-4111-8111-111111111111';

    const headers = await sign(rawBody, secret, {
      deviceId: 'dev-1',
      timestamp,
      deliveryId,
    });
    const nodeHeaders = nodeSign(rawBody, secret, {
      deviceId: 'dev-1',
      timestamp,
      deliveryId,
    });

    expect(headers[DEVICE_ID_HEADER]).toBe('dev-1');
    expect(headers[SIGNATURE_HEADER]).toMatch(/^t=1700,v1=[a-f0-9]{64}$/);
    expect(headers[DELIVERY_ID_HEADER]).toBe(deliveryId);
    expect(headers[SIGNATURE_HEADER]).toBe(nodeHeaders[SIGNATURE_HEADER]);
  });

  it('uses the injected clock and crypto for the timestamp and delivery id', async () => {
    const headers = await sign('{}', 'k', {
      deviceId: 'dev-2',
      now: () => 1_700_500_000_000,
      cryptoImpl: {
        subtle: crypto.subtle,
        randomUUID: () => 'fixed-uuid',
      } as unknown as CryptoLike,
    });

    expect(headers[SIGNATURE_HEADER].startsWith('t=1700500000,')).toBe(true);
    expect(headers[DELIVERY_ID_HEADER]).toBe('fixed-uuid');
  });
});

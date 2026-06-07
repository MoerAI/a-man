import { describe, expect, it } from 'vitest';

import { DELIVERY_ID_HEADER, DEVICE_ID_HEADER, SIGNATURE_HEADER } from './contract';
import { createMemoryReplayStore } from './replay';
import { sign } from './sign';
import { verify, type ResolveDeviceSecret } from './verify';

const now = 1_700_000_000;
const secret = 'device-secret-dev-1';
const rawBody = Buffer.from('{"b":2,"a":1}');

function resolveFrom(secretsByDevice: Record<string, string | readonly string[]>): ResolveDeviceSecret {
  return async (deviceId) => secretsByDevice[deviceId] ?? null;
}

describe('HMAC sign and verify', () => {
  it('signs canonical ingestion headers and verifies through the device-secret seam', async () => {
    const replay = createMemoryReplayStore();
    const deliveryId = '11111111-1111-4111-8111-111111111111';

    const headers = sign(rawBody, secret, {
      deviceId: 'dev-1',
      deliveryId,
      timestamp: now,
    });

    expect(headers).toEqual({
      [DEVICE_ID_HEADER]: 'dev-1',
      [SIGNATURE_HEADER]: expect.stringMatching(/^t=1700000000,v1=[a-f0-9]{64}$/),
      [DELIVERY_ID_HEADER]: deliveryId,
    });
    await expect(
      verify(rawBody, headers, resolveFrom({ 'dev-1': secret }), {
        now: () => now,
        recordDelivery: replay.recordDelivery,
      }),
    ).resolves.toBe(true);
  });

  it('rejects a body changed after signing', async () => {
    const replay = createMemoryReplayStore();
    const headers = sign(rawBody, secret, {
      deviceId: 'dev-1',
      deliveryId: '22222222-2222-4222-8222-222222222222',
      timestamp: now,
    });

    await expect(
      verify(Buffer.from('{"b":2,"a":9}'), headers, resolveFrom({ 'dev-1': secret }), {
        now: () => now,
        recordDelivery: replay.recordDelivery,
      }),
    ).resolves.toBe(false);
  });

  it('enforces the plus-or-minus 300 second timestamp tolerance', async () => {
    const pastReplay = createMemoryReplayStore();
    const futureReplay = createMemoryReplayStore();
    const expiredHeaders = sign(rawBody, secret, {
      deviceId: 'dev-1',
      deliveryId: '33333333-3333-4333-8333-333333333333',
      timestamp: now - 301,
    });
    const futureHeaders = sign(rawBody, secret, {
      deviceId: 'dev-1',
      deliveryId: '44444444-4444-4444-8444-444444444444',
      timestamp: now + 300,
    });

    await expect(
      verify(rawBody, expiredHeaders, resolveFrom({ 'dev-1': secret }), {
        now: () => now,
        recordDelivery: pastReplay.recordDelivery,
      }),
    ).resolves.toBe(false);
    await expect(
      verify(rawBody, futureHeaders, resolveFrom({ 'dev-1': secret }), {
        now: () => now,
        recordDelivery: futureReplay.recordDelivery,
      }),
    ).resolves.toBe(true);
  });

  it('rejects duplicate delivery ids through the replay seam', async () => {
    const replay = createMemoryReplayStore();
    const headers = sign(rawBody, secret, {
      deviceId: 'dev-1',
      deliveryId: '55555555-5555-4555-8555-555555555555',
      timestamp: now,
    });
    const options = {
      now: () => now,
      recordDelivery: replay.recordDelivery,
    };

    await expect(verify(rawBody, headers, resolveFrom({ 'dev-1': secret }), options)).resolves.toBe(true);
    await expect(verify(rawBody, headers, resolveFrom({ 'dev-1': secret }), options)).resolves.toBe(false);
  });

  it('accepts the previous device secret during dual-secret rotation', async () => {
    const replay = createMemoryReplayStore();
    const headers = sign(rawBody, 'previous-device-secret', {
      deviceId: 'dev-1',
      deliveryId: '66666666-6666-4666-8666-666666666666',
      timestamp: now,
    });

    await expect(
      verify(rawBody, headers, resolveFrom({ 'dev-1': ['current-device-secret', 'previous-device-secret'] }), {
        now: () => now,
        recordDelivery: replay.recordDelivery,
      }),
    ).resolves.toBe(true);
  });

  it('rejects signatures when the device selector resolves a different secret', async () => {
    const replay = createMemoryReplayStore();
    const headers = sign(rawBody, secret, {
      deviceId: 'dev-1',
      deliveryId: '77777777-7777-4777-8777-777777777777',
      timestamp: now,
    });

    await expect(
      verify(rawBody, headers, resolveFrom({ 'dev-1': 'secret-for-another-device' }), {
        now: () => now,
        recordDelivery: replay.recordDelivery,
      }),
    ).resolves.toBe(false);
  });

  it('verifies raw bytes instead of parsing and reserializing JSON', async () => {
    const replay = createMemoryReplayStore();
    const headers = sign('{"b":2,"a":1}', secret, {
      deviceId: 'dev-1',
      deliveryId: '88888888-8888-4888-8888-888888888888',
      timestamp: now,
    });

    await expect(
      verify('{"a":1,"b":2}', headers, resolveFrom({ 'dev-1': secret }), {
        now: () => now,
        recordDelivery: replay.recordDelivery,
      }),
    ).resolves.toBe(false);
  });
});

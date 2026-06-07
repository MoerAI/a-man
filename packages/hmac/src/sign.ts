import { createHmac, randomUUID } from 'node:crypto';

import { DELIVERY_ID_HEADER, DEVICE_ID_HEADER, SIGNATURE_HEADER } from './contract';
import type { HmacSecret, PushHeaders, RawBody } from './types';

export type SignOptions = {
  deviceId: string;
  deliveryId?: string;
  timestamp?: number;
};

export function sign(rawBody: RawBody, secret: HmacSecret, options: SignOptions): PushHeaders {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const v1 = computeSignature(rawBody, secret, timestamp);

  return {
    [DEVICE_ID_HEADER]: options.deviceId,
    [SIGNATURE_HEADER]: `t=${timestamp},v1=${v1}`,
    [DELIVERY_ID_HEADER]: options.deliveryId ?? randomUUID(),
  };
}

export function computeSignature(rawBody: RawBody, secret: HmacSecret, timestamp: number): string {
  return createHmac('sha256', toHmacKey(secret)).update(buildCanonicalSigningBytes(timestamp, rawBody)).digest('hex');
}

export function buildCanonicalSigningBytes(timestamp: number, rawBody: RawBody): Buffer {
  return Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), toRawBodyBuffer(rawBody)]);
}

function toRawBodyBuffer(rawBody: RawBody): Buffer {
  return typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
}

function toHmacKey(secret: HmacSecret): string | Buffer {
  return typeof secret === 'string' ? secret : Buffer.from(secret);
}

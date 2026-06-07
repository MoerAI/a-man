import { z } from 'zod';

export const DEVICE_ID_HEADER = 'X-Ingest-Device-Id';
export const SIGNATURE_HEADER = 'X-Ingest-Signature';
export const DELIVERY_ID_HEADER = 'X-Ingest-Delivery-Id';
export const FRESHNESS_WINDOW_SECONDS = 300;

const signaturePattern = /^t=\d+,v1=[a-f0-9]+$/i;

export const PushHeadersSchema = z
  .object({
    [DEVICE_ID_HEADER]: z.string().min(1),
    [SIGNATURE_HEADER]: z.string().regex(signaturePattern),
    [DELIVERY_ID_HEADER]: z.string().uuid(),
  })
  .strict();

export function buildCanonicalSigningString(timestamp: number, rawBody: string | Buffer): string {
  return `${timestamp}.${typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8')}`;
}

export function isTimestampFresh(
  signatureTimestamp: number,
  nowTimestamp: number,
  freshnessWindowSeconds = FRESHNESS_WINDOW_SECONDS,
): boolean {
  const ageSeconds = nowTimestamp - signatureTimestamp;

  return ageSeconds >= 0 && ageSeconds <= freshnessWindowSeconds;
}

export const HMAC_PUSH_CONTRACT_NOTES = [
  'Clients MUST send X-Ingest-Device-Id so verifiers can select the per-device secret via devices.deviceId.',
  'X-Ingest-Signature MUST be formatted as t=<unix>,v1=<hex>. The v1 value signs the exact string t + "." + rawBody.',
  'X-Ingest-Delivery-Id MUST be a UUID nonce persisted for replay protection.',
  'Verifiers MUST enforce a 300-second freshness window and MAY accept current plus previous encrypted secret references during dual-secret rotation.',
] as const;

import { timingSafeEqual } from 'node:crypto';

import {
  DELIVERY_ID_HEADER,
  DEVICE_ID_HEADER,
  FRESHNESS_WINDOW_SECONDS,
  PushHeadersSchema,
  SIGNATURE_HEADER,
} from './contract';
import { recordDelivery as defaultRecordDelivery, type RecordDelivery } from './replay';
import { computeSignature } from './sign';
import type { HmacSecret, HmacSignature, PushHeaders, RawBody } from './types';

export type ResolvedDeviceSecret = HmacSecret | readonly HmacSecret[] | null | undefined;

export type ResolveDeviceSecret = (deviceId: string) => ResolvedDeviceSecret | Promise<ResolvedDeviceSecret>;

type HeaderGetter = {
  get: (name: string) => string | null | undefined;
};

export type VerifyHeaders = PushHeaders | HeaderGetter | Record<string, string | undefined>;

export type VerifyOptions = {
  toleranceSec?: number;
  replayTtlSec?: number;
  now?: () => number;
  recordDelivery?: RecordDelivery;
};

const DEFAULT_REPLAY_TTL_SECONDS = 600;
const signatureHeaderPattern = /^t=(\d+),v1=([a-f0-9]+)$/i;

export async function verify(
  rawBody: RawBody,
  headers: VerifyHeaders,
  resolveDeviceSecret: ResolveDeviceSecret,
  options: VerifyOptions = {},
): Promise<boolean> {
  const parsedHeaders = parseHeaders(headers);
  if (!parsedHeaders) {
    return false;
  }

  const signature = parseSignatureHeader(parsedHeaders[SIGNATURE_HEADER]);
  if (!signature) {
    return false;
  }

  const nowTimestamp = Math.floor(options.now?.() ?? Date.now() / 1000);
  if (!isWithinTolerance(signature.timestamp, nowTimestamp, options.toleranceSec ?? FRESHNESS_WINDOW_SECONDS)) {
    return false;
  }

  const deviceId = parsedHeaders[DEVICE_ID_HEADER];
  const secrets = normalizeSecrets(await resolveDeviceSecret(deviceId));
  if (secrets.length === 0) {
    return false;
  }

  const hasMatchingSignature = secrets.some((secret) => signatureMatches(rawBody, secret, signature));
  if (!hasMatchingSignature) {
    return false;
  }

  const acceptedDelivery = await (options.recordDelivery ?? defaultRecordDelivery)({
    deviceId,
    deliveryId: parsedHeaders[DELIVERY_ID_HEADER],
    receivedAt: new Date(nowTimestamp * 1000),
    expiresAt: new Date((nowTimestamp + (options.replayTtlSec ?? DEFAULT_REPLAY_TTL_SECONDS)) * 1000),
  });

  return acceptedDelivery;
}

function parseHeaders(headers: VerifyHeaders): PushHeaders | null {
  const result = PushHeadersSchema.safeParse({
    [DEVICE_ID_HEADER]: getHeader(headers, DEVICE_ID_HEADER),
    [SIGNATURE_HEADER]: getHeader(headers, SIGNATURE_HEADER),
    [DELIVERY_ID_HEADER]: getHeader(headers, DELIVERY_ID_HEADER),
  });

  return result.success ? result.data : null;
}

function getHeader(headers: VerifyHeaders, name: string): string | undefined {
  if (hasHeaderGetter(headers)) {
    return headers.get(name) ?? undefined;
  }

  return (headers as Record<string, string | undefined>)[name];
}

function hasHeaderGetter(headers: VerifyHeaders): headers is HeaderGetter {
  return typeof (headers as Partial<HeaderGetter>).get === 'function';
}

function parseSignatureHeader(signatureHeader: string): HmacSignature | null {
  const match = signatureHeaderPattern.exec(signatureHeader);
  if (!match) {
    return null;
  }

  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp)) {
    return null;
  }

  return { timestamp, v1: match[2].toLowerCase() };
}

function isWithinTolerance(signatureTimestamp: number, nowTimestamp: number, toleranceSeconds: number): boolean {
  return Math.abs(nowTimestamp - signatureTimestamp) <= toleranceSeconds;
}

function normalizeSecrets(resolvedSecret: ResolvedDeviceSecret): readonly HmacSecret[] {
  if (!resolvedSecret) {
    return [];
  }

  if (isSecretList(resolvedSecret)) {
    return resolvedSecret;
  }

  return [resolvedSecret];
}

function isSecretList(resolvedSecret: ResolvedDeviceSecret): resolvedSecret is readonly HmacSecret[] {
  return Array.isArray(resolvedSecret);
}

function signatureMatches(rawBody: RawBody, secret: HmacSecret, signature: HmacSignature): boolean {
  const receivedDigest = Buffer.from(signature.v1, 'hex');
  const expectedDigest = Buffer.from(computeSignature(rawBody, secret, signature.timestamp), 'hex');

  if (receivedDigest.length !== expectedDigest.length) {
    return false;
  }

  return timingSafeEqual(receivedDigest, expectedDigest);
}

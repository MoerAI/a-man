/* global fetch */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';

import { sign } from 'hmac';
import { assertNoSecrets } from 'secret-guard';
import { NormalizedMetric, PushBatch } from 'shared-schema';

export interface CliFetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type CliFetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<CliFetchResponseLike>;

export interface LocalCredentialPaths {
  readonly claude?: string;
  readonly codex?: string;
  readonly gemini?: string;
}

export interface LocalDeviceRecord {
  readonly tenantId: string;
  readonly deviceId: string;
  readonly label: string;
  readonly encryptedHmacSecretRef: string;
}

export type CollectAndPushResult =
  | { ok: true; pushed: number; reauthRequired: string[] }
  | { ok: false; error: 'no_metrics' | 'secret_shape_detected' | 'stale_device_secret' | 'ingest_failed'; reauthRequired?: string[] };

export interface CollectAndPushOptions {
  readonly tenantId: string;
  readonly accountId: string;
  readonly device: LocalDeviceRecord;
  readonly configDir?: string;
  readonly ingestBaseUrl: string;
  readonly credentialPaths?: LocalCredentialPaths;
  readonly providerUsageUrls?: Partial<Record<ProviderName, string>>;
  readonly now?: () => number;
  readonly fetchImpl?: CliFetchLike;
}

export interface ActiveApiKeyOptions {
  readonly configDir?: string;
  readonly tenantId: string;
  readonly apiKey: string;
}

export interface EnrollDeviceOptions {
  readonly configDir?: string;
  readonly tenantId: string;
  readonly deviceId: string;
  readonly label: string;
  readonly hmacSecret: string;
}

export interface ResolveDeviceSecretOptions {
  readonly configDir?: string;
  readonly device: LocalDeviceRecord;
}

interface LocalCredential {
  readonly provider: 'claude' | 'codex' | 'gemini';
  readonly token: string;
  readonly reauthRequired: boolean;
}

export type ProviderName = LocalCredential['provider'];

export const PROVIDER_USAGE_URLS: Readonly<Record<ProviderName, string>> = {
  claude: 'https://api.anthropic.com/api/oauth/usage',
  codex: 'https://chatgpt.com/backend-api/codex/usage',
  gemini: 'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
};

const DEFAULT_CONFIG_DIR = join(homedir(), '.a-man');

export async function collectAndPushLocalUsage(options: CollectAndPushOptions): Promise<CollectAndPushResult> {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? defaultFetch;
  const reauthRequired: string[] = [];
  const secret = await resolveLocalDeviceHmacSecret({ configDir: options.configDir, device: options.device });
  const credentials = await readLocalCredentials(options.credentialPaths ?? defaultCredentialPaths(), now);

  for (const credential of credentials) {
    if (credential.reauthRequired) {
      reauthRequired.push(credential.provider);
    }
  }

  if (secret === null) {
    return { ok: false, error: 'stale_device_secret', reauthRequired };
  }

  const metrics: NormalizedMetric[] = [];
  for (const credential of credentials) {
    if (credential.reauthRequired) {
      continue;
    }
    const usageUrls = { ...PROVIDER_USAGE_URLS, ...options.providerUsageUrls };
    const metric = await fetchProviderMetric({
      credential,
      accountId: options.accountId,
      providerUsageUrl: usageUrls[credential.provider],
      fetchImpl,
      now,
    });
    if (metric !== null) {
      metrics.push(metric);
    }
  }

  if (metrics.length === 0) {
    return reauthRequired.length > 0 ? { ok: true, pushed: 0, reauthRequired } : { ok: false, error: 'no_metrics', reauthRequired };
  }

  const batch = PushBatch.parse({
    tenantId: options.tenantId,
    accountId: options.accountId,
    provider: 'local-ai',
    deviceId: options.device.deviceId,
    metrics,
  });

  try {
    assertNoSecrets(batch);
  } catch {
    return { ok: false, error: 'secret_shape_detected' };
  }

  const rawBody = JSON.stringify(batch);
  const response = await fetchImpl(`${trimRightSlash(options.ingestBaseUrl)}/api/ingest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...sign(rawBody, secret, { deviceId: options.device.deviceId }),
    },
    body: rawBody,
  });

  if (!response.ok) {
    return { ok: false, error: 'ingest_failed', reauthRequired };
  }

  return { ok: true, pushed: metrics.length, reauthRequired };
}

export async function writeActiveApiKey(options: ActiveApiKeyOptions): Promise<{ ok: true; configPath: string }> {
  const configDir = resolveConfigDir(options.configDir);
  const configPath = safeChildPath(configDir, 'config.json');
  await mkdir(configDir, { recursive: true });
  const existing = await readJsonObject(configPath);
  const config = {
    ...existing,
    activeTenantId: options.tenantId,
    activeApiKey: options.apiKey,
  };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return { ok: true, configPath };
}

export async function enrollLocalDevice(
  options: EnrollDeviceOptions,
): Promise<{ device: LocalDeviceRecord; secretPath: string }> {
  const configDir = resolveConfigDir(options.configDir);
  const safeDeviceId = sanitizePathSegment(options.deviceId);
  const devicesDir = safeChildPath(configDir, 'devices');
  const secretPath = safeChildPath(devicesDir, `${safeDeviceId}.secret`);
  await mkdir(devicesDir, { recursive: true });
  await writeFile(secretPath, options.hmacSecret, 'utf8');

  const device: LocalDeviceRecord = {
    tenantId: options.tenantId,
    deviceId: options.deviceId,
    label: options.label,
    encryptedHmacSecretRef: `local-device-secret:${safeDeviceId}`,
  };

  const registryPath = safeChildPath(configDir, 'devices.json');
  const existing = await readJsonObject(registryPath);
  const devices = Array.isArray(existing.devices) ? existing.devices.filter(isLocalDeviceRecord) : [];
  const nextDevices = [
    ...devices.filter((candidate) => candidate.tenantId !== device.tenantId || candidate.deviceId !== device.deviceId),
    device,
  ];
  await writeFile(registryPath, `${JSON.stringify({ devices: nextDevices }, null, 2)}\n`, 'utf8');

  return { device, secretPath };
}

export async function resolveLocalDeviceHmacSecret(options: ResolveDeviceSecretOptions): Promise<string | null> {
  const prefix = 'local-device-secret:';
  if (!options.device.encryptedHmacSecretRef.startsWith(prefix)) {
    return null;
  }
  const refName = options.device.encryptedHmacSecretRef.slice(prefix.length);
  if (refName !== sanitizePathSegment(refName)) {
    return null;
  }

  const configDir = resolveConfigDir(options.configDir);
  const secretPath = safeChildPath(safeChildPath(configDir, 'devices'), `${refName}.secret`);
  try {
    return await readFile(secretPath, 'utf8');
  } catch {
    return null;
  }
}

async function readLocalCredentials(paths: LocalCredentialPaths, now: () => number): Promise<LocalCredential[]> {
  const maybeCredentials = await Promise.all([
    readCredential('claude', paths.claude, ['accessToken', 'token'], ['expiresAt', 'expiryDate'], now),
    readCredential('codex', paths.codex, ['sessionToken', 'accessToken', 'token'], ['expiresAt', 'expiryDate'], now),
    readCredential('gemini', paths.gemini, ['access_token', 'accessToken', 'token'], ['expiry_date', 'expiresAt'], now),
  ]);

  return maybeCredentials.filter((credential): credential is LocalCredential => credential !== null);
}

async function readCredential(
  provider: LocalCredential['provider'],
  credentialPath: string | undefined,
  tokenKeys: readonly string[],
  expiryKeys: readonly string[],
  now: () => number,
): Promise<LocalCredential | null> {
  if (credentialPath === undefined) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(credentialPath, 'utf8')) as unknown;
  } catch {
    return null;
  }

  const token = findStringValue(parsed, tokenKeys);
  if (token === undefined) {
    return { provider, token: '', reauthRequired: true };
  }

  const expiresAt = findNumberValue(parsed, expiryKeys);
  return { provider, token, reauthRequired: expiresAt !== undefined && expiresAt <= now() };
}

async function fetchProviderMetric(options: {
  readonly credential: LocalCredential;
  readonly accountId: string;
  readonly providerUsageUrl: string;
  readonly fetchImpl: CliFetchLike;
  readonly now: () => number;
}): Promise<NormalizedMetric | null> {
  const response = await options.fetchImpl(options.providerUsageUrl, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${options.credential.token}`,
      Accept: 'application/json',
    },
  });

  if (response.status === 401 || response.status === 403 || !response.ok) {
    return null;
  }

  const body = await response.json();
  const usage = parseUsageBody(body);
  if (usage === null) {
    return null;
  }

  return NormalizedMetric.parse({
    provider: readProviderOverride(body) ?? options.credential.provider,
    accountId: options.accountId,
    metricType: 'utilization_pct',
    tier: 'undocumented',
    unit: 'percent',
    value: usage.value,
    ...(usage.resetAt !== undefined ? { resetAt: usage.resetAt } : {}),
    lastCheckedAt: new Date(options.now()).toISOString(),
    isStale: false,
    source: 'cli',
    confidence: 'medium',
  });
}

function parseUsageBody(body: unknown): { value: number; resetAt?: string } | null {
  if (!isRecord(body)) {
    return null;
  }
  const used = readNumber(body.used);
  const limit = readNumber(body.limit);
  if (used === undefined || limit === undefined || limit <= 0) {
    return null;
  }
  const value = roundPercent(Math.min(100, (used / limit) * 100));
  const resetAt = typeof body.resetAt === 'string' ? body.resetAt : undefined;
  return resetAt === undefined ? { value } : { value, resetAt };
}

function defaultCredentialPaths(): LocalCredentialPaths {
  const home = homedir();
  return {
    claude: join(home, '.claude', '.credentials.json'),
    codex: join(home, '.codex', 'auth.json'),
    gemini: join(home, '.gemini', 'oauth.json'),
  };
}

async function readJsonObject(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function findStringValue(value: unknown, keys: readonly string[]): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  for (const key of keys) {
    if (typeof value[key] === 'string' && value[key].length > 0) {
      return value[key];
    }
  }
  for (const nested of Object.values(value)) {
    const found = findStringValue(nested, keys);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function findNumberValue(value: unknown, keys: readonly string[]): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  for (const key of keys) {
    const candidate = readNumber(value[key]);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  for (const nested of Object.values(value)) {
    const found = findNumberValue(nested, keys);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function readProviderOverride(body: unknown): string | undefined {
  return isRecord(body) && typeof body.providerOverride === 'string' ? body.providerOverride : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLocalDeviceRecord(value: unknown): value is LocalDeviceRecord {
  return (
    isRecord(value) &&
    typeof value.tenantId === 'string' &&
    typeof value.deviceId === 'string' &&
    typeof value.label === 'string' &&
    typeof value.encryptedHmacSecretRef === 'string'
  );
}

function resolveConfigDir(configDir: string | undefined): string {
  return resolve(configDir ?? DEFAULT_CONFIG_DIR);
}

function safeChildPath(parent: string, child: string): string {
  const parentPath = resolve(parent);
  const childPath = resolve(parentPath, child);
  if (childPath !== parentPath && !childPath.startsWith(`${parentPath}${sep}`)) {
    throw new Error(`Unsafe local CLI path segment: ${basename(child)}`);
  }
  return childPath;
}

function sanitizePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}

function trimRightSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

async function defaultFetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<CliFetchResponseLike> {
  return fetch(url, init);
}

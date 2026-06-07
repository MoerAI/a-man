import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  collectAndPushLocalUsage,
  enrollLocalDevice,
  PROVIDER_USAGE_URLS,
  resolveLocalDeviceHmacSecret,
  writeActiveApiKey,
  type CliFetchLike,
  type ProviderName,
} from './src/index';

const NOW_MS = Date.parse('2026-06-05T12:00:00.000Z');

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value), 'utf8');
}

function okResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

const FIXTURE_USAGE_URLS: Record<ProviderName, string> = {
  claude: 'https://provider-fixture.test/claude/usage',
  codex: 'https://provider-fixture.test/codex/usage',
  gemini: 'https://provider-fixture.test/gemini/usage',
};

describe('apps/cli local collector and ingest flow', () => {
  it('reads local Claude, Codex, and Gemini credentials and pushes sanitized metrics to /api/ingest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'a-man-cli-a-'));
    const configDir = join(root, '.a-man');
    const paths = {
      claude: join(root, '.claude', '.credentials.json'),
      codex: join(root, '.codex', 'auth.json'),
      gemini: join(root, '.gemini', 'oauth.json'),
    };
    await writeJson(paths.claude, { accessToken: 'sk-ant-oat01-local-secret', expiresAt: NOW_MS + 60_000 });
    await writeJson(paths.codex, { sessionToken: 'sess-local-secret', expiresAt: NOW_MS + 60_000 });
    await writeJson(paths.gemini, { access_token: 'ya29.local-secret', expiry_date: NOW_MS + 60_000 });
    const enrolled = await enrollLocalDevice({
      configDir,
      tenantId: 'tenant_a',
      deviceId: 'device_a',
      label: 'Laptop',
      hmacSecret: 'tenant-a-device-secret',
    });

    const calls: Array<{ url: string; body?: string; headers?: Record<string, string> }> = [];
    const fetchImpl: CliFetchLike = async (url, init) => {
      calls.push({ url, body: init?.body, headers: init?.headers });
      if (url === FIXTURE_USAGE_URLS.claude) {
        return okResponse({ used: 30, limit: 60, resetAt: '2026-06-05T18:00:00.000Z' });
      }
      if (url === FIXTURE_USAGE_URLS.codex) {
        return okResponse({ used: 7, limit: 10, resetAt: '2026-06-06T00:00:00.000Z' });
      }
      if (url === FIXTURE_USAGE_URLS.gemini) {
        return okResponse({ used: 250, limit: 1000 });
      }
      return okResponse({ ok: true });
    };

    const result = await collectAndPushLocalUsage({
      tenantId: 'tenant_a',
      accountId: 'acct_a',
      device: enrolled.device,
      configDir,
      ingestBaseUrl: 'https://ingest.example.test',
      providerUsageUrls: FIXTURE_USAGE_URLS,
      credentialPaths: paths,
      now: () => NOW_MS,
      fetchImpl,
    });

    expect(result).toEqual({ ok: true, pushed: 3, reauthRequired: [] });

    // Provider-usage calls must carry Authorization: Bearer headers
    for (const providerUrl of Object.values(FIXTURE_USAGE_URLS)) {
      const providerCall = calls.find((call) => call.url === providerUrl);
      expect(providerCall).toBeDefined();
      expect(providerCall?.headers?.Authorization).toMatch(/^Bearer .+/);
    }

    const ingestCall = calls.find((call) => call.url === 'https://ingest.example.test/api/ingest');
    expect(ingestCall).toBeDefined();
    expect(ingestCall?.headers).toEqual(
      expect.objectContaining({
        'Content-Type': 'application/json',
        'X-Ingest-Device-Id': 'device_a',
      }),
    );
    expect(ingestCall?.headers?.Authorization).toBeUndefined();
    expect(ingestCall?.body).not.toContain('sk-ant-oat01-local-secret');
    expect(ingestCall?.body).not.toContain('sess-local-secret');
    expect(ingestCall?.body).not.toContain('ya29.local-secret');
    expect(JSON.parse(ingestCall?.body ?? '{}')).toMatchObject({
      tenantId: 'tenant_a',
      accountId: 'acct_a',
      provider: 'local-ai',
      deviceId: 'device_a',
      metrics: expect.arrayContaining([
        expect.objectContaining({ provider: 'claude', source: 'cli', value: 50 }),
        expect.objectContaining({ provider: 'codex', source: 'cli', value: 70 }),
        expect.objectContaining({ provider: 'gemini', source: 'cli', value: 25 }),
      ]),
    });
  });

  it('blocks secret-shaped metric payloads before ingest and returns a sanitized error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'a-man-cli-secret-'));
    const configDir = join(root, '.a-man');
    const credentialPath = join(root, '.claude', '.credentials.json');
    await writeJson(credentialPath, { accessToken: 'sk-ant-oat01-real-secret', expiresAt: NOW_MS + 60_000 });
    const enrolled = await enrollLocalDevice({
      configDir,
      tenantId: 'tenant_a',
      deviceId: 'device_a',
      label: 'Laptop',
      hmacSecret: 'tenant-a-device-secret',
    });
    const urls: string[] = [];
    const fetchImpl: CliFetchLike = async (url) => {
      urls.push(url);
      return okResponse({ used: 1, limit: 1, providerOverride: 'sk-ant-leaked-provider' });
    };

    const result = await collectAndPushLocalUsage({
      tenantId: 'tenant_a',
      accountId: 'acct_a',
      device: enrolled.device,
      configDir,
      ingestBaseUrl: 'https://ingest.example.test',
      providerUsageUrls: FIXTURE_USAGE_URLS,
      credentialPaths: { claude: credentialPath },
      now: () => NOW_MS,
      fetchImpl,
    });

    expect(result).toEqual({ ok: false, error: 'secret_shape_detected' });
    expect(urls).not.toContain('https://ingest.example.test/api/ingest');
    expect(JSON.stringify(result)).not.toContain('sk-ant-leaked-provider');
    expect(JSON.stringify(result)).not.toContain('sk-ant-oat01-real-secret');
  });

  it('writes the active API key only to local config and never returns the secret bytes', async () => {
    const configDir = join(await mkdtemp(join(tmpdir(), 'a-man-cli-config-')), '.a-man');

    const result = await writeActiveApiKey({ configDir, tenantId: 'tenant_a', apiKey: 'sk-local-active-key' });
    const config = JSON.parse(await readFile(join(configDir, 'config.json'), 'utf8'));

    expect(result).toEqual({ ok: true, configPath: join(configDir, 'config.json') });
    expect(JSON.stringify(result)).not.toContain('sk-local-active-key');
    expect(config).toMatchObject({ activeTenantId: 'tenant_a', activeApiKey: 'sk-local-active-key' });
  });

  it('enrolls a deterministic tenant-scoped device record and resolves its local HMAC secret', async () => {
    const configDir = join(await mkdtemp(join(tmpdir(), 'a-man-cli-device-')), '.a-man');

    const enrolled = await enrollLocalDevice({
      configDir,
      tenantId: 'tenant_a',
      deviceId: 'device_a',
      label: 'Laptop',
      hmacSecret: 'tenant-a-device-secret',
    });
    const resolved = await resolveLocalDeviceHmacSecret({ configDir, device: enrolled.device });

    expect(enrolled.device).toEqual({
      tenantId: 'tenant_a',
      deviceId: 'device_a',
      label: 'Laptop',
      encryptedHmacSecretRef: 'local-device-secret:device_a',
    });
    expect(enrolled.secretPath).toBe(join(configDir, 'devices', 'device_a.secret'));
    expect(resolved).toBe('tenant-a-device-secret');
  });

  it('reports reauth-required and stale-secret failure matrix without cross-tenant writes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'a-man-cli-failures-'));
    const configDir = join(root, '.a-man');
    const credentialPath = join(root, '.codex', 'auth.json');
    await writeJson(credentialPath, { sessionToken: 'sess-expired-local-secret', expiresAt: NOW_MS - 1 });
    const enrolled = await enrollLocalDevice({
      configDir,
      tenantId: 'tenant_a',
      deviceId: 'device_a',
      label: 'Laptop',
      hmacSecret: 'old-device-secret',
    });
    const staleDevice = { ...enrolled.device, encryptedHmacSecretRef: 'local-device-secret:rotated-device' };
    const urls: string[] = [];

    const result = await collectAndPushLocalUsage({
      tenantId: 'tenant_a',
      accountId: 'acct_belongs_to_other_tenant',
      device: staleDevice,
      configDir,
      ingestBaseUrl: 'https://ingest.example.test',
      credentialPaths: { codex: credentialPath },
      now: () => NOW_MS,
      fetchImpl: async (url) => {
        urls.push(url);
        return okResponse({ used: 1, limit: 2 });
      },
    });

    expect(result).toEqual({ ok: false, error: 'stale_device_secret', reauthRequired: ['codex'] });
    expect(urls).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain('sess-expired-local-secret');
  });

  it('G10 guardrail: Bearer token and raw credentials are NEVER sent to ingestBaseUrl', async () => {
    const ingestBaseUrl = 'https://ingest.example.test';
    const tokens = ['sk-ant-oat01-g10-token', 'sess-g10-token', 'ya29.g10-token'];
    const root = await mkdtemp(join(tmpdir(), 'a-man-cli-g10-'));
    const configDir = join(root, '.a-man');
    const paths = {
      claude: join(root, '.claude', '.credentials.json'),
      codex: join(root, '.codex', 'auth.json'),
      gemini: join(root, '.gemini', 'oauth.json'),
    };
    await writeJson(paths.claude, { accessToken: tokens[0], expiresAt: NOW_MS + 60_000 });
    await writeJson(paths.codex, { sessionToken: tokens[1], expiresAt: NOW_MS + 60_000 });
    await writeJson(paths.gemini, { access_token: tokens[2], expiry_date: NOW_MS + 60_000 });
    const enrolled = await enrollLocalDevice({
      configDir,
      tenantId: 'tenant_a',
      deviceId: 'device_a',
      label: 'Laptop',
      hmacSecret: 'tenant-a-device-secret',
    });

    const calls: Array<{ url: string; body?: string; headers?: Record<string, string> }> = [];
    const fetchImpl: CliFetchLike = async (url, init) => {
      calls.push({ url, body: init?.body, headers: init?.headers });
      if (url.startsWith('https://provider-fixture.test/')) {
        return okResponse({ used: 5, limit: 10 });
      }
      return okResponse({ ok: true });
    };

    await collectAndPushLocalUsage({
      tenantId: 'tenant_a',
      accountId: 'acct_a',
      device: enrolled.device,
      configDir,
      ingestBaseUrl,
      providerUsageUrls: FIXTURE_USAGE_URLS,
      credentialPaths: paths,
      now: () => NOW_MS,
      fetchImpl,
    });

    // Scan ALL requests whose URL starts with ingestBaseUrl
    const ingestCalls = calls.filter((c) => c.url.startsWith(ingestBaseUrl));
    expect(ingestCalls.length).toBeGreaterThan(0); // at least the /api/ingest POST

    for (const call of ingestCalls) {
      // No Authorization header on any ingest-bound request
      expect(call.headers?.Authorization).toBeUndefined();

      // No raw token string in body or any header value
      const headerValues = Object.values(call.headers ?? {}).join(' ');
      for (const token of tokens) {
        expect(call.body ?? '').not.toContain(token);
        expect(headerValues).not.toContain(token);
      }
    }

    // Provider-usage calls MUST carry Authorization: Bearer (sent only to provider URLs)
    const providerCalls = calls.filter((c) => c.url.startsWith('https://provider-fixture.test/'));
    expect(providerCalls).toHaveLength(3);
    for (const call of providerCalls) {
      expect(call.headers?.Authorization).toMatch(/^Bearer .+/);
    }

    // Verify default PROVIDER_USAGE_URLS point to real provider hosts, not ingestBaseUrl
    for (const url of Object.values(PROVIDER_USAGE_URLS)) {
      expect(url).not.toContain('ingest');
      expect(url.startsWith('https://api.anthropic.com/') || url.startsWith('https://chatgpt.com/') || url.startsWith('https://cloudcode-pa.googleapis.com/')).toBe(true);
    }
  });
});

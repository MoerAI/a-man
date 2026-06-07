import { describe, expect, it } from 'vitest';

import { createVault } from '../../crypto/src/vault';
import { createMemoryTenantStore, withTenant } from 'db';
import { sign } from 'hmac';

import {
  createAuth,
  createDeviceTokenService,
  requireTenant,
  resolveTenantFromSession,
  UnauthorizedError,
} from './index';

const testVault = () =>
  createVault({
    primaryKeyId: 'test-key',
    keys: {
      'test-key': '0123456789abcdef0123456789abcdef',
    },
  });

describe('auth tenant resolution', () => {
  it('maps activeOrganizationId from a Better Auth session to tenantId', async () => {
    const tenant = await resolveTenantFromSession({
      user: { id: 'user_1', email: 'a@example.com' },
      session: { activeOrganizationId: 'org_123' },
    });

    expect(tenant).toEqual({ tenantId: 'org_123', userId: 'user_1' });
  });

  it('configures Better Auth with organization and TOTP-capable two factor plugins', () => {
    const auth = createAuth({
      drizzleDb: {},
      secret: '0123456789abcdef0123456789abcdef',
      baseURL: 'http://localhost:3000',
    });

    expect(auth).toHaveProperty('api');
  });
});

describe('device enrollment and verification', () => {
  it('exchanges a one-time pairing code for a tenant/device-bound secret', async () => {
    const store = createMemoryTenantStore();
    const tenantId = 'tenant_a';
    await withTenant(store, tenantId).tenants.upsert({ tenantId, label: 'Tenant A' });
    const service = createDeviceTokenService({ store, vault: testVault() });

    const pairing = await service.createPairingCode({ tenantId, deviceId: 'device_1', label: 'CLI laptop' });
    const issued = await service.exchangePairingCode({ tenantId, deviceId: 'device_1', code: pairing.code });
    const replay = service.exchangePairingCode({ tenantId, deviceId: 'device_1', code: pairing.code });

    await expect(replay).rejects.toThrow('Pairing code is invalid or expired');
    expect(issued).toMatchObject({ tenantId, deviceId: 'device_1' });
    expect(issued.secret).toMatch(/^dsec_/);
    await expect(withTenant(store, tenantId).devices.get('device_1')).resolves.toMatchObject({
      tenantId,
      deviceId: 'device_1',
      label: 'CLI laptop',
    });
  });

  it('issues a device secret and verifies valid or invalid device tokens', async () => {
    const store = createMemoryTenantStore();
    const tenantId = 'tenant_a';
    const deviceId = 'device_1';
    await withTenant(store, tenantId).tenants.upsert({ tenantId, label: 'Tenant A' });
    const service = createDeviceTokenService({ store, vault: testVault() });

    const issued = await service.issueDeviceSecret({ tenantId, deviceId, label: 'Ingest bridge' });
    const rawBody = JSON.stringify({ value: 42 });
    const headers = sign(rawBody, issued.secret, {
      deviceId,
      deliveryId: '00000000-0000-4000-8000-000000000001',
      timestamp: 1_700_000_000,
    });

    await expect(
      service.verifyDeviceToken({ tenantId, rawBody, headers, now: () => 1_700_000_000 }),
    ).resolves.toBe(true);
    await expect(
      service.verifyDeviceToken({ tenantId: 'tenant_b', rawBody, headers, now: () => 1_700_000_000 }),
    ).resolves.toBe(false);
    await expect(
      service.verifyDeviceToken({ tenantId, rawBody: JSON.stringify({ value: 43 }), headers, now: () => 1_700_000_000 }),
    ).resolves.toBe(false);
  });
});

describe('server tenant re-validation', () => {
  it('rejects spoofed middleware headers when no real Better Auth session exists', async () => {
    const auth = {
      api: {
        getSession: async () => null,
      },
    };
    const headers = new globalThis.Headers({
      'x-middleware-subrequest': 'middleware:middleware:middleware',
      'x-tenant-id': 'tenant_spoofed',
    });

    await expect(requireTenant({ auth, headers })).rejects.toBeInstanceOf(UnauthorizedError);
  });
});

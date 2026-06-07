import { describe, it, expect } from 'vitest';
import {
  createConsentGate,
  createMemoryConsentStore,
  type ConsentStore,
} from './consent';

describe('createConsentGate', () => {
  const tenantId = 'tenant-1';
  const provider = 'claude-oauth';

  describe('check()', () => {
    it('no record -> allowed false, reason consent_required', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('consent_required');
    });

    it('after grant -> allowed true', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(true);
      expect(result.reason).toBeUndefined();
    });

    it('after revoke -> allowed false, reason consent_revoked', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      await gate.revoke(tenantId, provider);
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('consent_revoked');
    });

    it('version mismatch when requiredVersion set and grant has different version', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store, { requiredVersion: 'v2' });

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('consent_version_mismatch');
    });

    it('version match when requiredVersion matches grant version', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store, { requiredVersion: 'v2' });

      await gate.grant(tenantId, provider, { consentVersion: 'v2' });
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(true);
    });

    it('latest record wins: grant then revoke then grant again -> allowed', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      await gate.revoke(tenantId, provider);
      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(true);
    });

    it('isolates by tenantId', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant('tenant-a', provider, { consentVersion: 'v1' });
      const result = await gate.check('tenant-b', provider);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('consent_required');
    });

    it('isolates by provider', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, 'claude-oauth', { consentVersion: 'v1' });
      const result = await gate.check(tenantId, 'chatgpt-scrape');
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('consent_required');
    });
  });

  describe('requireConsent()', () => {
    it('throws when no consent record exists', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await expect(gate.requireConsent(tenantId, provider)).rejects.toThrow(
        `consent required for ${provider}`,
      );
    });

    it('resolves when grant exists', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      await expect(gate.requireConsent(tenantId, provider)).resolves.toBeUndefined();
    });

    it('throws with consent_revoked message after revoke', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      await gate.revoke(tenantId, provider);
      await expect(gate.requireConsent(tenantId, provider)).rejects.toThrow(
        'consent revoked',
      );
    });

    it('throws with version mismatch message', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store, { requiredVersion: 'v2' });

      await gate.grant(tenantId, provider, { consentVersion: 'v1' });
      await expect(gate.requireConsent(tenantId, provider)).rejects.toThrow(
        'consent version mismatch',
      );
    });

    it('error messages contain NO secrets (no tenantId, no credentials)', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      try {
        await gate.requireConsent('secret-tenant-xyz', 'claude-oauth');
      } catch (err: unknown) {
        const message = (err as Error).message;
        expect(message).not.toContain('secret-tenant-xyz');
        expect(message).toContain('claude-oauth');
      }
    });
  });

  describe('grant() options', () => {
    it('uses default consentVersion and current Date when opts omitted', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      await gate.grant(tenantId, provider);
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(true);
    });

    it('uses provided at date', async () => {
      const store = createMemoryConsentStore();
      const gate = createConsentGate(store);

      const at = new Date('2026-01-01T00:00:00Z');
      await gate.grant(tenantId, provider, { consentVersion: 'v1', at });
      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(true);
    });
  });

  describe('injectable ConsentStore', () => {
    it('works with a custom store implementation', async () => {
      const records: Array<{
        tenantId: string;
        provider: string;
        action: 'grant' | 'revoke';
        consentVersion: string;
        grantedAt: Date;
      }> = [];

      const customStore: ConsentStore = {
        async latest(tid: string, prov: string) {
          const matching = records.filter(
            (r) => r.tenantId === tid && r.provider === prov,
          );
          return matching.length > 0
            ? matching[matching.length - 1] ?? null
            : null;
        },
        async insert(record) {
          records.push(record);
        },
      };

      const gate = createConsentGate(customStore);
      await gate.grant(tenantId, provider, { consentVersion: 'v1' });

      expect(records).toHaveLength(1);
      expect(records[0]?.action).toBe('grant');

      const result = await gate.check(tenantId, provider);
      expect(result.allowed).toBe(true);
    });
  });
});

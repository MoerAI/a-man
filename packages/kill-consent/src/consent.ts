/** A consent record as stored/retrieved from the consent store. */
export interface ConsentRecord {
  readonly tenantId: string;
  readonly provider: string;
  readonly action: 'grant' | 'revoke';
  readonly consentVersion: string;
  readonly grantedAt: Date;
}

/** Injectable store seam for consent records (DB-backed in production). */
export interface ConsentStore {
  latest(tenantId: string, provider: string): Promise<ConsentRecord | null>;
  insert(record: {
    tenantId: string;
    provider: string;
    action: 'grant' | 'revoke';
    consentVersion: string;
    grantedAt: Date;
  }): Promise<void>;
}

/** Result of a consent check. */
export interface ConsentCheckResult {
  readonly allowed: boolean;
  readonly reason?:
    | 'consent_required'
    | 'consent_revoked'
    | 'consent_version_mismatch';
}

/** Options for granting consent. */
export interface GrantOptions {
  readonly consentVersion?: string;
  readonly at?: Date;
}

/** Options for revoking consent. */
export interface RevokeOptions {
  readonly at?: Date;
}

/** Options for the consent gate factory. */
export interface ConsentGateOptions {
  readonly requiredVersion?: string;
}

/** Public consent gate API. */
export interface ConsentGate {
  grant(
    tenantId: string,
    provider: string,
    opts?: GrantOptions,
  ): Promise<void>;
  revoke(
    tenantId: string,
    provider: string,
    opts?: RevokeOptions,
  ): Promise<void>;
  check(tenantId: string, provider: string): Promise<ConsentCheckResult>;
  requireConsent(tenantId: string, provider: string): Promise<void>;
}

const DEFAULT_CONSENT_VERSION = 'v1';

/** Create an in-memory consent store for tests and default usage. */
export function createMemoryConsentStore(): ConsentStore {
  const records: ConsentRecord[] = [];

  return {
    async latest(
      tenantId: string,
      provider: string,
    ): Promise<ConsentRecord | null> {
      for (let i = records.length - 1; i >= 0; i--) {
        const record = records[i];
        if (
          record !== undefined &&
          record.tenantId === tenantId &&
          record.provider === provider
        ) {
          return record;
        }
      }
      return null;
    },

    async insert(record: {
      tenantId: string;
      provider: string;
      action: 'grant' | 'revoke';
      consentVersion: string;
      grantedAt: Date;
    }): Promise<void> {
      records.push(record);
    },
  };
}

/** Create a consent gate backed by the given store. */
export function createConsentGate(
  store: ConsentStore,
  opts?: ConsentGateOptions,
): ConsentGate {
  const requiredVersion = opts?.requiredVersion;

  return {
    async grant(
      tenantId: string,
      provider: string,
      grantOpts?: GrantOptions,
    ): Promise<void> {
      await store.insert({
        tenantId,
        provider,
        action: 'grant',
        consentVersion: grantOpts?.consentVersion ?? DEFAULT_CONSENT_VERSION,
        grantedAt: grantOpts?.at ?? new Date(),
      });
    },

    async revoke(
      tenantId: string,
      provider: string,
      revokeOpts?: RevokeOptions,
    ): Promise<void> {
      await store.insert({
        tenantId,
        provider,
        action: 'revoke',
        consentVersion: '',
        grantedAt: revokeOpts?.at ?? new Date(),
      });
    },

    async check(
      tenantId: string,
      provider: string,
    ): Promise<ConsentCheckResult> {
      const record = await store.latest(tenantId, provider);

      if (record === null) {
        return { allowed: false, reason: 'consent_required' };
      }

      if (record.action === 'revoke') {
        return { allowed: false, reason: 'consent_revoked' };
      }

      if (
        requiredVersion !== undefined &&
        record.consentVersion !== requiredVersion
      ) {
        return { allowed: false, reason: 'consent_version_mismatch' };
      }

      return { allowed: true };
    },

    async requireConsent(
      tenantId: string,
      provider: string,
    ): Promise<void> {
      const result = await this.check(tenantId, provider);
      if (result.allowed) {
        return;
      }

      switch (result.reason) {
        case 'consent_required':
          throw new Error(`consent required for ${provider}`);
        case 'consent_revoked':
          throw new Error('consent revoked');
        case 'consent_version_mismatch':
          throw new Error('consent version mismatch');
      }
    },
  };
}

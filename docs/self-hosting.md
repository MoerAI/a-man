# Self-Hosting Guide

This project is designed to be self-hosted. The operator runs their own instance — there is no shared multi-tenant SaaS.

## Prerequisites

- Docker and Docker Compose (for PostgreSQL)
- Node.js >= 20.0.0
- pnpm >= 9.0.0

## PostgreSQL Setup

Run a local Postgres instance:

```bash
docker run -d \
  --name dashboard-postgres \
  -e POSTGRES_USER=dashboard \
  -e POSTGRES_PASSWORD=dashboard \
  -e POSTGRES_DB=dashboard \
  -p 5432:5432 \
  postgres:16-alpine
```

Or use Docker Compose:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: dashboard
      POSTGRES_PASSWORD: dashboard
      POSTGRES_DB: dashboard
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data

volumes:
  pgdata:
```

## Environment Variables

### apps/web

| Variable | Required | Sensitive | Description |
|---|---|---|---|
| `WEB_CRON_SECRET` | Yes | **Sensitive** | Secret token for authenticating cron-triggered poll requests. Must be a long random string. |

### packages/db (Drizzle)

| Variable | Required | Sensitive | Description |
|---|---|---|---|
| `DATABASE_URL` | Yes | **Sensitive** | PostgreSQL connection string. Default: `postgres://dashboard:dashboard@localhost:5432/dashboard` |

### Vault / Master Encryption Key

The `packages/crypto` vault encrypts all sensitive data at rest (BYO API keys, per-device HMAC secrets). It uses AES-256-GCM with HKDF-derived per-tenant keys.

You must provide at least one master key (minimum 32 bytes). The vault is configured programmatically via `createVault()`:

```typescript
import { createVault } from 'crypto';

const vault = createVault({
  primaryKeyId: 'key-2026',
  keys: {
    'key-2026': 'base64:<YOUR_BASE64_ENCODED_32_BYTE_KEY>',
  },
});
```

To generate a master key:

```bash
node -e "console.log('base64:' + require('crypto').randomBytes(32).toString('base64'))"
```

**Store this key outside the codebase.** Use a managed secret store (e.g., environment variable injected at deploy time, Doppler, Vault, AWS Secrets Manager). The key never appears in the database — only the encrypted ciphertext envelopes (`enc:v2:<keyId>:<base64-payload>`) are stored.

Key rotation is supported via `fallbackKeyIds`: add a new primary key and list the old key as a fallback. Existing ciphertexts will be decrypted using the fallback key; new encryptions use the primary.

## Running Migrations

The database schema is managed by Drizzle. Generated SQL lives in `packages/db/drizzle/`.

```bash
# Set the database URL
export DATABASE_URL="postgres://dashboard:dashboard@localhost:5432/dashboard"

# Run migrations (from repo root)
pnpm --filter db drizzle-kit push
```

The migration file `packages/db/drizzle/0000_stiff_hammerhead.sql` creates all tables: `tenants`, `accounts`, `encrypted_credentials`, `usage_snapshots`, `devices`, `consent_ledger`, `ingestion_nonces`.

## Ingestion HMAC Per-Device Secret

The ingestion API authenticates push requests from extensions/CLI using HMAC-SHA256 signatures. Each device gets its own secret, which is encrypted in the database.

### How It Works

1. **Device enrollment**: A device is registered via the `createDeviceTokenService` in `packages/auth/src/device-token.ts`. The service generates a random secret (`dsec_<base64url>`), encrypts it with the vault (tenant-scoped), and stores the encrypted reference in the `devices.encrypted_hmac_secret_ref` column.

2. **Pairing flow**: Devices can be enrolled via a time-limited pairing code (`pair_<base64url>`, 5-minute TTL by default). The pairing code is exchanged for a device secret.

3. **Push authentication**: When a device pushes metrics, the ingestion API (`apps/ingestion-api/src/ingest.ts`):
   - Reads the `X-Ingest-Device-Id` header to identify the device
   - Looks up the device's `encryptedHmacSecretRef` from the database
   - Decrypts the HMAC secret using the vault
   - Verifies the `X-Ingest-Signature` header (format: `t=<unix-timestamp>,v1=<hex-signature>`)
   - Checks timestamp freshness (configurable window, prevents replay with stale signatures)
   - Records the `X-Ingest-Delivery-Id` in the `ingestion_nonces` table for replay detection

4. **Secret-guard gate**: Before writing metrics, the ingestion API runs `assertNoSecrets()` from `secret-guard` on the payload body, rejecting any request that contains secret-shaped values (API keys, tokens, cookies). This is a fail-closed egress gate — if a collector accidentally includes raw credentials in the push body, the server returns HTTP 422.

### Headers

| Header | Description |
|---|---|
| `X-Ingest-Device-Id` | Device identifier (matches `devices.device_id` in the database) |
| `X-Ingest-Signature` | HMAC-SHA256 signature: `t=<unix>,v1=<hex>`. Canonical input: `<timestamp>.<rawBody>` |
| `X-Ingest-Delivery-Id` | UUID for replay detection (stored in `ingestion_nonces`) |

## Data Rights

The server implements tenant-scoped data rights (`apps/web/src/server/data-rights.ts`):

- **Delete**: `deleteTenantData` purges all rows for a tenant (hard delete — accounts, credentials, snapshots, devices, consent, nonces).
- **Export**: `exportTenantData` returns JSON with accounts and snapshots only (no credentials, no device secrets). Runs `assertNoSecrets()` as an egress gate before returning.
- **Revoke**: `revokeAccount` removes a single account plus its credentials and snapshots (fail-closed ownership check).

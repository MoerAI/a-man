# Gemini / GCP Setup

The Gemini adapter (`packages/adapters/gemini`) is the only adapter that requires GCP setup. It reads quota and usage metrics from the official Google Cloud Monitoring and Cloud Quotas APIs — it does not call the Gemini inference endpoint for quota measurement.

## Authentication Methods

The adapter supports two authentication methods:

### 1. Service Account (Recommended for Self-Hosting)

A GCP service account is the simplest path for self-hosted deployments.

#### Create the Service Account

1. Go to [Google Cloud Console > IAM & Admin > Service Accounts](https://console.cloud.google.com/iam-admin/service-accounts)
2. Click **Create Service Account**
3. Name: `ai-dashboard-monitor` (or any name)
4. Click **Create and Continue**

#### Assign IAM Roles

The service account needs exactly two roles:

| Role | Why |
|---|---|
| **Service Usage Consumer** | Required to read quota metrics from the Cloud Monitoring API (`serviceruntime.googleapis.com/quota/rate/net_usage`, `serviceruntime.googleapis.com/quota/allocation/usage`) |
| **Monitoring Viewer** | Required to list time series from the Cloud Monitoring API (`monitoring.googleapis.com/v3/projects/*/timeSeries`) |

Assign both roles on the **Grant this service account access to project** step.

#### Generate a Key

1. Click on the created service account
2. Go to the **Keys** tab
3. Click **Add Key > Create new key > JSON**
4. Download the JSON file

**Store the service account JSON securely.** The adapter stores it encrypted (server-side, per the vault encryption model described in [self-hosting.md](./self-hosting.md)). The private key bytes are used only to sign an OAuth JWT assertion at token-refresh time and are never logged or persisted on the adapter instance.

The JSON is stored as an encrypted credential with the key pattern `gemini:<accountId>:service_account_json`.

### 2. OAuth Refresh Token

For environments where a service account is not practical, the adapter also supports a stored Google OAuth refresh token.

#### OAuth Consent Screen

1. Go to [Google Cloud Console > APIs & Services > OAuth consent screen](https://console.cloud.google.com/apis/credentials/consent)
2. Choose **External** (or Internal if using Workspace)
3. Fill in the required fields (app name, support email)
4. Add scopes: `https://www.googleapis.com/auth/cloud-platform`
5. Add your email as a test user (if external + testing)

#### Create OAuth Client

1. Go to [APIs & Services > Credentials](https://console.cloud.google.com/apis/credentials)
2. Click **Create Credentials > OAuth client ID**
3. Application type: **Web application**
4. Authorized redirect URIs: your dashboard's callback URL
5. Note the **Client ID** and **Client Secret**

#### Obtain a Refresh Token

Use the OAuth playground or your app's auth flow to obtain a refresh token with the `cloud-platform` scope.

#### Credential Storage

The three OAuth values are stored as encrypted credentials (server-side, AES-256-GCM vault):

| Credential Key Pattern | Value |
|---|---|
| `gemini:<accountId>:oauth_refresh_token` | The OAuth refresh token |
| `gemini:<accountId>:oauth_client_id` | The OAuth client ID |
| `gemini:<accountId>:oauth_client_secret` | The OAuth client secret |

This is a carve-out (C4): the Gemini adapter is the only adapter that stores an OAuth refresh token server-side, because GCP quota monitoring requires server-to-server authentication. The token is first-party (the user's own GCP project) and is encrypted at rest with tenant-scoped keys.

## What the Adapter Reads

The adapter queries two GCP APIs:

1. **Cloud Monitoring API** (`monitoring.googleapis.com/v3/projects/<projectId>/timeSeries`)
   - `serviceruntime.googleapis.com/quota/rate/net_usage` — RPM, TPM usage
   - `serviceruntime.googleapis.com/quota/allocation/usage` — RPD allocation usage

2. **Cloud Quotas API** (`cloudquotas.googleapis.com/v1/projects/<projectId>/locations/global/services/generativelanguage.googleapis.com/quotaInfos`)
   - Quota limits for RPM, TPM, RPD (used to compute remaining quota)

The adapter normalizes these into `NormalizedMetric` rows with `provider: 'gemini'`, `tier: 'official'`, `source: 'server'`.

## Token Lifecycle

- Access tokens are cached and reused until 60 seconds before expiry
- Expired tokens trigger one forced refresh and one retry
- Refresh failure fails closed: returns stale last-good metrics and logs a re-auth-required signal
- 429 responses pass `Retry-After` to the poll-governor; the adapter adds no jitter of its own

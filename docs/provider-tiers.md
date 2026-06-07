# Provider Tiers & Consent

Every data source in this project is classified into a trust tier. Risky (undocumented/disallowed) collectors are user-initiated, consent-gated, and kill-switchable. The project does not present ToS-violating scraping as the default or recommended path.

## Tier Definitions

| Tier | Meaning |
|---|---|
| **official** | Uses documented, supported APIs with the provider's published rate limits and terms |
| **undocumented** | Uses internal endpoints that the provider's own UI calls; not officially supported; may break without notice |
| **disallowed** | DOM scraping or other techniques that likely violate provider ToS; used only as a last-resort fallback |

## Provider Tier Matrix

| Provider | Component | Tier | Runtime | Data Source | ToS Note | Kill Switch Key |
|---|---|---|---|---|---|---|
| OpenAI (API) | `adapter-openai` | official | server | `x-ratelimit-*` headers + optional Admin `/v1/usage` | Documented API, rate-limit headers are standard | `adapter.openai.disabled` |
| Anthropic (API) | `adapter-anthropic` | official | server | `anthropic-ratelimit-*` headers + optional `usage_report` | Documented API, rate-limit headers are standard | `adapter.anthropic.disabled` |
| Gemini (API) | `adapter-gemini` | official | server | GCP Cloud Monitoring + Cloud Quotas APIs | Official GCP APIs; requires Service Usage Consumer + Monitoring Viewer IAM roles | `adapter.gemini.disabled` |
| KiMi (API) | `adapter-kimi` | official | server | `GET /v1/users/me/balance` (Moonshot) | Documented balance endpoint | `adapter.kimi.disabled` |
| GLM (API) | `adapter-glm` | undocumented | server | `GET /api/monitor/usage/quota/limit` (Zhipu) | Undocumented internal endpoint; unstable; 3-strike auto-disable | `adapter.glm.disabled` |
| Claude (web) | `collector-claude-web` | undocumented | extension | `GET claude.ai/api/organizations/usage` (session cookie) | Undocumented; same endpoint the claude.ai settings page uses | N/A (extension-side) |
| Claude (CLI) | `collector-claude` | undocumented | cli | `GET api.anthropic.com/api/oauth/usage` (local OAuth token) | Undocumented; reads local `~/.claude/.credentials.json` | N/A (CLI-side) |
| ChatGPT/Codex (web) | `collector-chatgpt-web` | undocumented | extension | `GET chatgpt.com/backend-api/accounts/usage` + `/codex/usage` (session cookie) | **Best-effort. Undocumented; no official API for ChatGPT Plus/Pro message caps. May break at any time. ToS-sensitive.** | N/A (extension-side) |
| ChatGPT (DOM scrape) | `collector-chatgpt-scrape` | disallowed | extension | DOM extraction from chatgpt.com settings page | **Likely violates OpenAI ToS. Fallback only — used when JSON endpoints fail.** | N/A (extension-side) |

## Kill Switch

Every adapter and collector is kill-switchable:

- **Server adapters**: The `KillSwitchRegistry` (`packages/kill-consent`) auto-trips after 3 consecutive failures (configurable `failureThreshold`). The `onTrip` callback fires once. Manual `disable(key)` and `enable(key)` are available. A `KillSwitchOverride` seam supports DB-backed overrides.
- **Extension collectors**: Collection is skippable per-provider. The extension's sweep loop respects per-collector disable flags.
- **Health surface**: `packages/observability` tracks consecutive failures, drift events, and kill-switch status per collector key via the `HealthRegistry`.

## Consent Gate

The consent ledger (`packages/kill-consent/src/consent.ts`) enforces per-tenant, per-provider consent before any risky collection runs:

- `grant(tenantId, provider)` — Records consent with a version string
- `revoke(tenantId, provider)` — Records revocation
- `check(tenantId, provider)` — Returns `{allowed: true}` or `{allowed: false, reason}` where reason is `consent_required`, `consent_revoked`, or `consent_version_mismatch`
- `requireConsent(tenantId, provider)` — Throws if consent check fails (error messages are sanitized — no tenantId or credentials in the error)

Consent records are stored in the `consent_ledger` database table with `action`, `actorId`, and `provenance` (JSONB).

## Per-Provider Consent Statements

Users must acknowledge the following statements before enabling risky collectors:

### Claude Web Session Collector (undocumented)

> **I understand that** the Claude web session collector reads my subscription usage from `claude.ai/api/organizations/usage` using my active browser session cookie. This is an undocumented internal API endpoint — not an officially supported Anthropic API. It may stop working at any time if Anthropic changes their internal endpoints. Only derived usage numbers (utilization percentages, reset timestamps) are sent to the dashboard server; my session cookie never leaves my browser. I can disable this collector at any time.

### Claude CLI OAuth Collector (undocumented)

> **I understand that** the Claude CLI collector reads my local OAuth token from `~/.claude/.credentials.json` and calls `api.anthropic.com/api/oauth/usage` to fetch subscription usage. This is an undocumented endpoint used by Claude Code. It may stop working without notice. Only derived usage metrics are pushed to the server; my OAuth token stays on my local machine. I can disable this collector at any time.

### ChatGPT/Codex Web Session Collector (undocumented)

> **I understand that** the ChatGPT web session collector reads my subscription usage from `chatgpt.com/backend-api/accounts/usage` and `/codex/usage` using my active browser session cookie. **There is no official OpenAI API for ChatGPT Plus/Pro message caps.** This is best-effort, undocumented, and may break at any time. This data collection may be sensitive under OpenAI's Terms of Service. Only derived usage numbers are sent to the dashboard server; my session cookie never leaves my browser. I can disable this collector at any time, and the kill switch will auto-disable on repeated failures.

### ChatGPT DOM Scrape Fallback (disallowed)

> **I understand that** the ChatGPT DOM scraper extracts usage information directly from the rendered HTML of the chatgpt.com settings page. **This likely violates OpenAI's Terms of Service.** It is a last-resort fallback used only when the JSON endpoints above have failed. The data extracted is low-confidence and fragile. I accept the risk of account consequences. I can disable this fallback at any time.

### GLM / Zhipu Adapter (undocumented)

> **I understand that** the GLM adapter reads quota information from an undocumented Zhipu internal endpoint (`/api/monitor/usage/quota/limit`). This endpoint is unstable and may change without notice. The adapter will auto-disable after 3 consecutive failures (3-strike rule). My BYO API key is encrypted at rest and used only for authentication.

## Undocumented Endpoints — Expectations

Undocumented endpoints may break at any time. The project's stance:

1. **User-initiated**: No risky collector runs without explicit user action and consent
2. **Consent-gated**: The consent ledger must record a grant before collection starts
3. **Kill-switchable**: Every collector/adapter can be disabled manually or auto-trips on repeated failures
4. **Drift-firewalled**: Schema changes are detected via Zod validation; on drift, the collector returns stale last-good metrics and emits a drift event — it never throws or crashes
5. **Honest confidence**: Metrics from undocumented sources carry `confidence: 'medium'` or `'low'`; official sources carry `confidence: 'high'`

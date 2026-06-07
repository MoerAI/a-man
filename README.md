# AI Account Dashboard

Multi-tenant AI subscription usage dashboard with auth switching. Monitor usage across many accounts of many providers (Claude Max, GPT Plus/Pro, Gemini, KiMi, GLM) in one self-hostable dashboard, plus quick account/auth switching.

**Primary purpose**: Auth-connected subscription usage monitoring (5h/7d/weekly remaining, reset windows).
**Secondary purpose**: Official API-key usage tracking (rate limits, balances, quotas).

## Hybrid Trust Model

The server never sees your raw session cookies or OAuth tokens. Collection happens entirely on the client side (browser extension + local CLI). The server stores only:

- BYO API keys (encrypted with AES-256-GCM, tenant-scoped HKDF-derived keys)
- HMAC-signed derived usage snapshots (numbers only)

```
┌─────────────────────────────────────────────────────────────┐
│                        USER DEVICES                         │
│                                                             │
│  ┌─────────────────┐           ┌──────────────────────┐    │
│  │ Browser Extension│           │     CLI Agent         │    │
│  │ (Chrome MV3)     │           │ (collector-claude)    │    │
│  │                  │           │                       │    │
│  │ collector-claude  │           │ Reads local OAuth     │    │
│  │   -web (session) │           │ token from            │    │
│  │ collector-chatgpt │           │ ~/.claude/.credentials│    │
│  │   -web (session) │           │   .json               │    │
│  │ collector-chatgpt │           └───────────┬───────────┘    │
│  │   -scrape (DOM   │                       │               │
│  │    fallback only) │                       │               │
│  └────────┬──────────┘                       │               │
│           │                                  │               │
│           │  Raw cookies/tokens              │               │
│           │  NEVER leave the device          │               │
│           │                                  │               │
│           ▼                                  ▼               │
│  ┌──────────────────────────────────────────────────┐       │
│  │         HMAC-Signed Push (derived numbers only)   │       │
│  │  X-Ingest-Device-Id + X-Ingest-Signature          │       │
│  │  X-Ingest-Delivery-Id (replay protection)         │       │
│  │  secret-guard blocks any secret-shaped bytes       │       │
│  └──────────────────────┬───────────────────────────┘       │
└─────────────────────────┼───────────────────────────────────┘
                          │
            ══════════════╪══════════ TRUST BOUNDARY ══════════
                          │
┌─────────────────────────┼───────────────────────────────────┐
│                SERVER   ▼                                    │
│                                                             │
│  ┌──────────────────────────────────────────────────┐       │
│  │              Ingestion API                        │       │
│  │  HMAC verify (per-device secret, encrypted)       │       │
│  │  Replay detection (nonce table)                   │       │
│  │  secret-guard egress gate                         │       │
│  └──────────────────────┬───────────────────────────┘       │
│                         │                                    │
│                         ▼                                    │
│  ┌──────────────────────────────────────────────────┐       │
│  │           Usage Snapshots (Postgres)              │       │
│  │  Derived numbers only — no cookies, no tokens     │       │
│  └──────────────────────────────────────────────────┘       │
│                                                             │
│  ┌──────────────────────────────────────────────────┐       │
│  │         Server-Side Adapters (BYO API Keys)       │       │
│  │  OpenAI · Anthropic · Gemini · KiMi · GLM         │       │
│  │  Keys encrypted with AES-256-GCM vault            │       │
│  │  Poll-governed, kill-switchable, drift-firewalled  │       │
│  └──────────────────────────────────────────────────┘       │
│                                                             │
│  ┌──────────────────────────────────────────────────┐       │
│  │                 Dashboard (Next.js)               │       │
│  │  Better Auth + organization plugin (multi-tenant)  │       │
│  │  Usage-first: subscription utilization primary      │       │
│  │  API-key usage secondary (collapsed by default)     │       │
│  └──────────────────────────────────────────────────┘       │
└─────────────────────────────────────────────────────────────┘
```

A dependency-cruiser boundary test enforces that extension-only collectors cannot be imported into server/adapter/core code.

## Capability Matrix

| Capability | Status | Notes |
|---|---|---|
| Claude subscription usage (5h/7d windows) | Best-effort | Undocumented `claude.ai/api/organizations/usage` endpoint; may break without notice |
| ChatGPT Plus/Pro message caps | **Best-effort** | **No official API.** Undocumented `chatgpt.com/backend-api/` endpoints. Fragile. ToS-sensitive — user-initiated, consent-gated, kill-switchable |
| ChatGPT DOM fallback | Best-effort | Disallowed tier; last-resort when JSON endpoints fail. Even more fragile |
| Claude CLI OAuth usage | Best-effort | Undocumented `/api/oauth/usage`; reads local `~/.claude/.credentials.json` |
| OpenAI API usage (rate limits) | Stable | Official `x-ratelimit-*` headers + optional Admin API |
| Anthropic API usage (rate limits) | Stable | Official `anthropic-ratelimit-*` headers + optional usage_report |
| Gemini/GCP quota monitoring | Stable | Official Cloud Monitoring + Cloud Quotas APIs |
| KiMi balance | Stable | Official Moonshot balance endpoint |
| GLM quota | Best-effort | Undocumented Zhipu endpoint; 3-strike auto-disable |
| Multi-account cookie swap | Best-effort | Extension-only; restores original session in `finally` block |
| Tenant data deletion/export | Automated | Hard delete + GDPR-style export with secret-guard egress gate |
| Kill switch per provider | Automated | 3-failure auto-trip + manual disable + DB override seam |
| Consent ledger | Automated | Grant/revoke/version-check per tenant+provider |
| Alerting/notifications | Not implemented | Explicitly out of scope for v1 |
| Historical time-series charts | Not implemented | Current snapshot + reset countdown only |
| Firefox/Safari extensions | Not implemented | Chrome MV3 only in v1 |

> **ChatGPT Plus message caps**: There is no official API for ChatGPT Plus/Pro subscription usage. The extension reads the same undocumented JSON endpoints that `chatgpt.com` uses internally. This is **best-effort**, may break at any time, and is **ToS-sensitive**. Collection is user-initiated, requires explicit consent, and can be disabled via the kill switch. Do not rely on this for billing or compliance decisions.

## Monorepo Layout

```
ai-account-dashboard/
├── apps/
│   ├── web/              # Next.js dashboard + server-side poll runtime
│   ├── ingestion-api/    # HMAC-verified ingestion endpoint
│   ├── extension/        # Chrome MV3 browser extension
│   └── cli/              # Local CLI agent
├── packages/
│   ├── shared-schema/    # Zod NormalizedMetric + PushBatch contracts
│   ├── adapter-core/     # ProviderAdapter interface + drift firewall
│   ├── adapters/
│   │   ├── openai/       # Official: rate-limit headers + Admin API
│   │   ├── anthropic/    # Official: rate-limit headers + usage_report
│   │   ├── gemini/       # Official: GCP Cloud Monitoring + Quotas
│   │   ├── kimi/         # Official: Moonshot balance endpoint
│   │   └── glm/          # Undocumented: Zhipu quota (3-strike)
│   ├── collectors/
│   │   ├── claude-web/   # Extension: claude.ai session usage
│   │   ├── chatgpt-web/  # Extension: chatgpt.com session usage
│   │   ├── chatgpt-scrape/ # Extension: DOM fallback (disallowed tier)
│   │   └── claude-oauth/ # CLI: local OAuth token usage
│   ├── auth/             # Better Auth + organization + device tokens
│   ├── crypto/           # AES-256-GCM vault (HKDF tenant-scoped)
│   ├── db/               # Drizzle schema + tenant-scoped queries
│   ├── hmac/             # HMAC signing/verification contract
│   ├── kill-consent/     # Kill-switch registry + consent gate
│   ├── observability/    # Redaction layer + health registry
│   ├── poll-governor/    # Per-account token bucket + backoff
│   ├── secret-guard/     # Secret-shape detection + egress blocking
│   └── tsconfig/         # Shared TypeScript config
├── e2e/                  # Cross-surface integration tests
├── docs/                 # Project documentation
│   ├── self-hosting.md
│   ├── gemini-gcp-setup.md
│   ├── provider-tiers.md
│   └── license-and-open-core.md
├── scripts/
│   └── docs-check.mjs   # Dependency-free docs validator
├── LICENSE               # AGPL-3.0
└── README.md             # This file
```

## Quickstart

### Prerequisites

- Node.js >= 20.0.0
- pnpm >= 9.0.0
- PostgreSQL (for production; in-memory store for development)

### Install & Build

```bash
pnpm install
pnpm run build
```

### Development

```bash
pnpm run dev          # Start all apps in parallel
pnpm run typecheck    # Type-check all packages
pnpm run lint         # Lint all packages
pnpm run test         # Run all unit tests
pnpm run e2e          # Run cross-surface E2E tests
pnpm run boundary     # Run dependency-cruiser boundary checks
pnpm run docs:check   # Validate documentation
```

### Self-Hosting

See [docs/self-hosting.md](./docs/self-hosting.md) for Docker/Postgres setup, environment variables, encryption key handling, and migration instructions.

## Documentation

- [Self-Hosting Guide](./docs/self-hosting.md) — Docker, Postgres, env vars, migrations, HMAC device secrets
- [Gemini/GCP Setup](./docs/gemini-gcp-setup.md) — Service account, IAM roles, OAuth consent, credential storage
- [Provider Tiers & Consent](./docs/provider-tiers.md) — Per-provider trust tiers, consent text, kill switches
- [License & Open Core](./docs/license-and-open-core.md) — AGPL-3.0, self-hosting model, contribution stance

## License

This project is licensed under the [GNU Affero General Public License v3.0](./LICENSE). See [docs/license-and-open-core.md](./docs/license-and-open-core.md) for the open-core model details.

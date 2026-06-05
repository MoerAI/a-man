# Draft (Reference Appendix): AI Account Usage Dashboard

> This file is the durable **reference appendix** the plan (`.omo/plans/ai-account-dashboard.md`) cites
> via `Draft: ...` (decisions, guardrails G1-G11, edge cases EC1-EC12, assumptions AS/A, stack defaults).
> Keep it until the plan is fully executed.

## Priority Framing (updated per user)
- **PRIMARY = Auth-connected subscription usage**: mirror exactly what `claude.ai/settings/usage` and
  `chatgpt.com/codex/cloud/settings/analytics` show (5h/7d/weekly remaining + reset), across MANY accounts of MANY providers.
- Collection = call the **same internal JSON endpoints those settings pages call**, authenticated by the user's
  existing logged-in session, inside the browser extension / local CLI. Push only derived numbers. DOM scrape = fallback.
- **SECONDARY = official API-key usage** (rate-limit headers, balance) — complementary tier.

## FINAL DECISIONS (user-confirmed)
- Architecture: **D full monorepo** (web + extension + local CLI).
- Deployment: multi-tenant hosting; **open-core (CVAT-style)** — OSS self-hostable core, operator runs paid hosted instance.
- ToS risk: aggressive (all techniques), but risky collection stays client-side; server holds only derived numbers + BYO API keys.
- Stack: Next.js (App Router) + TS + Vitest, TDD.
- **C1**: API-key "switch" = local CLI agent writes the active key into provider-specific local config (+web copy fallback). No server inference proxy.
- **C2**: self-hostable multi-tenant template first; operator's paid public instance separate. Public AGPL core + private ops/pro layer.
- **C3**: dashboard auth = **Better Auth + organization plugin**.
- **C4**: Gemini carve-out — server MAY store Google OAuth refresh token + GCP SA JSON (encrypted), first-party & ToS-allowed. The prohibition is specifically Claude.ai/ChatGPT web-session cookies + Anthropic 3rd-party OAuth.

## Oracle Strategic Verdict (applied)
- Multi-tenant server must NOT store other users' raw Claude.ai/ChatGPT session cookies or OAuth tokens (prohibited zone + breach blast radius).
- Hybrid: server stores ONLY BYO API keys (encrypted) + signed DERIVED usage snapshots; risky/first-party collection runs in user-controlled extension/CLI.
- Provider integrations split by risk tier, each with its own kill switch.

## Stack Defaults (auto-applied)
- Monorepo: **Turborepo + pnpm workspaces**. Bundler for extension: **WXT (Vite)**, Chrome MV3 only (no Firefox/Safari v1).
- DB: **Postgres + Drizzle** (hosted=Neon; self-host=Docker Postgres). Convex rejected.
- Dashboard auth: **Better Auth v1.6+ + organization plugin** (NextAuth v5 maintenance-mode; Clerk not self-hostable).
- Push auth: **HMAC-SHA256 Stripe-style** over raw body; headers `X-Ingest-Device-Id` (secret selector) + `X-Ingest-Signature: t=,v1=` + `X-Ingest-Delivery-Id` (nonce). 300s window; nonce in Upstash Redis SET NX 600s TTL; dual-secret rotation; timingSafeEqual. JWT rejected.
- Crypto: AES-256-GCM versioned envelope `enc:v2:<keyId>:<base64(iv(12)+tag(16)+ct)>`, fresh randomBytes(12) per op, HKDF per-tenant. Node `crypto` (server/CLI); extension uses Web Crypto SubtleCrypto.
- Runtime: Node runtime for crypto/DB/poll routes (not Edge). Polling via Vercel Cron / Upstash QStash, never on page render; dashboard reads snapshots via SWR.
- Validation: **Zod** at every adapter/collector parse boundary + normalized-metric schema. Logging: pino + redaction.
- Mocking: **MSW v2** (`msw/node` + `@msw/playwright`), `onUnhandledRequest:'error'`; Nock rejected. Playwright `channel:'chromium'` + `launchPersistentContext` + `--load-extension`; `context.route()` for SW. CLI tests: isolated HOME (`fs.mkdtempSync`), async `spawn` (not spawnSync).
- License: **AGPL-3.0** default (open-core operator protection).
- ⚠️ Vercel Postgres shut down → Neon. CVE-2025-29927: middleware ≠ security boundary. 2026-04 Vercel breach → all env vars Sensitive.

## Provider Feasibility (research)
- **Claude Max/Pro**: `claude.ai/settings/usage` internal API (session) — PRIMARY (T29). Also `/api/oauth/usage` via Claude Code OAuth token (CLI, T16). five_hour/seven_day utilization + reset.
- **ChatGPT Plus/Pro + Codex**: `chatgpt.com/codex/cloud/settings/analytics` + `chatgpt.com/backend-api/...` (session) — PRIMARY (T30). DOM scrape = fallback (T17). Codex CLI `~/.codex/auth.json` (T21).
- **Gemini**: server-side GCP Cloud Monitoring/Quotas via OAuth refresh + SA (T13); Gemini CLI `~/.gemini/oauth_creds.json` via cloudcode-pa (T21).
- **OpenAI API**: `x-ratelimit-remaining-*` headers, Admin API, `/v1/usage` (T11). **KiMi**: `/v1/users/me/balance` (T14). **GLM**: undocumented `/api/monitor/usage/quota/limit` (T15).

## Guardrails G1-G11 (code + tests, not prose)
- **G1** secret-shape egress denylist (`sk-`, `sk-ant-`, `sess-`, JWT `eyJ`, Google `ya29.`/`1//`/`AIza`, `ghp_`/`gho_`); server `assertNoSecrets`→422 + client `preSendGuard`. Enforces "derived numbers only".
- **G2** build-time tier isolation: risky-tier code (web-usage/scrape collectors, cookie-swap) physically un-importable from `apps/web`/`apps/ingestion-api` (dependency-cruiser + eslint no-restricted-imports).
- **G3** HMAC over raw bytes: `req.text()` before any JSON.parse.
- **G4** GCM nonce never reused (fresh randomBytes(12) per op).
- **G5** all Vercel env vars Sensitive; master key via managed secret store, never in repo/logs.
- **G6** middleware ≠ security (CVE-2025-29927): re-validate session+tenant in Server Components/Actions; every query tenant-scoped.
- **G7** undocumented-endpoint drift firewall: Zod parse fail → last-good + isStale + drift event; auto-trip per-provider kill switch after N consecutive failures.
- **G8** poll-budget governor: budget + jitter + backoff + cache TTL + honor Retry-After; never consume the quota being measured (prefer passive harvest).
- **G9** consent ledger: risky collectors refuse to run without recorded `(consentVersion, timestamp)`.
- **G10** extension/CLI hygiene: never persist raw cookies/tokens beyond the op; never transmit them to server (only derived numbers).
- **G11** normalized metric envelope (single Zod schema): `{provider, accountId, tier, metricType, value, unit, resetAt?, lastCheckedAt, isStale, source, confidence}`; provenance mandatory + rendered.

## Edge Cases EC1-EC12
- **EC1** token expiry mid-poll: refresh-once→retry; fail → fail-closed + stale + re-auth CTA.
- **EC2** undocumented shape drift: last-good + isStale + drift event; kill switch after N (G7).
- **EC3** rate-limiting the checker: budget+jitter+cache+Retry-After; prefer passive header harvest over synthetic probes.
- **EC4** partial provider/account outage: `Promise.allSettled`; one failure never blocks others.
- **EC5** multi-account same-provider aggregation: per-account cards; aggregate ONLY within a metricType; never sum USD balance with % / tokens.
- **EC6** timezone/reset: compute from provider reset timestamps in UTC, render local, DST-safe; Claude windows rolling, OpenAI header-reset — no midnight-local assumption.
- **EC7** client/server clock skew: ±300s HMAC tolerance.
- **EC8** duplicate/out-of-order pushes: idempotency via deliveryId nonce; latest-wins by client timestamp.
- **EC9** key rotation mid-flight: keyId envelope routing + fallback decrypt key.
- **EC10** account revocation/deletion mid-poll: fail closed, stop polling, purge snapshots; deletion/export flow. (Also: sweep must restore original session in `finally`.)
- **EC11** SW 30s termination mid-collect/scrape: persist progress to chrome.storage, resume.
- **EC12** large tenant (Gemini ×10): UI grouping/pagination; poll/sweep fan-out respects budget; sweeps sequential per provider domain (shared cookie jar).

## Assumptions AS1-6
- **AS1** Account is the primary entity (N accounts per provider per tenant); data model account-centric.
- **AS2** tier→runtime: auth-session usage (claude-web T29, chatgpt-web T30) + CLI OAuth (T16/T21) = client; API-key adapters (T11-15) + Gemini SA = server.
- **AS3** threat model includes malicious co-tenants → tenant isolation from day 1 (RLS if public SaaS).
- **AS4** KiMi balance ≠ quota (USD only); shown with "no live quota" provenance.
- **AS5** CI never touches real accounts; all providers/OAuth MSW-mocked; `onUnhandledRequest:'error'`.
- **AS6** reset windows provider-driven, UTC compute / local render.

## Infra notes A2-A5
- **A2** push auth = HMAC Stripe-style (see Stack Defaults).
- **A3** device enrollment: one-time pairing code → per-device HMAC secret bound to `(tenantId, deviceId)`; `deviceId` is the contract selector header.
- **A4** Node runtime for crypto/DB/poll routes.
- **A5** polling via Cron/QStash, never on render; SWR snapshot reads.

## Scope
- INCLUDE (PRIMARY): auth-session subscription usage (claude.ai, chatgpt/Codex analytics) across many accounts; multi-account cookie-swap sweep; usage-first dashboard.
- INCLUDE (SECONDARY): API-key adapters; BYO key vault + local active-key switch; Gemini server adapter.
- INCLUDE (platform): multi-tenant auth + isolation, signed metric-push ingestion, deletion/export, kill switches, consent ledger, observability, docs.
- EXCLUDE: chat/inference proxy; billing; public plugin framework; alerting; historical charts; desktop GUI; Firefox/Safari; full RBAC; multi-region; auto-top-up; server-side raw session-cookie/Claude-OAuth storage; server-side web-UI switching.

## Test Strategy
- Greenfield, NO existing infra. Automated tests: YES (TDD, Vitest). Priority: crypto → collectors/adapters → ingestion/HMAC → tenant isolation → UI.
- Agent-Executed QA: ALWAYS (Playwright web+extension, CLI spawn/tmux, curl ingestion). Evidence → `.omo/evidence/`.

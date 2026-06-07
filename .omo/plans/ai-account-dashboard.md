# AI Account Usage Dashboard + Quick Auth Switching (Monorepo)

## TL;DR

> **Quick Summary**: Build an open-source **Turborepo monorepo** whose **PRIMARY purpose is monitoring Auth-connected subscription usage** — i.e. exactly what `claude.ai/settings/usage` and `chatgpt.com/codex/cloud/settings/analytics` show (5h/7d/weekly remaining, reset windows) — across MANY accounts of MANY providers (Claude Max ×3, GPT Pro/Plus ×4, Gemini ×10, KiMi, GLM…) in one multi-tenant dashboard, plus quick account/auth switching. **Official API-key usage is a SECONDARY/complementary tier.** The subscription numbers are read by calling the **same internal JSON endpoints the provider's own settings pages use**, authenticated by the user's existing logged-in session — done in a user-controlled **browser extension** + **local CLI agent** that push only *derived* numbers. A **hybrid trust architecture** keeps the Vercel-hosted server holding only BYO API keys (encrypted) + signed derived usage snapshots; raw session cookies / OAuth tokens NEVER reach the server.
>
> **Deliverables**:
> - `apps/web` — Next.js (App Router) multi-tenant dashboard (Better Auth + organization, provider/account cards, utilization bars, reset countdowns, stale/provenance badges)
> - `apps/ingestion-api` — HMAC-verified signed metric-push ingestion (replay-protected)
> - `apps/extension` — Chrome MV3 (WXT) **PRIMARY collector**: reads each logged-in account's subscription usage by calling the provider's own internal usage endpoints (claude.ai usage API, chatgpt.com/Codex analytics API) via session; multi-account sweep via cookie-swap; web-UI account session switching → derived push
> - `apps/cli` — local agent: reads local Claude Code/Codex/Gemini CLI OAuth creds → pushes subscription usage; writes active API key to local config
> - `packages/*` — crypto (AES-256-GCM envelope), db (Drizzle/Postgres), shared-schema (Zod normalized-metric), hmac, auth, adapter-core + 7 provider adapters
> - Self-hostable deploy + docs (Gemini GCP setup, self-host guide, per-provider consent text)
>
> **Estimated Effort**: XL (multi-surface greenfield monorepo, 3d+)
> **Parallel Execution**: YES — 5 waves (P0 foundation → P1 packages → P2 adapters ×7 → P3 apps ×4 → P4 cross-cutting) + Final Verification Wave
> **Critical Path**: P0 contracts → packages/crypto + packages/hmac + packages/db → adapters → apps → cross-cutting → Final Verification

---

## Context

### Original Request
사용자는 다수의 AI 구독/계정(GPT Pro×2, Plus×2, Claude Max×3, Gemini×10, + KiMi/GLM)의 매시간 토큰 한계를 한눈에 관리하는 웹 대시보드를 원함. Vercel로 빠르게 배포, 오픈소스, 각 계정으로 auth 로그인 빠른 스위칭. 기술적·오픈소스 실현 가능성 검토 요청.

### Interview Summary
**User Decisions (round 1 & 2)**:
- 추적 대상: **하이브리드** (API 키 사용량 + 구독 플랜 한도)
- auth 스위칭: API 키 볼트 전환 + 웹 UI 세션 전환 + OAuth (전부)
- 아키텍처: **D — 풀 모노레포** (웹앱 + 브라우저 확장 + 로컬 CLI 에이전트)
- 배포: **멀티테넌트 호스팅** — *open-core*: OSS 코어는 self-hostable 템플릿, 운영자(사용자)가 별도 유료 호스팅 (CVAT 모델)
- ToS 리스크: **공격적** (스크래핑 포함, but 위험 수집은 클라이언트측 격리)
- 스택: **Next.js(App Router)+TS+Vitest, TDD**

**Critical Decisions (C1-C4)**:
- C1: API 키 전환 = **로컬 에이전트가 active 키를 로컬 config/env에 write** (+웹 copy fallback). 서버는 추론 프록시 안함.
- C2: **self-hostable 멀티테넌트 템플릿** 우선 + 운영자 본인이 Vercel 유료 호스팅 (open-core). 라이선스/배포 전략 반영.
- C3: 대시보드 인증 = **Better Auth + organization plugin**.
- C4: Gemini = **서버가 Google OAuth refresh token + GCP SA JSON 암호화 저장** (first-party·ToS허용 carve-out).

### Research Findings (3 librarian + Oracle + Metis)
**Provider usage feasibility**:
- OpenAI: `x-ratelimit-remaining-*` headers/response, Admin API limits, `/v1/usage` (5min lag). ChatGPT Plus/Pro 메시지 한도는 **공식 API 불가** → 확장 DOM 스크래핑만.
- Anthropic: `anthropic-ratelimit-*` headers, Admin usage_report. Claude Max 구독 사용량 = 비공식 `GET /api/oauth/usage` (OAuth 토큰, Claude Code가 쓰는 그 엔드포인트) → 5h/7d utilization.
- Gemini: GCP 서비스계정 필요 (Cloud Monitoring/Cloud Quotas). API 키만으론 불가.
- KiMi: `/v1/users/me/balance` (USD 잔액). remaining 헤더 없음 (429에서 추론).
- GLM: 비공식 `GET /api/monitor/usage/quota/limit` (session%/weekly%/reset). API 키로 동작, 불안정.
- BYO API 키 볼트+전환: ToS 허용, Vercel 가능, 안정적.

**Auth switching feasibility**:
- 웹 UI 세션 전환: Vercel 웹앱 **원천 불가** (Same-Origin/HttpOnly) → 브라우저 확장만.
- Anthropic 3rd-party OAuth: 2026-04 금지 → 서버는 Claude.ai 토큰/쿠키 저장 금지.

**Oracle verdict**: 멀티테넌트 서버가 타인의 Claude.ai OAuth 토큰/웹 쿠키 저장은 금지구역 근접 + 폭발반경 큼 → **하이브리드**: 호스팅 서버는 BYO API 키 + 가공 usage push만. 위험 수집은 사용자측 런타임. Provider 어댑터 3-tier + per-provider kill switch.

### Metis Review (gaps addressed)
- Stack defaults: Turborepo+pnpm, Postgres+Drizzle(Neon hosted/Docker self-host), Better Auth+organization, Upstash Redis(nonce), WXT, MSW v2, Playwright `channel:'chromium'`, Node runtime for crypto/DB/poll.
- 3 frozen contracts (Phase 0): normalized-metric Zod schema, typed ProviderAdapter interface, HMAC push contract.
- Guardrails G1-G11 (code+tests). Edge cases EC1-EC12. CI fully MSW-mocked (no real accounts).
- ⚠️ Vercel Postgres 종료 → Neon. NextAuth v5 maintenance-mode → Better Auth. CVE-2025-29927: middleware ≠ security. 2026-04 Vercel breach → 모든 env Sensitive.

---

## Work Objectives

### Core Objective
**핵심**: Auth(로그인 세션/OAuth)로 연결된 AI 구독 사용량을 한눈에 관제 — `claude.ai/settings/usage`·`chatgpt.com/codex/cloud/settings/analytics`가 보여주는 5h/7d/weekly 잔여·리셋을, 다수 provider의 다수 계정에 걸쳐 멀티테넌트 대시보드로 집계·표시. 수집은 provider 자체 설정 페이지가 호출하는 **동일한 내부 usage 엔드포인트를 사용자 세션으로 호출**해 구조화된 숫자만 얻음(취약한 DOM 스크래핑은 fallback). **공식 API 키 사용량은 보조 tier.** 모두 ToS·보안 폭발반경을 최소화한 하이브리드(서버=가공 지표/BYO키, 클라이언트=세션 수집)로.

### Concrete Deliverables
- Turborepo 모노레포: `apps/web`, `apps/ingestion-api`, `apps/extension`, `apps/cli`, `packages/{crypto,db,shared-schema,hmac,auth,adapter-core,adapters-*,collectors-*}`
- **[PRIMARY] Auth 구독 사용량 수집기**: claude.ai web-session usage reader (T29), chatgpt.com/Codex analytics web-session reader (T30), Claude-oauth-usage CLI reader (T16), Codex/Gemini CLI readers (T21) — 모두 내부 usage 엔드포인트를 세션/OAuth로 호출, 가공 숫자만 push
- **[PRIMARY] 다계정 usage sweep**(T31): cookie-swap으로 같은 provider의 모든 계정을 순회하며 각 계정 사용량 수집 후 원세션 복원
- **[PRIMARY] usage-first 대시보드**(T32): 계정별 5h/7d/weekly utilization·리셋 카운트다운을 1차 화면으로
- **[SECONDARY] 공식 API 어댑터**(T11-15): OpenAI/Anthropic-API/Gemini/KiMi/GLM — API 키 보유 계정 보완용
- 멀티테넌트 인증 + tenant 격리 + 삭제/내보내기 + consent ledger
- 서명된 metric-push ingestion (HMAC + deviceId, replay 방지)
- self-host 배포 + 문서 (Gemini GCP 셋업, self-host 가이드, provider별 consent 텍스트)

### Definition of Done
- [ ] `turbo run typecheck lint test` → 전부 PASS (모든 패키지)
- [ ] `turbo run e2e` → Playwright(웹+확장) + CLI 통합 전부 PASS (실계정 0, MSW mock)
- [ ] `pnpm build` → 모든 앱 빌드 성공, risky-tier 코드가 `apps/web` 번들에 부재 (boundary 테스트 PASS)
- [ ] secret-shape egress 테스트 PASS (어떤 raw 시크릿도 클라이언트에서 서버로 안 나감)

### Must Have
- **[PRIMARY] Auth 구독 사용량이 1차 surface**: claude.ai usage + chatgpt.com/Codex analytics가 보여주는 숫자를 우리 대시보드에 표시. 수집은 provider 설정 페이지가 호출하는 **동일 내부 JSON 엔드포인트를 사용자 세션으로 호출**(구조화 데이터). DOM 스크래핑은 fallback.
- **다계정 집계**: 같은 provider의 여러 계정(Claude Max×3, GPT×4, Gemini×10)을 cookie-swap sweep으로 각각 수집·표시.
- 하이브리드 trust: 서버는 BYO API 키(암호화)+가공 usage 스냅샷만. 원본 Claude.ai/ChatGPT 세션 쿠키·OAuth 토큰은 서버 저장·전송 금지(클라이언트에서 가공 숫자만 push).
- 3 frozen contracts를 Phase 0/1에 고정 (병렬화 기반).
- Provider 수집기 tier (auth-session / undocumented-local / official-API / disallowed) + per-provider kill switch.
- Guardrails G1-G11을 **코드+테스트로** 구현.
- 모든 task에 happy-path + failure/edge Agent QA 시나리오 (실계정 0).
- C1-C4 결정 반영 (로컬 active-key write, self-hostable open-core, Better Auth, Gemini carve-out).

### Must NOT Have (Guardrails)
- ❌ chat/inference 프록시 또는 요청 라우팅 (서버는 추론 안함)
- ❌ 서버측 원본 Claude.ai OAuth 토큰/ChatGPT 웹 쿠키 저장
- ❌ 서버측 웹 UI 세션 전환 (물리적 불가 — 확장 전담)
- ❌ billing/payments/구독관리 (SaaS 자체용)
- ❌ public plugin 프레임워크 (7 어댑터 하드코딩 + typed interface만)
- ❌ alerting/notifications (email/Slack) v1
- ❌ time-series 웨어하우스/historical 차트 (현재 스냅샷 + reset 카운트다운만)
- ❌ desktop GUI (Electron/Tauri) — CLI가 로컬 커버
- ❌ Firefox/Safari 확장 v1 (Chrome MV3만)
- ❌ full RBAC/seats (Better Auth org 기본 외)
- ❌ multi-region/sharding/auto-scale
- ❌ auto-top-up/잔액 자동충전
- ❌ DOM 스크래퍼 gold-plating (DOM은 내부 usage 엔드포인트 호출의 fallback일 뿐 — 1차는 세션 기반 JSON 엔드포인트 호출)
- ❌ 자체 crypto/KMS (Node crypto AES-256-GCM + 관리형 secret store만)
- ❌ risky-tier 코드를 `apps/web`/server에 import (boundary 테스트로 강제)

---

## Verification Strategy (MANDATORY)

> **ZERO HUMAN INTERVENTION** — ALL verification is agent-executed. 실제 유료 계정 절대 사용 안함; 모든 provider/OAuth는 MSW로 mock.

### Test Decision
- **Infrastructure exists**: NO (greenfield)
- **Automated tests**: YES (TDD) — Vitest. 우선순위: crypto → adapters → ingestion/HMAC → tenant isolation → UI
- **Framework**: Vitest (unit/integration) + Playwright `channel:'chromium'` (web + MV3 extension E2E) + MSW v2 (모든 provider/OAuth mock)
- **TDD**: 각 unit은 RED(실패 테스트)→GREEN(최소 구현)→REFACTOR. feature는 acceptance 테스트 먼저. **테스트+구현 같은 커밋** (bisectable, 항상 green).

### Mock Strategy (실계정 없이 CI)
- **Provider HTTP**: MSW v2 (`msw/node` for Vitest, `@msw/playwright` for E2E). `onUnhandledRequest:'error'`. Nock 금지(native fetch 미interception).
- **MV3 extension**: Playwright `channel:'chromium'` + `launchPersistentContext` + `--load-extension`. extension ID는 service-worker URL에서. SW/page 네트워크는 `context.route()` (page.route 아님). **PRIMARY 세션 수집기(T29/T30)**: `context.route()`로 claude.ai usage / chatgpt.com backend-api **JSON 엔드포인트를 MSW-style로 모킹**(구조화 응답). DOM fallback(T17)은 chatgpt.com/claude.ai DOM 모방 **정적 fixture HTML**. 다계정 sweep(T31)은 fixture 도메인의 다중 쿠키셋으로 테스트.
- **CLI agent**: 격리 HOME/USERPROFILE (`fs.mkdtempSync(os.tmpdir())`) + fixture cred 파일. async `spawn`(spawnSync 금지 — in-process MSW deadlock). OAuth refresh 엔드포인트도 MSW mock.
- **CI gate**: `turbo run typecheck lint test e2e`; `playwright install --with-deps chromium`; 실계정 env 공란(`ANTHROPIC_API_KEY=''` 등).

### QA Policy
모든 task는 agent-executed QA 시나리오 포함 (happy + failure/edge). Evidence → `.omo/evidence/task-{N}-{slug}.{ext}`.
- Web/UI: Playwright (`/playwright` skill) — navigate, interact, assert DOM, screenshot
- Extension: Playwright persistent context + fixture DOM
- CLI: interactive_bash (tmux) / async spawn — run, assert output, check exit code
- API/Ingestion: Bash (curl) — HMAC 서명 요청, status/필드 assert
- Library/crypto: Vitest — roundtrip, tamper, IV-uniqueness

---

## Execution Strategy

### Parallel Execution Waves

> Target 5-8 tasks/wave. P0는 sequential foundation (계약 고정). 이후 최대 병렬.

```
Wave 0 (Sequential Foundation — 계약 고정, 병렬화 기반):
└── Task 1: Monorepo skeleton (turbo+pnpm, tsconfig/eslint/prettier, .gitignore, CI harness) [quick]
    └── Task 2: packages/shared-schema — normalized-metric Zod schema (FROZEN CONTRACT #1) [deep]
        ├── Task 3: packages/adapter-core — typed ProviderAdapter interface (FROZEN CONTRACT #2) [deep]
        └── Task 4: HMAC push contract spec + Drizzle schema scaffold (FROZEN CONTRACT #3) [deep]

Wave 1 (After contracts — foundation packages, MAX PARALLEL):
├── Task 5: packages/crypto — AES-256-GCM versioned envelope + HKDF (depends: 1) [ultrabrain]
├── Task 6: packages/db — Drizzle models + tenant-scoped queries + migrations (depends: 4) [deep]
├── Task 7: packages/hmac — server verify + client sign (Stripe-style, replay nonce) (depends: 4) [ultrabrain]
├── Task 8: packages/auth — Better Auth + organization + apiKey/device plugin (depends: 6) [deep]
├── Task 9: packages/secret-guard — secret-shape denylist (G1) shared lib (depends: 2) [quick]
└── Task 10: packages/poll-governor — budget+jitter+backoff+cache+Retry-After (G8) (depends: 2) [deep]

Wave 2 (After core packages — 7 provider adapters, MAX PARALLEL ×7):
├── Task 11: adapter OpenAI (rate-limit headers + Admin/usage) [server] (depends: 3,10) [unspecified-high]
├── Task 12: adapter Anthropic-API (anthropic-ratelimit headers + usage_report) [server] (depends: 3,10) [unspecified-high]
├── Task 13: adapter Gemini (GCP Cloud Monitoring/Quotas + OAuth refresh) [server] (depends: 3,5,10) [deep]
├── Task 14: adapter KiMi (balance endpoint + 429 inference) [server] (depends: 3,10) [unspecified-high]
├── Task 15: adapter GLM (undocumented quota + Zod drift firewall G7 + kill switch) [server] (depends: 3,10) [deep]
├── Task 16: collector Claude-oauth-usage (/api/oauth/usage, CLI-side) [client] (depends: 3) [deep]
├── Task 17: collector ChatGPT-scrape (DOM extract, extension-side, FALLBACK only) [client] (depends: 3) [unspecified-high]
├── Task 29: [PRIMARY] collector Claude-web-usage (claude.ai internal usage API via session) [client] (depends: 3) [deep]
└── Task 30: [PRIMARY] collector ChatGPT/Codex-web-usage (chatgpt.com backend-api + Codex analytics via session) [client] (depends: 3) [deep]

Wave 3 (After adapters — apps + tier-isolation + usage sweep, MAX PARALLEL):
├── Task 18: apps/ingestion-api (HMAC verify + nonce replay + secret-guard + snapshot write) (depends: 6,7,9) [deep]
├── Task 19: apps/web dashboard UI (cards, bars, countdowns, stale/provenance, empty/outage) (depends: 6,8) [visual-engineering]
├── Task 20: apps/web server (poll cron handlers + adapters wiring + tenant re-validate G6) (depends: 6,8,11,12,13,14,15) [deep]
├── Task 21: apps/cli (read local creds, Claude/Codex/Gemini CLI push, active-key write C1, device enroll) (depends: 7,9,16) [deep]
├── Task 22: apps/extension MV3 (cookie-swap switch + web-usage collectors push + SW resume) (depends: 7,9,17,29,30) [unspecified-high]
├── Task 23: tier-isolation boundary test (G2 dependency-cruiser/eslint no-restricted-imports) (depends: 1) [quick]
└── Task 31: [PRIMARY] multi-account usage sweep orchestrator (cookie-swap across all same-provider accounts → collect each → restore) (depends: 22,29,30) [deep]

Wave 4 (Cross-cutting + usage-first dashboard — after apps):
├── Task 24: kill switches + consent ledger (G7,G9) wired across adapters/collectors (depends: 15,18,20) [deep]
├── Task 25: deletion/export flows + token revocation fail-closed (EC10) (depends: 6,8,18) [unspecified-high]
├── Task 26: redacted observability (pino + redaction) + collector health/drift alerts (depends: 18,20) [unspecified-low]
├── Task 32: [PRIMARY] usage-first dashboard view (per-account 5h/7d/weekly utilization + reset, multi-account grouping) (depends: 19,29,30,31) [visual-engineering]
├── Task 27: E2E acceptance suites (web + extension web-usage + sweep + CLI integration, MSW) (depends: 18,19,20,21,22,29,30,31,32) [deep]
└── Task 28: docs (Gemini GCP setup, self-host guide, open-core/license, per-provider consent) (depends: all impl) [writing]

Wave FINAL (After ALL — 4 parallel reviews, then user okay):
├── F1: Plan compliance audit (oracle)
├── F2: Code quality review (unspecified-high)
├── F3: Real manual QA (unspecified-high)
└── F4: Scope fidelity check (deep)
→ Present results → Get explicit user okay

Critical Path: 1 → 2 → 3/4 → 7 → 29/30 → 22 → 31 → 32 → 27 → F1-F4 → user okay
Parallel Speedup: ~65% faster than sequential
Max Concurrent: 9 (Wave 2: T11-17 + T29-30)
```

### Dependency Matrix (Task: depends → blocks)

- **1** (skeleton): — → 2,5,23
- **2** (shared-schema/CONTRACT#1): 1 → 3,4,9,10
- **3** (adapter-core/CONTRACT#2): 2 → 11-17
- **4** (hmac-contract+db-scaffold/CONTRACT#3): 2 → 6,7
- **5** (crypto): 1 → 13,18(via)
- **6** (db): 4 → 8,18,19,20,25
- **7** (hmac): 4 → 18,21,22
- **8** (auth): 6 → 19,20,25
- **9** (secret-guard): 2 → 18,21,22
- **10** (poll-governor): 2 → 11,12,13,14,15
- **11-15** (server adapters): 3,10(+5 for 13) → 20,24
- **16** (Claude-oauth collector, CLI): 3 → 21
- **17** (ChatGPT-scrape collector, DOM fallback): 3 → 22
- **29** (Claude-web-usage collector, PRIMARY): 3 → 22,31,32
- **30** (ChatGPT/Codex-web-usage collector, PRIMARY): 3 → 22,31,32
- **18** (ingestion-api): 6,7,9 → 24,25,26,27
- **19** (web UI): 6,8 → 27,32
- **20** (web server/poll): 6,8,11-15 → 24,26,27
- **21** (cli): 7,9,16 → 27
- **22** (extension): 7,9,17,29,30 → 27,31
- **23** (tier-isolation test): 1 → (gates all)
- **31** (multi-account usage sweep, PRIMARY): 22,29,30 → 27,32
- **24** (kill/consent): 15,18,20 → 28
- **25** (deletion/export): 6,8,18 → 28
- **26** (observability): 18,20 → 28
- **32** (usage-first dashboard, PRIMARY): 19,29,30,31 → 27
- **27** (E2E): 18,19,20,21,22,29,30,31,32 → 28
- **28** (docs): all impl → F-wave

### Agent Dispatch Summary

- **Wave 0** (4): T1→`quick`, T2→`deep`, T3→`deep`, T4→`deep`
- **Wave 1** (6): T5→`ultrabrain`, T6→`deep`, T7→`ultrabrain`, T8→`deep`, T9→`quick`, T10→`deep`
- **Wave 2** (9): T11→`unspecified-high`, T12→`unspecified-high`, T13→`deep`, T14→`unspecified-high`, T15→`deep`, T16→`deep`, T17→`unspecified-high`, T29→`deep`, T30→`deep`
- **Wave 3** (7): T18→`deep`, T19→`visual-engineering`, T20→`deep`, T21→`deep`, T22→`unspecified-high`, T23→`quick`, T31→`deep`
- **Wave 4** (6): T24→`deep`, T25→`unspecified-high`, T26→`unspecified-low`, T32→`visual-engineering`, T27→`deep`, T28→`writing`
- **FINAL** (4): F1→`oracle`, F2→`unspecified-high`, F3→`unspecified-high`, F4→`deep`

---

## TODOs

> Implementation + Test = ONE Task. EVERY task has Recommended Agent Profile + Parallelization + QA Scenarios.
>
> **Workspace naming convention (CANONICAL — applies to every task & commit):**
> Each package has a **directory path** and a **package name** (= `pnpm --filter <name>` target). They are NOT always identical:
> - Provider adapters: dir `packages/adapters/<provider>` → name `adapter-<provider>` (e.g. `packages/adapters/openai` → `adapter-openai`)
> - Collectors: dir `packages/collectors/<slug>` → name `collector-<provider>` (e.g. `packages/collectors/claude-oauth` → `collector-claude`; `packages/collectors/chatgpt-scrape` → `collector-chatgpt`)
> - Plain packages: dir `packages/<name>` → name `<name>` (e.g. `packages/crypto` → `crypto`)
> - Apps: dir `apps/<name>` → name `<name>` (e.g. `apps/web` → `web`)
> Whenever a task lists `Files: packages/collectors/claude-oauth/**` and `--filter collector-claude`, those refer to the SAME package via this mapping.

- [x] 1. Monorepo skeleton (Turborepo + pnpm workspaces + CI harness)

  **What to do**:
  - Init `pnpm` workspace + Turborepo. Create `apps/` and `packages/` dirs, root `package.json`, `pnpm-workspace.yaml`, `turbo.json` (pipeline: typecheck, lint, test, e2e, build).
  - Shared configs: root `tsconfig.base.json`, `eslint.config.js` (flat config), `prettier`, `vitest.config.ts` base, `.gitignore` (`.env*`, `.turbo`, `.wxt`, `.output`, `dist`, `node_modules`, `.omo/evidence`).
  - CI workflow `.github/workflows/ci.yml`: pnpm install → `turbo run typecheck lint test e2e` → `playwright install --with-deps chromium`. Real-account env blanked (`ANTHROPIC_API_KEY=''` etc.).
  - Add MSW v2, Vitest, Playwright as root devDeps. One placeholder package (`packages/tsconfig`) to prove workspace wiring.

  **Must NOT do**: No app/business logic yet. No secrets committed. No Vercel Postgres (shut down) — DB comes in T4/T6.

  **Recommended Agent Profile**:
  - **Category**: `quick` — Reason: mechanical scaffolding, well-trodden path, no deep logic.
  - **Skills**: [`git-master`] — commit hygiene for the foundational commit.
  - **Skills Evaluated but Omitted**: `playwright` (no browser run yet, just install).

  **Parallelization**:
  - **Can Run In Parallel**: NO (foundation)
  - **Parallel Group**: Wave 0 (sequential, first)
  - **Blocks**: 2, 5, 23 | **Blocked By**: None (start immediately)

  **References**:
  - External: `https://turborepo.com/docs/getting-started/installation` — pnpm workspace + turbo.json pipeline setup
  - External: `https://pnpm.io/workspaces` — `pnpm-workspace.yaml` glob syntax
  - External: `https://mswjs.io/docs/integrations/node` — MSW v2 node setup for Vitest
  - WHY: executor needs the canonical turbo+pnpm layout so all later packages resolve via workspace protocol (`workspace:*`).

  **Acceptance Criteria**:
  - [ ] `pnpm install` → exit 0, lockfile created
  - [ ] `turbo run typecheck` → runs (no-op pass on placeholder), exit 0
  - [ ] `turbo run build` → exit 0

  **QA Scenarios**:
  ```
  Scenario: Fresh clone installs and pipeline runs green
    Tool: Bash
    Preconditions: clean checkout, pnpm installed
    Steps:
      1. Run `pnpm install` → assert exit 0, `pnpm-lock.yaml` exists
      2. Run `pnpm turbo run typecheck lint test` → assert exit 0
      3. Run `pnpm turbo run build` → assert exit 0, `.turbo` cache dir created
    Expected Result: All pipeline tasks exit 0; workspace resolves placeholder package
    Failure Indicators: workspace protocol unresolved; turbo "no tasks" error
    Evidence: .omo/evidence/task-1-pipeline.txt

  Scenario: .gitignore blocks secrets and build artifacts
    Tool: Bash
    Preconditions: skeleton created
    Steps:
      1. Create a dummy `.env` with `FOO=bar`, run `git status --porcelain` → assert `.env` NOT listed
      2. Grep `.gitignore` for `.omo/evidence` → assert present
    Expected Result: secrets/artifacts ignored
    Evidence: .omo/evidence/task-1-gitignore.txt
  ```

  **Evidence to Capture**:
  - [ ] task-1-pipeline.txt (turbo output), task-1-gitignore.txt

  **Commit**: YES — `chore(repo): scaffold turborepo + pnpm workspaces + CI` | Files: root configs, `.github/workflows/ci.yml` | Pre-commit: `pnpm turbo run typecheck`

- [x] 2. packages/shared-schema — normalized-metric Zod schema (FROZEN CONTRACT #1)

  **What to do**:
  - Define the single canonical normalized-metric envelope (G11) as a Zod schema + inferred TS type:
    `{ provider, accountId, tier: 'official'|'undocumented'|'disallowed', metricType: 'tokens'|'requests'|'balance_usd'|'utilization_pct', value: number, unit, resetAt?: ISO string, lastCheckedAt: ISO, isStale: boolean, source: 'server'|'extension'|'cli', confidence: 'high'|'medium'|'low' }`.
  - Export discriminated unions per metricType to forbid summing incompatible units (EC5). Export the push-batch schema (array + tenant/device meta).
  - Pure package, zero runtime deps beyond `zod`. This contract is FROZEN — downstream depends on it.

  **Must NOT do**: No DB/HTTP/crypto here. Don't add provider-specific fields — keep it normalized. Don't allow free-form `unit` mixing within a metricType.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: contract design has long-range consequences (all adapters/UI/ingestion consume it); careful modeling needed.
  - **Skills**: [] — pure schema design, no external skill needed.

  **Parallelization**:
  - **Can Run In Parallel**: NO (contract gate)
  - **Parallel Group**: Wave 0 (after T1)
  - **Blocks**: 3, 4, 9, 10 | **Blocked By**: 1

  **References**:
  - External: `https://zod.dev/?id=discriminated-unions` — discriminated union for metricType safety
  - Draft: `.omo/drafts/ai-account-dashboard.md` (G11 envelope, EC5 aggregation rule)
  - WHY: every adapter normalizes into THIS shape; provenance (`source`,`tier`,`confidence`,`isStale`) drives UI badges and trust.

  **Acceptance Criteria (TDD)**:
  - [ ] Test file `packages/shared-schema/src/metric.test.ts` created FIRST
  - [ ] `pnpm --filter shared-schema test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Valid metric parses; invalid is rejected
    Tool: Bash (Vitest)
    Preconditions: package built
    Steps:
      1. Parse a valid official tokens metric → assert success, typed output
      2. Parse metric missing `lastCheckedAt` → assert ZodError
      3. Parse `tier:"bogus"` → assert ZodError on enum
      4. Parse balance_usd with unit:"tokens" mismatch → assert rejected
    Expected Result: schema enforces envelope + unit/metricType coherence
    Evidence: .omo/evidence/task-2-schema.txt

  Scenario: Push-batch schema enforces tenant/device meta
    Tool: Bash (Vitest)
    Steps:
      1. Parse batch without `tenantId` → assert ZodError
      2. Parse batch with 2 valid metrics → assert success, length 2
    Evidence: .omo/evidence/task-2-batch.txt
  ```

  **Commit**: YES — `feat(shared-schema): normalized-metric Zod contract` | Files: packages/shared-schema/** | Pre-commit: `pnpm --filter shared-schema test`

- [x] 3. packages/adapter-core — typed ProviderAdapter interface (FROZEN CONTRACT #2)

  **What to do**:
  - Define the typed `ProviderAdapter` interface every adapter implements: `id`, `tier`, `fetchUsage(ctx): Promise<NormalizedMetric[]>`, `parse(raw): NormalizedMetric[]` (Zod-guarded), `killSwitchKey`. Include a `runtime: 'server'|'cli'|'extension'` field.
  - Define `AdapterContext` (credentials accessor, poll-governor handle, logger). Define the drift-firewall contract (G7): parse failure → return last-good + `isStale` + emit drift event.
  - Provide a `defineAdapter()` helper + a `MockAdapter` for tests. Depends on shared-schema (CONTRACT #1).

  **Must NOT do**: No concrete provider logic. No network calls. No plugin-loading/registry-from-disk (hardcoded adapters only — Must NOT Have).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: interface shape gates 7 parallel adapter tasks; must be right.
  - **Skills**: [] — interface design.

  **Parallelization**:
  - **Can Run In Parallel**: NO (contract gate)
  - **Parallel Group**: Wave 0 (after T2)
  - **Blocks**: 11, 12, 13, 14, 15, 16, 17 | **Blocked By**: 2

  **References**:
  - Package: `packages/shared-schema` (T2 output) — NormalizedMetric type
  - Draft: `.omo/drafts/ai-account-dashboard.md` (G7 drift firewall, 3-tier model, AS2 tier→runtime mapping)
  - WHY: 7 adapters build in parallel against THIS interface; the drift-firewall + killSwitch are part of the contract so every adapter degrades uniformly.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/adapter-core/src/adapter.test.ts` created FIRST (uses MockAdapter)
  - [ ] `pnpm --filter adapter-core test` → PASS

  **QA Scenarios**:
  ```
  Scenario: MockAdapter conforms and drift-firewall returns last-good
    Tool: Bash (Vitest)
    Steps:
      1. Instantiate MockAdapter, call fetchUsage → assert NormalizedMetric[] valid
      2. Feed parse() a drifted/garbage payload → assert returns last-good + isStale:true, NO throw
      3. Assert a drift event was emitted
    Expected Result: interface + degradation contract enforced
    Evidence: .omo/evidence/task-3-adapter-core.txt

  Scenario: Kill switch short-circuits without network
    Tool: Bash (Vitest)
    Steps:
      1. Set killSwitch on MockAdapter, call fetchUsage → assert returns disabled/stale, MSW saw 0 requests
    Evidence: .omo/evidence/task-3-killswitch.txt
  ```

  **Commit**: YES — `feat(adapter-core): typed ProviderAdapter interface` | Files: packages/adapter-core/** | Pre-commit: `pnpm --filter adapter-core test`

- [x] 4. HMAC push contract + Drizzle schema scaffold (FROZEN CONTRACT #3)

  **What to do**:
  - Specify the HMAC push wire contract (A2) with THREE required headers: (1) **`X-Ingest-Device-Id: <deviceId>`** — the stable device-secret selector the server uses to look up which per-device HMAC secret to verify against (resolves to `(tenantId, deviceId)` via the `devices` table); (2) `X-Ingest-Signature: t=<unix>,v1=<hex>` computed over `t + "." + rawBody`; (3) `X-Ingest-Delivery-Id: <uuid>` nonce for replay protection. 300s freshness window; dual-secret rotation note. Encode as shared TS types (`PushHeaders` incl. `deviceId`) + a written spec doc in the package.
  - Scaffold the Drizzle schema (tables only, no queries yet): `tenants`, `accounts` (provider, label, tier), `encrypted_credentials` (envelope ciphertext + keyId), `usage_snapshots` (normalized-metric columns + provenance), `devices` (`deviceId` PK, `tenantId`, encrypted device-HMAC-secret ref, label, createdAt), `consent_ledger`, `ingestion_nonces`. Account-centric (AS1).
  - Set up Drizzle config for Postgres (Neon hosted / Docker self-host parity).

  **Must NOT do**: No query implementations (T6). No raw secret columns in plaintext. No JWT (HMAC chosen). Do NOT omit the `deviceId` selector from the contract — downstream verify (T7/T18) and clients (T21/T22) depend on it.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: schema + wire contract are load-bearing for ingestion, crypto, db.
  - **Skills**: [] — schema/spec.

  **Parallelization**:
  - **Can Run In Parallel**: NO (contract gate)
  - **Parallel Group**: Wave 0 (after T2, parallel-ok with T3)
  - **Blocks**: 6, 7 | **Blocked By**: 2

  **References**:
  - External: `https://docs.stripe.com/webhooks#verify-manually` — `t=,v1=` signed-payload scheme to mirror
  - External: `https://orm.drizzle.team/docs/sql-schema-declaration` — Drizzle pg table declaration
  - Draft: "Metis Gap Analysis" → G3 (HMAC over raw bytes), G11 (snapshot envelope columns), AS1 (account-centric), A3 (device enrollment → `devices` table + `deviceId` selector)
  - WHY: ingestion (T18) verifies against this exact signature scheme AND resolves the secret via `X-Ingest-Device-Id`; db (T6) builds queries on these tables; clients (T21/T22) send all three headers.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/hmac/src/contract.test.ts` (canonical-string builder) created FIRST
  - [ ] `pnpm --filter hmac test` → PASS; `pnpm --filter db exec drizzle-kit generate` → migration SQL emitted

  **QA Scenarios**:
  ```
  Scenario: Canonical signing string is stable and order-independent of JSON keys
    Tool: Bash (Vitest)
    Steps:
      1. Build canonical string for `t=1700000000` + rawBody `{"a":1}` → assert exact `1700000000.{"a":1}`
      2. Assert builder uses rawBody bytes (not re-serialized object)
    Evidence: .omo/evidence/task-4-canonical.txt

  Scenario: Drizzle schema generates migration with no plaintext secret column + devices selector present
    Tool: Bash
    Steps:
      1. Run drizzle-kit generate → assert SQL file created
      2. Grep generated SQL → assert `encrypted_credentials` has `ciphertext`/`key_id`, NO `api_key` plaintext column
      3. Grep generated SQL → assert `devices` table has `device_id` (PK) + `tenant_id` + encrypted secret ref column (proves the deviceId selector exists)
    Evidence: .omo/evidence/task-4-migration.txt

  Scenario: PushHeaders type requires deviceId, signature, and deliveryId
    Tool: Bash (Vitest)
    Steps:
      1. Construct a PushHeaders object missing `X-Ingest-Device-Id` → assert TS type error / Zod parse fails
      2. Construct a complete PushHeaders (all 3) → assert valid
    Expected Result: the device selector is a mandatory part of the frozen contract
    Evidence: .omo/evidence/task-4-headers.txt
  ```

  **Commit**: YES — `feat(db): HMAC push contract + Drizzle schema scaffold` | Files: packages/hmac/ (types+spec), packages/db/ (schema) | Pre-commit: `pnpm --filter hmac test`

- [x] 5. packages/crypto — AES-256-GCM versioned envelope + HKDF

  **What to do**:
  - Implement `encrypt(plaintext, tenantId)` / `decrypt(envelope, tenantId)` using Node `crypto` AES-256-GCM. Envelope format `enc:v2:<keyId>:<base64(iv(12)+authTag(16)+ciphertext)>`. Fresh `randomBytes(12)` IV per op (G4). Per-tenant key derivation via HKDF from master key + tenantId.
  - Versioned key registry (`keyId` → key) for rotation (EC9): decrypt routes by keyId, supports fallback key during rotation. Master key from env (marked Sensitive, G5) — never logged.
  - Export a single high-level `SecretVault` used by db/ingestion. No plaintext secret ever returned to logs.

  **Must NOT do**: No AES-CTR/CBC. No static IV. No key in repo. No custom crypto primitives — Node `crypto` only (Must NOT Have: roll-your-own crypto).

  **Recommended Agent Profile**:
  - **Category**: `ultrabrain` — Reason: crypto correctness is security-critical and logic-heavy (nonce uniqueness, tag verification, key rotation); zero margin for error.
  - **Skills**: [] — Node crypto, no external skill.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 1 (with T6,T7,T8,T9,T10)
  - **Blocks**: 13, 18 (via vault) | **Blocked By**: 1

  **References**:
  - External: `https://nodejs.org/api/crypto.html#class-cipheriv` — `createCipheriv('aes-256-gcm', ...)`, `getAuthTag()`
  - External: `https://nodejs.org/api/crypto.html#cryptohkdfdigest-ikm-salt-info-keylen-callback` — HKDF per-tenant derivation
  - Draft: G4 (nonce never reused), G5 (Sensitive env), EC9 (key rotation mid-flight)
  - WHY: this vault protects ALL stored credentials (BYO keys, Gemini OAuth refresh, GCP SA); the keyId envelope is what makes rotation non-breaking.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/crypto/src/vault.test.ts` created FIRST
  - [ ] `pnpm --filter crypto test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Roundtrip, tamper-detection, IV-uniqueness, key-routing
    Tool: Bash (Vitest)
    Steps:
      1. encrypt("sk-ant-secret", tenantA) → decrypt → assert equals original
      2. Flip one byte of authTag → decrypt → assert THROWS (auth failure)
      3. encrypt same plaintext 1000× → assert all IVs unique (no collision)
      4. encrypt with keyId v1, rotate to v2, decrypt v1 envelope → assert still decrypts via fallback
    Expected Result: GCM integrity + rotation correctness
    Failure Indicators: any silent decrypt of tampered data; duplicate IV
    Evidence: .omo/evidence/task-5-crypto.txt

  Scenario: Cross-tenant decrypt fails (HKDF isolation)
    Tool: Bash (Vitest)
    Steps:
      1. encrypt(secret, tenantA) → attempt decrypt with tenantB context → assert THROWS
      2. Assert no plaintext appears in any captured log line
    Evidence: .omo/evidence/task-5-tenant-isolation.txt
  ```

  **Commit**: YES — `feat(crypto): versioned AES-256-GCM envelope + HKDF` | Files: packages/crypto/** | Pre-commit: `pnpm --filter crypto test`

- [x] 6. packages/db — Drizzle models + tenant-scoped queries + migrations

  **What to do**:
  - Implement query layer over T4 schema: tenant-scoped CRUD for accounts, encrypted_credentials (store via SecretVault from T5), usage_snapshots (upsert latest-wins by client timestamp, EC8), devices, consent_ledger, ingestion_nonces.
  - **Every query takes `tenantId` and filters by it (G6)** — no global queries. Provide a `withTenant(tenantId)` scoped repo to make leakage hard.
  - Migrations runnable on Neon (hosted) and Docker Postgres (self-host). Seed helper for tests (fixture tenant + encrypted keys).

  **Must NOT do**: No cross-tenant query path. No storing decrypted secrets. No business logic (adapters/poll live elsewhere).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: tenant-scoping correctness + crypto integration is security-sensitive data-layer work.
  - **Skills**: [] — Drizzle/SQL.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 1
  - **Blocks**: 8, 18, 19, 20, 25 | **Blocked By**: 4 (schema), 5 (vault)

  **References**:
  - External: `https://orm.drizzle.team/docs/rqb` — Drizzle relational queries + `where` scoping
  - Package: `packages/crypto` (T5 SecretVault), `packages/db` schema (T4)
  - Draft: G6 (tenant filter every query), EC8 (latest-wins idempotency), AS1 (account-centric)
  - WHY: this is the only module that decrypts secrets (via vault) and the only place tenant isolation is enforced at data layer — F1/F4 will audit it.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/db/src/repo.test.ts` created FIRST (against ephemeral Postgres or pglite)
  - [ ] `pnpm --filter db test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Tenant A cannot read Tenant B rows
    Tool: Bash (Vitest + pglite/testcontainer)
    Steps:
      1. Seed tenantA account + tenantB account
      2. `withTenant(A).accounts.list()` → assert returns ONLY A's rows
      3. `withTenant(A).accounts.get(B_account_id)` → assert null/empty (not B's data)
    Expected Result: data-layer tenant isolation
    Evidence: .omo/evidence/task-6-isolation.txt

  Scenario: Credential stored encrypted; snapshot upsert is latest-wins
    Tool: Bash (Vitest)
    Steps:
      1. Store BYO key → assert DB column is ciphertext (starts `enc:v2:`), not plaintext
      2. Upsert snapshot ts=10 then ts=5 (older) → assert stored value is ts=10's (latest-wins)
    Evidence: .omo/evidence/task-6-credstore.txt
  ```

  **Commit**: YES — `feat(db): tenant-scoped models + migrations` | Files: packages/db/** | Pre-commit: `pnpm --filter db test`

- [x] 7. packages/hmac — server verify + client sign (Stripe-style, replay nonce)

  **What to do**:
  - Implement `sign(rawBody, secret, {deviceId})` (client: extension/CLI → returns the 3 push headers incl. `X-Ingest-Device-Id`) and `verify(rawBody, headers, secret, {toleranceSec:300})` (server) using `crypto.createHmac('sha256')` + `timingSafeEqual`. **Verify reads raw bytes — never `JSON.parse` before verify (G3).** The caller resolves `secret` by looking up `headers['X-Ingest-Device-Id']` (the contract selector from T4) — expose a `resolveDeviceSecret(deviceId)` seam so ingestion (T18) injects the db/vault lookup.
  - Replay protection: `deliveryId` (uuid from `X-Ingest-Delivery-Id`) checked against Upstash Redis `SET NX` with 600s TTL → duplicate = reject (EC8). Clock-skew tolerance ±300s (EC7). Dual-secret rotation in verify.
  - Pure, transport-agnostic (used by ingestion-api server + cli/extension clients).

  **Must NOT do**: No `req.json()` before verify. No `==` string compare (timing attack). No JWT.

  **Recommended Agent Profile**:
  - **Category**: `ultrabrain` — Reason: signature/replay correctness is security-critical; subtle bugs (raw-body, timing) are easy.
  - **Skills**: [] — Node crypto.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 1
  - **Blocks**: 18, 21, 22 | **Blocked By**: 4 (contract)

  **References**:
  - External: `https://docs.stripe.com/webhooks#verify-manually` — verification algorithm to mirror
  - External: `https://upstash.com/docs/redis/sdks/ts/commands/generic/set` — `SET key val NX EX` nonce store
  - Package: `packages/hmac` contract (T4)
  - Draft: G3 (raw bytes), EC7 (clock skew ±300s), EC8 (deliveryId idempotency)
  - WHY: this is the trust boundary between user-controlled collectors and the server — must be replay-proof and timing-safe.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/hmac/src/verify.test.ts` created FIRST
  - [ ] `pnpm --filter hmac test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Valid signature passes; tampered/expired/replayed rejected
    Tool: Bash (Vitest, Redis mocked)
    Steps:
      1. sign(body, secret, {deviceId:"dev-1"}) → assert returns all 3 headers incl. X-Ingest-Device-Id → verify (resolveDeviceSecret returns same secret) → assert true
      2. verify with body mutated 1 char → assert false
      3. verify with t older than 300s → assert false (expired)
      4. verify same deliveryId twice → first true, second false (replay)
      5. verify with rotated old secret still in dual-set → assert true
      6. verify when resolveDeviceSecret(deviceId) returns secret for a DIFFERENT device → assert false (wrong device secret)
    Expected Result: exact boolean outcomes per case
    Evidence: .omo/evidence/task-7-hmac.txt

  Scenario: Verify operates on raw bytes (key-order independent)
    Tool: Bash (Vitest)
    Steps:
      1. Sign rawBody `{"b":2,"a":1}`; verify against re-serialized `{"a":1,"b":2}` → assert FALSE (proves raw-byte verify, no re-parse)
    Evidence: .omo/evidence/task-7-rawbytes.txt
  ```

  **Commit**: YES — `feat(hmac): Stripe-style sign/verify + replay nonce` | Files: packages/hmac/** | Pre-commit: `pnpm --filter hmac test`

- [x] 8. packages/auth — Better Auth + organization + device-token plugin

  **What to do**:
  - Configure Better Auth with Drizzle adapter (T6), `organization` plugin (tenant = organization), email/password + TOTP. Each user belongs to an org; session carries `activeOrganizationId` → maps to `tenantId`.
  - Device enrollment (A3): generate one-time pairing code → exchange for a per-device HMAC secret bound to `(tenantId, deviceId)`, stored via vault. Expose `verifyDeviceToken`/`issueDeviceSecret` for ingestion + CLI/extension enrollment.
  - Server-side session+tenant re-validation helper (G6, CVE-2025-29927) — usable inside Server Components/Actions, NOT relying on middleware.

  **Must NOT do**: No Clerk (not self-hostable). No NextAuth. No middleware-as-security. No full RBAC beyond org defaults.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: auth + multi-tenant org wiring + device enrollment is integration-heavy and security-relevant.
  - **Skills**: [] — Better Auth.

  **Parallelization**:
  - **Can Run In Parallel**: YES (after T6)
  - **Parallel Group**: Wave 1 (tail)
  - **Blocks**: 19, 20, 25 | **Blocked By**: 6

  **References**:
  - External: `https://www.better-auth.com/docs/plugins/organization` — org/tenant model
  - External: `https://www.better-auth.com/docs/adapters/drizzle` — Drizzle adapter
  - External: `https://www.better-auth.com/docs/plugins/api-key` — device/api-key token issuance pattern
  - Package: `packages/db` (T6), `packages/crypto` (vault), `packages/hmac` (T7 device secret use)
  - Draft: C3 (Better Auth), A3 (device enrollment), G6 (re-validate in Server Components)
  - WHY: org plugin gives multi-tenancy free; device-token bridges the CLI/extension HMAC enrollment to a tenant.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/auth/src/auth.test.ts` created FIRST
  - [ ] `pnpm --filter auth test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Org-scoped session resolves tenant; device enrollment issues bound secret
    Tool: Bash (Vitest)
    Steps:
      1. Create user+org → sign in → assert session has activeOrganizationId → maps to tenantId
      2. Generate pairing code → exchange → assert per-device HMAC secret issued, bound to (tenantId, deviceId), stored encrypted
      3. verifyDeviceToken(valid) → true; (wrong tenant) → false
    Expected Result: tenant resolution + device binding correct
    Evidence: .omo/evidence/task-8-auth.txt

  Scenario: Re-validation helper rejects forged middleware header (CVE-2025-29927)
    Tool: Bash (Vitest)
    Steps:
      1. Call requireTenant() with a spoofed `x-middleware-subrequest` header, no real session → assert UNAUTHORIZED
    Evidence: .omo/evidence/task-8-cve.txt
  ```

  **Commit**: YES — `feat(auth): Better Auth + organization + device tokens` | Files: packages/auth/** | Pre-commit: `pnpm --filter auth test`

- [x] 9. packages/secret-guard — secret-shape egress denylist (G1)

  **What to do**:
  - Implement `containsSecretShape(payload): {found:boolean, matches:string[]}` scanning for secret-shaped strings: `sk-`, `sk-ant-`, `sess-`, JWT `eyJ...`, Google `ya29.`/`1//`/`AIza`, GitHub `ghp_`/`gho_`. Recurse into nested objects/strings.
  - Provide two enforcement points: `assertNoSecrets(payload)` (server ingestion → throw 422) and `preSendGuard(payload)` (client extension/CLI → refuse to send). This *enforces* "derived numbers only", not just docs.
  - Tunable allowlist for known-safe fields; redaction helper for logs.

  **Must NOT do**: No false-negative-prone loose regex. No network. Don't store/log the matched secret value itself.

  **Recommended Agent Profile**:
  - **Category**: `quick` — Reason: focused, well-scoped pattern-matching utility.
  - **Skills**: [] — regex/util.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 1
  - **Blocks**: 18, 21, 22 | **Blocked By**: 2

  **References**:
  - Draft: G1 (denylist prefixes + dual enforcement), G10 (extension never transmits raw)
  - Package: `packages/shared-schema` (payload types)
  - WHY: this is the codified enforcement of the hybrid trust model — F1/F3 assert captured pushes pass this guard.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/secret-guard/src/guard.test.ts` created FIRST
  - [ ] `pnpm --filter secret-guard test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Detects every secret prefix, passes clean derived metrics
    Tool: Bash (Vitest)
    Steps:
      1. Scan payload containing `sk-ant-abc` nested 3 levels deep → assert found:true, match listed
      2. Scan JWT `eyJhbG...`, `ya29.x`, `AIzaB`, `ghp_x` individually → assert each found
      3. Scan a valid normalized-metric batch (numbers only) → assert found:false
    Expected Result: zero false negatives on known prefixes; clean metrics pass
    Evidence: .omo/evidence/task-9-secretguard.txt

  Scenario: Server assert throws 422-equivalent; client guard refuses
    Tool: Bash (Vitest)
    Steps:
      1. assertNoSecrets(secretPayload) → assert throws typed SecretLeak error
      2. preSendGuard(secretPayload) → assert returns block + does not return payload
    Evidence: .omo/evidence/task-9-enforce.txt
  ```

  **Commit**: YES — `feat(secret-guard): secret-shape egress denylist` | Files: packages/secret-guard/** | Pre-commit: `pnpm --filter secret-guard test`

- [x] 10. packages/poll-governor — budget + jitter + backoff + cache + Retry-After (G8)

  **What to do**:
  - Implement a per-account poll governor: token-bucket budget, exponential backoff with jitter on failure, cache TTL for last result, and honoring upstream `Retry-After`/429 (EC3). Expose `shouldPoll(accountId)` + `recordResult/recordFailure`.
  - Design so the usage-checker does **not** consume the quota it measures: prefer passive header-harvest hooks (from extension/CLI real traffic) over synthetic probes; if a server probe is needed, document using the cheapest token-free call.
  - Pure/in-memory + pluggable store (Redis-backed in prod).

  **Must NOT do**: No unbounded polling. No fixed-interval without jitter (thundering herd). No quota-burning probes by default.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: rate-control logic with backoff/jitter/Retry-After interplay needs care.
  - **Skills**: [] — algorithmic util.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 1
  - **Blocks**: 11, 12, 13, 14, 15 | **Blocked By**: 2

  **References**:
  - External: `https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Retry-After` — Retry-After parsing (sec + HTTP-date)
  - Draft: G8 (poll budget governor), EC3 (don't consume measured quota)
  - WHY: every adapter calls through the governor so aggressive multi-account polling (Gemini×10) never trips provider rate limits or burns quota.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/poll-governor/src/governor.test.ts` created FIRST
  - [ ] `pnpm --filter poll-governor test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Budget caps polls; backoff+jitter on failure; Retry-After respected
    Tool: Bash (Vitest, fake timers)
    Steps:
      1. Exhaust token bucket → assert shouldPoll returns false until refill
      2. recordFailure ×3 → assert backoff delay grows exponentially, with jitter bounded
      3. recordResult with Retry-After:30 → assert shouldPoll false for 30s
    Expected Result: deterministic governance under fake timers
    Evidence: .omo/evidence/task-10-governor.txt

  Scenario: Cache TTL serves last result without new poll
    Tool: Bash (Vitest)
    Steps:
      1. Poll once (cache) → within TTL call → assert served from cache, shouldPoll false
    Evidence: .omo/evidence/task-10-cache.txt
  ```

  **Commit**: YES — `feat(poll-governor): budget/backoff/jitter/cache` | Files: packages/poll-governor/** | Pre-commit: `pnpm --filter poll-governor test`

- [x] 11. adapter-openai — rate-limit headers + Admin/usage (server, official tier)

  **What to do**:
  - Implement `ProviderAdapter` for OpenAI (tier: official, runtime: server). Harvest `x-ratelimit-limit/remaining/reset-requests` and `-tokens` headers → normalized `requests`/`tokens` utilization metrics with `resetAt`. Optional Admin API for configured limits; `/v1/usage` for historical spend (5min lag, confidence:medium).
  - Route all calls through poll-governor (T10). Parse via Zod (drift firewall G7). Multiple accounts per tenant (Pro×2, Plus×2 — but note: these are API keys; ChatGPT Plus *subscription caps* are NOT here, they're the extension collector T17).

  **Must NOT do**: No chat/inference calls to burn quota. No ChatGPT Plus subscription scraping here (that's T17). No storing the key (db does that).

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Reason: well-defined adapter with header parsing + edge cases, moderate effort.
  - **Skills**: [] — HTTP/Zod.

  **Parallelization**:
  - **Can Run In Parallel**: YES (one of 7)
  - **Parallel Group**: Wave 2 (with T12-T17)
  - **Blocks**: 20, 24 | **Blocked By**: 3 (interface), 10 (governor)

  **References**:
  - External: `https://developers.openai.com/api/docs/guides/rate-limits` — `x-ratelimit-*` header names/format (`6m0s` reset)
  - External: `https://developers.openai.com/api/reference/.../rate_limits` — Admin list project rate limits
  - Package: `packages/adapter-core` (T3 interface), `packages/poll-governor` (T10), `packages/shared-schema` (metric)
  - Draft: provider feasibility (OpenAI section), G7 drift, EC3 passive harvest
  - WHY: header reset formats are quirky (`1s`,`6m0s`) — exact parsing matters for countdowns.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/adapters/openai/src/adapter.test.ts` created FIRST (MSW fixtures)
  - [ ] `pnpm --filter adapter-openai test` → PASS

  **QA Scenarios**:
  ```
  Scenario: 200 with headers → normalized metrics; 429 with Retry-After → backoff
    Tool: Bash (Vitest + msw/node)
    Steps:
      1. MSW returns 200 + `x-ratelimit-remaining-tokens: 9000`, `-reset-tokens: 6m0s` → assert metric {metricType:tokens, value:9000, resetAt≈now+6m, source:server, tier:official}
      2. MSW returns 429 + Retry-After:30 → assert adapter records backoff, returns last-good + isStale
      3. MSW returns 200 missing rate headers → assert graceful (no throw), confidence:low
    Expected Result: correct normalization + degradation
    Evidence: .omo/evidence/task-11-openai.txt

  Scenario: Drifted body shape → last-good + stale, no throw (G7)
    Tool: Bash (Vitest)
    Steps:
      1. Feed Admin usage with renamed fields → assert Zod-guarded, returns last-good, drift event emitted
    Evidence: .omo/evidence/task-11-drift.txt
  ```

  **Commit**: YES — `feat(adapter-openai): usage normalization + tests` | Files: packages/adapters/openai/** | Pre-commit: `pnpm --filter adapter-openai test`

- [x] 12. adapter-anthropic-api — anthropic-ratelimit headers + usage_report (server, official tier)

  **What to do**:
  - Implement adapter for Anthropic API keys (tier: official, runtime: server). Harvest `anthropic-ratelimit-requests/tokens/input-tokens/output-tokens-limit|remaining|reset` (RFC3339 reset) → normalized metrics. Admin `usage_report/messages` for historical (API-key traffic only).
  - Through poll-governor + Zod drift firewall. NOTE: Claude **Max subscription** usage is a SEPARATE collector (T16, CLI-side via /api/oauth/usage) — keep them distinct (different tier/source).

  **Must NOT do**: No `/api/oauth/usage` here (that's CLI collector T16). No storing OAuth tokens server-side. No inference calls.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Reason: parallel to T11, header parsing + admin API.
  - **Skills**: [] — HTTP/Zod.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2
  - **Blocks**: 20, 24 | **Blocked By**: 3, 10

  **References**:
  - External: `https://platform.claude.com/docs/en/api/rate-limits` — `anthropic-ratelimit-*` header names (RFC3339 reset)
  - External: `https://platform.claude.com/docs/en/api/admin/usage_report/retrieve_messages` — usage_report
  - Package: adapter-core (T3), poll-governor (T10), shared-schema
  - Draft: provider feasibility (Anthropic API section), AS2 tier mapping
  - WHY: RFC3339 reset timestamps differ from OpenAI's duration strings — separate parsing path.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/adapters/anthropic/src/adapter.test.ts` created FIRST
  - [ ] `pnpm --filter adapter-anthropic test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Headers normalize; tokens-remaining rounding handled
    Tool: Bash (Vitest + msw/node)
    Steps:
      1. MSW 200 + `anthropic-ratelimit-tokens-remaining: 12000`, `-reset: 2026-06-05T22:00:00Z` → assert metric value 12000, resetAt parsed to that instant
      2. MSW 429 → assert backoff + last-good + isStale
      3. usage_report body → assert historical metric, confidence:medium
    Evidence: .omo/evidence/task-12-anthropic.txt

  Scenario: Drift firewall on usage_report shape change
    Tool: Bash (Vitest)
    Steps:
      1. Renamed usage_report field → assert last-good + stale, drift event
    Evidence: .omo/evidence/task-12-drift.txt
  ```

  **Commit**: YES — `feat(adapter-anthropic): usage normalization + tests` | Files: packages/adapters/anthropic/** | Pre-commit: `pnpm --filter adapter-anthropic test`

- [x] 13. adapter-gemini — GCP Cloud Monitoring/Quotas + OAuth refresh (server, official tier)

  **What to do**:
  - Implement Gemini adapter (tier: official, runtime: server). Uses **stored Google OAuth refresh token + GCP service-account JSON** (C4 carve-out, decrypted via vault T5) to call Cloud Monitoring (`quota/rate/net_usage`, `quota/allocation/usage`) and Cloud Quotas API → normalized RPM/TPM/RPD metrics. Refresh access token when expired (EC1: refresh-once→retry→fail-closed).
  - Through poll-governor. Zod drift firewall. Document required GCP IAM (Service Usage Consumer + Monitoring Viewer) for T28.

  **Must NOT do**: No bare-API-key quota attempt (impossible). No storing SA JSON in plaintext (vault only). No silent failure on expired token — fail closed + re-auth CTA.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: 3-layer GCP API + OAuth refresh + token-expiry edge case is the most complex adapter.
  - **Skills**: [] — GCP APIs.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2
  - **Blocks**: 20, 24 | **Blocked By**: 3, 5 (vault for SA), 10

  **References**:
  - External: `https://cloud.google.com/docs/quotas/implement-common-use-cases` — Cloud Monitoring quota metrics
  - External: `https://cloud.google.com/docs/quotas/reference/rest` — Cloud Quotas API quotaInfos
  - External: `https://developers.google.com/identity/protocols/oauth2/web-server#offline` — refresh token exchange
  - Package: adapter-core (T3), crypto vault (T5), poll-governor (T10)
  - Draft: C4 (Gemini carve-out), provider feasibility (Gemini section), EC1 (token expiry)
  - WHY: Gemini is the only adapter needing OAuth refresh + service-account; its complexity is why it's isolated.

  **Acceptance Criteria (TDD)**:
  - [ ] `packages/adapters/gemini/src/adapter.test.ts` created FIRST (MSW mocks Google token + monitoring)
  - [ ] `pnpm --filter adapter-gemini test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Monitoring metrics normalize; expired token refreshes once
    Tool: Bash (Vitest + msw/node)
    Steps:
      1. MSW monitoring returns net_usage timeseries → assert RPM/TPM metrics normalized, source:server, tier:official
      2. MSW token endpoint returns 401 then valid on refresh → assert adapter refreshes once and succeeds
      3. MSW refresh also fails → assert fail-closed: returns stale + re-auth flag, NO crash
    Evidence: .omo/evidence/task-13-gemini.txt

  Scenario: SA JSON used from vault, never logged
    Tool: Bash (Vitest)
    Steps:
      1. Run fetchUsage with vault-stored SA → assert no SA private_key string in captured logs (secret-guard scan)
    Evidence: .omo/evidence/task-13-sa-redaction.txt
  ```

  **Commit**: YES — `feat(adapter-gemini): GCP monitoring + oauth refresh` | Files: packages/adapters/gemini/** | Pre-commit: `pnpm --filter adapter-gemini test`

- [x] 14. adapter-kimi — balance endpoint + 429 inference (server, official tier)

  **What to do**:
  - Implement Moonshot KiMi adapter (tier: official, runtime: server). Call `GET /v1/users/me/balance` → normalized `balance_usd` metric (available/voucher/cash). No remaining-quota headers exist → on 429, parse error body (`current TPM / max TPM`) to infer a `utilization_pct` metric with confidence:low (EC: KiMi inference).
  - Mark `metricType:balance_usd` with provenance note "no live quota". Through poll-governor + Zod.

  **Must NOT do**: No fake "remaining tokens" metric (KiMi doesn't expose it). No summing USD balance with token/utilization metrics (EC5). No inference calls to trigger 429 deliberately.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Reason: simple endpoint but careful provenance/edge handling.
  - **Skills**: [] — HTTP/Zod.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2
  - **Blocks**: 20, 24 | **Blocked By**: 3, 10

  **References**:
  - External: `https://platform.kimi.ai/docs/api/balance` — balance response shape
  - External: `https://platform.kimi.ai/docs/pricing/limits` — tier table + 429 error body format
  - Package: adapter-core (T3), poll-governor (T10)
  - Draft: provider feasibility (KiMi section), AS4 (balance≠quota), EC5
  - WHY: KiMi has no live remaining-quota — UI must show balance with a clear "no live quota" provenance, not a fake gauge.

  **Acceptance Criteria (TDD)**:
  - [x] `packages/adapters/kimi/src/adapter.test.ts` created FIRST
  - [x] `pnpm --filter adapter-kimi test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Balance normalizes; 429 body infers utilization (low confidence)
    Tool: Bash (Vitest + msw/node)
    Steps:
      1. MSW balance 200 {available_balance:49.58} → assert metric {metricType:balance_usd, value:49.58, confidence:high, note:"no live quota"}
      2. MSW 429 body "current TPM: 2M, max TPM: 2M" → assert inferred utilization_pct≈100, confidence:low
    Evidence: .omo/evidence/task-14-kimi.txt

  Scenario: USD balance never aggregated with token metrics
    Tool: Bash (Vitest)
    Steps:
      1. Attempt aggregate(balance_usd, tokens) → assert rejected by schema/util (EC5)
    Evidence: .omo/evidence/task-14-noaggregate.txt
  ```

  **Commit**: YES — `feat(adapter-kimi): balance + 429 inference` | Files: packages/adapters/kimi/** | Pre-commit: `pnpm --filter adapter-kimi test`

- [x] 15. adapter-glm — undocumented quota + drift firewall + kill switch (server, undocumented tier)

  **What to do**:
  - Implement Zhipu GLM adapter (tier: **undocumented**, runtime: server). Call unofficial `GET /api/monitor/usage/quota/limit` (auth header WITHOUT `Bearer` prefix) → normalized session% / weekly% utilization + `resetAt` (epoch ms). Optional model-usage endpoint.
  - **Strongest drift firewall (G7)**: strict Zod parse; on failure → last-good + isStale + drift event; auto-trip per-provider kill switch after N consecutive failures. Mark all metrics confidence:medium, tier:undocumented (UI shows "best-effort/unofficial" badge). Distinguish Coding Plan vs PAYG endpoints.

  **Must NOT do**: No assumption of stability. No silent failure. No mixing Coding Plan + PAYG quotas. Don't present as "official".

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: undocumented endpoint + robust drift/kill-switch handling is the riskiest server adapter.
  - **Skills**: [] — HTTP/Zod.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2
  - **Blocks**: 20, 24 | **Blocked By**: 3, 10

  **References**:
  - External: `https://github.com/robinebers/openusage/blob/main/docs/providers/zai.md` — endpoint shape + auth header quirk
  - External: `https://pypi.org/project/zai-quota/` — reference implementation of the quota call
  - Package: adapter-core (T3 drift contract), poll-governor (T10)
  - Draft: provider feasibility (GLM section), G7 (drift firewall + auto kill-switch), AS2
  - WHY: GLM endpoints are internal/undocumented — they WILL drift; this adapter is the canonical drift-firewall exemplar.

  **Acceptance Criteria (TDD)**:
  - [x] `packages/adapters/glm/src/adapter.test.ts` created FIRST
  - [x] `pnpm --filter adapter-glm test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Quota normalizes; drift trips kill switch after N failures
    Tool: Bash (Vitest + msw/node)
    Steps:
      1. MSW 200 quota body {TOKENS_LIMIT: usage,currentValue,percentage:15,nextResetTime} → assert utilization 15%, tier:undocumented, confidence:medium
      2. MSW returns drifted shape ×N consecutive → assert returns last-good+stale each time, drift events emitted, and after N the kill switch trips (subsequent call short-circuits, MSW sees 0 requests)
    Expected Result: graceful degradation + auto-disable
    Evidence: .omo/evidence/task-15-glm.txt

  Scenario: Auth header has NO Bearer prefix
    Tool: Bash (Vitest)
    Steps:
      1. Inspect outgoing request (MSW) → assert Authorization is raw key, not `Bearer ...`
    Evidence: .omo/evidence/task-15-authheader.txt
  ```

  **Commit**: YES — `feat(adapter-glm): undocumented quota + drift firewall` | Files: packages/adapters/glm/** | Pre-commit: `pnpm --filter adapter-glm test`

- [x] 16. collector-claude-oauth — /api/oauth/usage reader (CLI-side, undocumented-local tier)

  **What to do**:
  - Implement a **CLI-side** collector (runtime: cli, tier: undocumented-local) that reads the local Claude Code OAuth token from `~/.claude/.credentials.json` and calls `GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer <oat>` + `anthropic-beta: oauth-2025-04-20` → normalized `five_hour`/`seven_day` (+sonnet/opus) utilization + `resetAt`. Also parse `anthropic-ratelimit-unified-*` headers if present.
  - Output: NormalizedMetric[] to be pushed (by T21) — **the raw OAuth token NEVER leaves the machine** (G10). Zod drift firewall. Token expiry → mark stale + re-auth hint (EC1).

  **Must NOT do**: Do NOT run server-side. Do NOT transmit the OAuth token to the server (only derived numbers). Do NOT store the token anywhere new.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: undocumented endpoint + local credential handling + strict no-egress invariant.
  - **Skills**: [] — HTTP/Zod/fs.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2
  - **Blocks**: 21 | **Blocked By**: 3

  **References**:
  - External: `https://github.com/nsanden/claude-rate-monitor` — /api/oauth/usage shape + beta header
  - External: `https://github.com/anthropics/claude-code/issues/34199` — endpoint behavior/headers
  - Package: adapter-core (T3), secret-guard (T9 to self-verify no token in output)
  - Draft: provider feasibility (Anthropic OAuth section), Oracle verdict (client-only Claude usage), G10
  - WHY: this is THE mechanism that delivers Claude Max usage while keeping the token off the server — the hybrid model's centerpiece.

  **Acceptance Criteria (TDD)**:
- [x] `packages/collectors/claude-oauth/src/collector.test.ts` created FIRST (MSW + fixture creds)
- [x] `pnpm --filter collector-claude test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Reads local token, returns utilization, token never in output
    Tool: Bash (Vitest + msw/node, isolated HOME)
    Steps:
      1. Seed fixture ~/.claude/.credentials.json; MSW /api/oauth/usage returns {five_hour:{utilization:35,resets_at},seven_day:{utilization:14,...}}
      2. Run collector → assert metrics {utilization_pct:35, resetAt, source:cli, tier:undocumented}
      3. Run secret-guard over the produced metric batch → assert NO `sk-ant-oat` / bearer token present
    Expected Result: usage extracted, zero token egress
    Evidence: .omo/evidence/task-16-claude.txt

  Scenario: Expired/invalid token → stale + re-auth hint
    Tool: Bash (Vitest)
    Steps:
      1. MSW returns 401 → assert collector returns isStale + reauth flag, no crash
    Evidence: .omo/evidence/task-16-expired.txt
  ```

  **Commit**: YES — `feat(collector-claude): oauth/usage reader` | Files: packages/collectors/claude-oauth/** | Pre-commit: `pnpm --filter collector-claude test`

- [x] 17. collector-chatgpt-scrape — DOM extractor (extension-side, disallowed tier, best-effort)

  **What to do**:
  - Implement the scrape logic as a **package** `packages/collectors/chatgpt-scrape` (filter name `collector-chatgpt`, runtime: extension, tier: **disallowed/best-effort**) that extracts ChatGPT Plus usage indicators from the chatgpt.com DOM (e.g., limit notification text) → normalized `utilization_pct` metric, confidence:low, tier:disallowed, source:extension. Tested ONLY against **static fixture HTML** mimicking the DOM.
  - Versioned DOM fixtures; on unknown/changed DOM → graceful degrade to stale (no crash). This package is **imported ONLY by `apps/extension`** and is **never importable by `apps/web`/`apps/ingestion-api`** — enforced by the boundary test (T23, G2). Explicit best-effort labeling.

  **Must NOT do**: Do NOT gold-plate (Must NOT Have). Do NOT extract message content. Do NOT send raw cookies/DOM (only the derived number). Do NOT let `apps/web`/server import this package (boundary test fails the build if so).

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Reason: fragile DOM scraping with graceful-degradation handling; deliberately minimal.
  - **Skills**: [] — DOM parsing.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2
  - **Blocks**: 22 | **Blocked By**: 3

  **References**:
  - Draft: provider feasibility (ChatGPT Plus impossibility → scrape-only), G2 (tier isolation), G10 (no raw egress), Must NOT Have (no gold-plating)
  - Package: adapter-core (T3), secret-guard (T9)
  - WHY: ChatGPT Plus caps have no API — this is the only path, and it's intentionally fragile/isolated so it can be killed without touching the core.

  **Acceptance Criteria (TDD)**:
- [x] `packages/collectors/chatgpt-scrape/src/extract.test.ts` created FIRST (fixture HTML)
- [x] `pnpm --filter collector-chatgpt test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Extracts usage from fixture DOM; unknown DOM degrades gracefully
    Tool: Bash (Vitest + jsdom)
    Steps:
      1. Load fixture HTML with "You've reached your GPT-5 limit ... resets 3:00 PM" → assert extracted utilization_pct + resetAt, tier:disallowed, confidence:low
      2. Load fixture with changed/unknown DOM → assert returns isStale, no throw
      3. secret-guard over output → assert no cookie/token strings
    Expected Result: best-effort extraction + safe degradation
    Evidence: .omo/evidence/task-17-chatgpt.txt
  ```

  **Commit**: YES — `feat(collector-chatgpt): DOM scrape extractor` | Files: packages/collectors/chatgpt-scrape/** | Pre-commit: `pnpm --filter collector-chatgpt test`

- [x] 18. apps/ingestion-api — HMAC verify + nonce replay + secret-guard + snapshot write

  **What to do**:
  - Next.js Route Handler (Node runtime) `POST /api/ingest`: read `req.text()` raw FIRST (G3); read `X-Ingest-Device-Id` (the T4 contract selector), look up the `devices` row → resolve `(tenantId, deviceId)` + decrypt that device's HMAC secret via vault (T5/T6); pass it as `resolveDeviceSecret` to `verify()` (T7). Unknown deviceId → 401. Then check nonce replay (`X-Ingest-Delivery-Id` in Redis), enforce freshness (300s). Then `assertNoSecrets` (T9 → 422 if secret-shaped). Then Zod-parse the push-batch (T2) and upsert usage_snapshots scoped to the resolved device's `tenantId` (T6, latest-wins EC8).
  - Return exact status codes: 200 ok, 401 bad/unknown-device sig, 409 replay, 400 stale/skew, 422 secret-leak, 400 schema-invalid. Structured redacted logging (no raw body with secrets).

  **Must NOT do**: No `req.json()` before verify. No trusting any tenant value from the payload — tenant comes ONLY from the resolved `deviceId` row. No storing raw payload if secret-shaped. No cross-tenant write. No inference proxying.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: security-critical trust boundary integrating crypto/hmac/guard/db.
  - **Skills**: [] — Next.js route + integration.

  **Parallelization**:
  - **Can Run In Parallel**: YES (after deps)
  - **Parallel Group**: Wave 3
  - **Blocks**: 24, 25, 26, 27 | **Blocked By**: 6 (db), 7 (hmac), 9 (secret-guard)

  **References**:
  - External: `https://nextjs.org/docs/app/building-your-application/routing/route-handlers` — Route Handler, `request.text()`, runtime config
  - Package: hmac (T7), secret-guard (T9), db (T6), shared-schema (T2)
  - Draft: G3 (raw bytes), G1 (secret-guard 422), EC8 (latest-wins), G6 (tenant scope)
  - WHY: this endpoint is where extension/CLI pushes land — the single most security-sensitive HTTP surface.

  **Acceptance Criteria (TDD)**:
  - [x] `apps/ingestion-api/src/ingest.test.ts` (integration) created FIRST
  - [x] `pnpm --filter ingestion-api test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Full status-code matrix via real HTTP
    Tool: Bash (curl against test server)
    Steps:
      1. Valid HMAC + known X-Ingest-Device-Id + fresh + clean metrics → curl → assert 200, snapshot row written to that device's tenant
      2. Mutate body, keep sig → assert 401
      3. Unknown/absent X-Ingest-Device-Id → assert 401 (no secret to resolve)
      4. Replay same delivery-id → assert 409
      5. t older than 300s → assert 400
      6. Payload containing `sk-ant-xxx` (valid sig) → assert 422, NO row written
      7. Schema-invalid metric → assert 400
    Expected Result: exact codes 200/401/401/409/400/422/400
    Evidence: .omo/evidence/task-18-ingest-curl.txt

  Scenario: Cross-tenant write blocked
    Tool: Bash (Vitest integration)
    Steps:
      1. Device enrolled to tenantA pushes metric tagged tenantB accountId → assert rejected/scoped to A only
    Evidence: .omo/evidence/task-18-tenant.txt
  ```

  **Commit**: YES — `feat(ingestion): HMAC verify + nonce + secret-guard + snapshot` | Files: apps/ingestion-api/** | Pre-commit: `pnpm --filter ingestion-api test`

- [x] 19. apps/web — dashboard UI (cards, bars, countdowns, stale/provenance, empty/outage)

  **What to do**:
  - Build the Next.js dashboard UI: per-account cards grouped by provider (handle Gemini×10 grouping/pagination EC12), utilization bars, live reset countdowns (computed from `resetAt` in UTC, rendered local, DST-safe EC6), and **provenance/stale badges** (official vs undocumented vs disallowed; "last checked"; "best-effort"). Empty state, loading, and **partial-outage** rendering (one adapter stale → its card shows stale, others render — EC4).
  - Read snapshots via SWR from server (no polling on render, A5). Account switcher UI showing active API key per provider (the switch action is handled by CLI T21 / copy fallback C1). Responsive, accessible.

  **Must NOT do**: No data fetching that triggers provider polls on render. No historical charts (Must NOT Have). No alerting UI. No raw secret display (mask keys).

  **Recommended Agent Profile**:
  - **Category**: `visual-engineering` — Reason: UI/UX, layout, data-viz, responsive/accessible dashboard.
  - **Skills**: [`frontend-ui-ux`] — dashboard visual design + component craft. [`web-design-guidelines`] — accessibility/UX audit overlap.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 3
  - **Blocks**: 27 | **Blocked By**: 6 (db read), 8 (auth/session)

  **References**:
  - Package: shared-schema (T2 provenance fields), db (T6 read), auth (T8 session→tenant)
  - External: `https://swr.vercel.app/docs/getting-started` — SWR snapshot reads
  - Draft: G11 (provenance render), EC4 (partial outage), EC6 (timezone/rolling), EC12 (large tenant)
  - WHY: provenance/stale badges are a hard requirement (trust visibility) — undocumented data must look different from official.

  **Acceptance Criteria**:
  - [x] `apps/web/src/**/*.test.tsx` (component) created FIRST for card/badge logic
  - [x] `pnpm --filter web test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Dashboard renders cards, bars, countdowns, provenance badges
    Tool: Playwright (channel:'chromium') + @msw/playwright
    Preconditions: seed DB with fixture tenant + snapshots (official OpenAI, undocumented GLM, disallowed ChatGPT)
    Steps:
      1. Sign in as fixture user → navigate /dashboard
      2. assert `.account-card[data-provider="openai"]` shows utilization bar with value
      3. assert GLM card has `[data-tier="undocumented"]` "best-effort" badge; ChatGPT card "disallowed/best-effort"
      4. assert reset countdown text present and decreasing (fixed clock)
      5. screenshot
    Expected Result: all provenance states visually distinct
    Evidence: .omo/evidence/task-19-dashboard.png

  Scenario: Partial outage + empty state
    Tool: Playwright
    Steps:
      1. Seed one adapter snapshot stale/missing → assert that card shows "stale/last-checked", others render normally
      2. New tenant, no snapshots → assert empty-state CTA
    Evidence: .omo/evidence/task-19-outage.png
  ```

  **Commit**: YES — `feat(web): dashboard UI` | Files: apps/web/src/app, components | Pre-commit: `pnpm --filter web test`

- [x] 20. apps/web server — poll cron handlers + adapter wiring + tenant re-validate

  **What to do**:
  - Wire the 5 server adapters (T11-T15) behind a typed registry (hardcoded, no plugin loader). Implement Vercel Cron handler `GET /api/cron/poll` (Node runtime) that, per tenant/account, pulls credentials via vault, calls adapters through poll-governor, and writes snapshots (T6). Server Actions/Components re-validate session+tenant (G6, CVE-2025-29927) — not middleware.
  - Credential management endpoints: add/rotate/delete BYO API key + Gemini OAuth connect (refresh token + SA upload, C4) stored encrypted. `Promise.allSettled` across adapters (EC4 partial outage).

  **Must NOT do**: No polling on page render (cron/QStash only). No middleware-as-auth. No inference proxy. No plugin framework.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: orchestration of adapters + cron + credential lifecycle + tenant security.
  - **Skills**: [] — Next.js server.

  **Parallelization**:
  - **Can Run In Parallel**: YES (heavy deps)
  - **Parallel Group**: Wave 3
  - **Blocks**: 24, 26, 27 | **Blocked By**: 6, 8, 11, 12, 13, 14, 15

  **References**:
  - External: `https://vercel.com/docs/cron-jobs` — cron handler + schedule
  - Package: all server adapters (T11-15), db (T6), auth (T8), poll-governor (T10), crypto (T5)
  - Draft: A4/A5 (Node runtime, cron not render), G6 (re-validate), EC4 (allSettled), C4 (Gemini connect)
  - WHY: this is the server-side data pipeline; isolation failures here (tenant, partial outage) are high-impact.

  **Acceptance Criteria (TDD)**:
  - [x] `apps/web/src/server/poll.test.ts` (integration, MSW) created FIRST
  - [x] `pnpm --filter web test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Cron poll writes snapshots for all official adapters (MSW), partial outage tolerated
    Tool: Bash (Vitest integration, MSW for 5 providers)
    Steps:
      1. Seed tenant with OpenAI+Anthropic+Gemini+KiMi+GLM creds; MSW returns good for 4, 5xx for 1
      2. Invoke cron handler directly → assert 4 fresh snapshots written, 1 marked stale, handler returns 200 (allSettled)
      3. Assert MSW shows calls routed via governor (rate-limited, not unbounded)
    Evidence: .omo/evidence/task-20-cron.txt

  Scenario: Gemini connect stores encrypted refresh token + SA; re-validate blocks spoof
    Tool: Bash (curl + Vitest)
    Steps:
      1. POST gemini connect with fixture refresh token + SA JSON → assert stored as `enc:v2:` ciphertext
      2. Call a protected Server Action with spoofed middleware header, no session → assert rejected (G6)
    Evidence: .omo/evidence/task-20-gemini-connect.txt
  ```

  **Commit**: YES — `feat(web): poll cron + adapter wiring + tenant guard` | Files: apps/web/src/server, api/cron | Pre-commit: `pnpm --filter web test`

- [x] 21. apps/cli — local collector + active-key write + device enroll

  **What to do**:
  - Build the local CLI agent (`apps/cli`, distributed via npm/`npx`). Commands:
    - `enroll` — paste pairing code → store per-device HMAC secret + `deviceId` (T8/T7); all subsequent pushes send the 3 contract headers incl. `X-Ingest-Device-Id`.
    - `collect` — run THREE local cred-reader collectors, each Zod-guarded (T3 drift firewall), normalize → sign batch (T7, with deviceId) → preSendGuard (T9) → push to ingestion (T18):
      1. **Claude** via `collector-claude` (T16): `~/.claude/.credentials.json` → `/api/oauth/usage`.
      2. **Codex** (`apps/cli/src/collectors/codex.ts`): read Codex CLI OAuth creds at `~/.codex/auth.json` (access/refresh token minted by Codex login) → call the Codex usage endpoint `https://chatgpt.com/backend-api/codex/usage` (or the rate-limit fields returned on `.../responses`) with `Authorization: Bearer <token>` → normalize 5h/weekly utilization. tier:undocumented-local, source:cli. Token NEVER leaves machine (G10).
      3. **Gemini CLI** (`apps/cli/src/collectors/gemini-cli.ts`): read Gemini CLI OAuth creds at `~/.gemini/oauth_creds.json` → call Code Assist usage backend `https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist` (the same backend the Gemini CLI uses) with the user's OAuth token → normalize daily/quota utilization. tier:undocumented-local, source:cli. Refresh-once→persist on 401 (EC1).
    - `switch <provider> <accountLabel>` — **C1: write the active API key into a provider-specific local config**, using a small per-provider writer with a generic `.env` fallback: OpenAI/Codex → `~/.codex/config.toml` (or `OPENAI_API_KEY` in project `.env`), Anthropic → `~/.claude/settings.json` (or `ANTHROPIC_API_KEY`), Gemini → `GEMINI_API_KEY` in project `.env`, others → project `.env`. Read-back verify after write.
  - Isolated-HOME-safe (no global mutation in tests). Graceful per-collector: missing creds → that collector reports "not found" and is skipped (others still run); `collect` with NO creds at all → exit 1 + "No credentials found". Token expiry → refresh→persist (EC1) or stale.

  **Must NOT do**: Do NOT send raw tokens/keys to server (preSendGuard blocks). Do NOT write secrets to logs. Do NOT require server for `switch` (local op). Do NOT hard-fail the whole `collect` if one provider's CLI isn't installed — degrade gracefully. No desktop GUI.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: local fs + cred handling + push pipeline + active-key write with strict no-egress.
  - **Skills**: [] — Node CLI/fs.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 3
  - **Blocks**: 27 | **Blocked By**: 7 (hmac), 9 (guard), 16 (claude collector)

  **References**:
  - Package: hmac (T7 sign w/ deviceId), secret-guard (T9 preSend), collector-claude (T16), shared-schema (T2)
  - External (Codex): `https://github.com/openai/codex` — Codex CLI stores OAuth creds at `~/.codex/auth.json`; usage/rate-limit surfaced via `chatgpt.com/backend-api/codex/*`
  - External (Gemini CLI): `https://github.com/google-gemini/gemini-cli` — creds at `~/.gemini/oauth_creds.json`; `cloudcode-pa.googleapis.com` Code Assist backend
  - Draft: C1 (active-key write to local config), A3 (device enroll → deviceId header), G10 (no raw egress), EC1 (token refresh persist), AS2 (CLI-side tier mapping)
  - WHY: `switch` is the concrete meaning of "auth switching" for API keys (C1) — it mutates LOCAL config, server never proxies. The 3 collectors deliver the subscription usage promised in the deliverables.

  **Acceptance Criteria (TDD)**:
  - [x] `apps/cli/src/**/*.test.ts` (integration, async spawn, isolated HOME) created FIRST, with a dedicated test file per collector (`codex.test.ts`, `gemini-cli.test.ts`)
  - [x] `pnpm --filter cli test` → PASS

  **QA Scenarios**:
  ```
  Scenario: collect reads ALL THREE local creds → pushes signed derived metrics (no secret egress)
    Tool: Bash (Vitest integration, isolated HOME, MSW for all 3 provider endpoints + ingestion)
    Steps:
      1. Seed fixtures: ~/.claude/.credentials.json, ~/.codex/auth.json, ~/.gemini/oauth_creds.json; MSW stubs /api/oauth/usage, codex usage, cloudcode-pa loadCodeAssist
      2. Run `cli collect` via async spawn → capture push body to mock ingestion
      3. assert push has all 3 headers incl. X-Ingest-Device-Id, valid HMAC, Zod-valid metrics from all 3 sources (source:cli)
      4. Run secret-guard over captured body → assert NO `sk-`/`oat`/`ya29.`/bearer strings (zero token egress, G10)
    Evidence: .omo/evidence/task-21-collect.txt

  Scenario: Per-collector graceful degradation (one CLI absent)
    Tool: Bash (Vitest integration, isolated HOME)
    Steps:
      1. Seed ONLY ~/.claude creds (no ~/.codex, no ~/.gemini) → run `cli collect`
      2. assert Claude metric pushed; Codex+Gemini reported "not found" and skipped; exit 0 (partial success)
      3. Seed NO creds at all → run `cli collect` → assert exit 1 + "No credentials found"
    Evidence: .omo/evidence/task-21-degrade.txt

  Scenario: Codex/Gemini expired token → refresh-once→persist; else stale
    Tool: Bash (Vitest, MSW)
    Steps:
      1. ~/.codex/auth.json expired; MSW returns 401 then 200 on refresh → assert refreshed token persisted back to ~/.codex/auth.json, metric collected
      2. ~/.gemini refresh also fails → assert that collector returns isStale+reauth flag, no crash, Claude/Codex still pushed
    Evidence: .omo/evidence/task-21-refresh.txt

  Scenario: switch writes active key to provider-specific local config; read-back verifies
    Tool: Bash (interactive_bash, isolated HOME)
    Steps:
      1. Seed two OpenAI keys (labels A,B). Run `cli switch openai B`
      2. Read ~/.codex/config.toml (or project .env fallback) → assert it now contains key B's value
      3. Run `cli switch openai A` → assert config updated to A
      4. Run `cli switch anthropic <label>` → assert ~/.claude/settings.json (or ANTHROPIC_API_KEY) updated
    Expected Result: local active-key mutation works per-provider, both directions
    Evidence: .omo/evidence/task-21-switch.txt
  ```

  **Commit**: YES — `feat(cli): local collector + active-key write + enroll` | Files: apps/cli/** | Pre-commit: `pnpm --filter cli test`

- [x] 22. apps/extension — MV3 host: web-usage collectors + cookie-swap switch + push + SW resume

  **What to do**:
  - Build the Chrome MV3 extension (WXT) that HOSTS the primary collectors and pushes their output. Features: (1) **run the PRIMARY web-usage collectors** — import `collector-claude-web` (T29) on claude.ai tabs and `collector-chatgpt-web` (T30) on chatgpt.com tabs to read structured usage via session; fall back to `collector-chatgpt` DOM scraper (T17) only when T30's JSON endpoint is unavailable; (2) **web-UI account session switching** via cookie snapshot/restore (`chrome.cookies` getAll/remove/set on chatgpt.com/claude.ai/gemini, then reload) — the ONLY place this is possible (also the primitive reused by the T31 sweep); (3) sign each collected batch with deviceId (T7) → preSendGuard (T9) → push to ingestion (T18) sending all 3 contract headers incl. `X-Ingest-Device-Id`; (4) `enroll` via pairing code (device secret + `deviceId` in `chrome.storage`, encrypted via Web Crypto AES-GCM — extension cannot use Node `crypto` from `packages/crypto`, so it uses the browser SubtleCrypto equivalent).
  - SW 30s-termination resilience: persist collect/scrape progress to `chrome.storage`, resume (EC11). Extension hygiene (G10): never persist raw cookies beyond swap op, never transmit them. Tier-isolated: `apps/extension` may import `collector-claude-web`/`collector-chatgpt-web`/`collector-chatgpt`, but `apps/web`/`apps/ingestion-api` must NOT (enforced by T23, G2).

  **Must NOT do**: Do NOT send cookies/tokens to server (only derived numbers). Do NOT prefer DOM scraping over the JSON-endpoint collectors. Do NOT persist raw cookies in plaintext. Do NOT import web/server packages that would pull risky code into the web bundle. Do NOT extract chat content.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Reason: MV3 + cookie API + content script + push pipeline; fragile surfaces need care.
  - **Skills**: [] — WebExtension MV3.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 3
  - **Blocks**: 27, 31 | **Blocked By**: 7 (hmac), 9 (guard), 17 (DOM fallback), 29 (claude-web), 30 (chatgpt-web)

  **References**:
  - External: `https://wxt.dev/guide/introduction.html` — WXT MV3 project + build
  - External: `https://developer.chrome.com/docs/extensions/reference/api/cookies` — cookies getAll/set/remove
  - Package: hmac (T7), secret-guard (T9), collector-claude-web (T29), collector-chatgpt-web (T30), collector-chatgpt (T17 fallback)
  - Draft: Interpretation 1 research (cookie-swap pattern, extension-only), G10 (hygiene), EC11 (SW resume), G2 (isolation)
  - WHY: the extension is the host runtime for the PRIMARY session-based usage collectors and the only place web-UI account switching is possible.

  **Acceptance Criteria**:
  - [x] `apps/extension/src/**/*.test.ts` (unit, jsdom) created FIRST + Playwright E2E
  - [x] `pnpm --filter extension test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Extension loads; cookie-swap switches account on fixture domain; scrape pushes derived-only
    Tool: Playwright (channel:'chromium', launchPersistentContext, --load-extension)
    Preconditions: local test server serving fixture chatgpt-like HTML + mock ingestion; extension built
    Steps:
      1. Launch persistent context with extension; resolve extension id from service-worker URL
      2. Save "Account A" cookie snapshot on fixture domain; switch to "Account B" (set different cookie); reload → assert page reflects B
      3. Trigger scrape on fixture DOM → capture push to mock ingestion via context.route()
      4. assert captured push body passes secret-guard (NO cookie/token), contains utilization metric
    Expected Result: switch works on fixture; only derived numbers leave the browser
    Evidence: .omo/evidence/task-22-extension.png + task-22-push.txt

  Scenario: Unknown DOM + SW termination resume
    Tool: Playwright
    Steps:
      1. Load unknown-DOM fixture → assert scrape degrades to stale, no crash
      2. Simulate SW restart mid-scrape → assert progress restored from chrome.storage (no duplicate/garbage push)
    Evidence: .omo/evidence/task-22-resume.txt
  ```

  **Commit**: YES — `feat(extension): cookie-swap switch + scrape push` | Files: apps/extension/** | Pre-commit: `pnpm --filter extension test`

- [x] 23. tier-isolation boundary test (G2 dependency-cruiser / no-restricted-imports)

  **What to do**:
  - Add a build-time architectural boundary test ensuring **risky-tier code (collector-chatgpt T17, extension cookie-swap, any `disallowed`/`undocumented-local` collector) is physically un-importable from `apps/web` and `apps/ingestion-api`**. Use `dependency-cruiser` rules + ESLint `no-restricted-imports`.
  - Wire into CI (`turbo run lint`/a dedicated `arch:check`). Failing import → build fails. Also assert risky code is absent from the web production bundle (bundle-scan).

  **Must NOT do**: No runtime-only check (must be build/CI gate). Don't whitelist exceptions for convenience.

  **Recommended Agent Profile**:
  - **Category**: `quick` — Reason: focused config + CI wiring.
  - **Skills**: [] — tooling.

  **Parallelization**:
  - **Can Run In Parallel**: YES (only needs skeleton)
  - **Parallel Group**: Wave 3
  - **Blocks**: (gates all apps) | **Blocked By**: 1

  **References**:
  - External: `https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md` — forbidden dependency rules
  - Draft: G2 (build-time tier isolation), Oracle (per-provider isolation/kill switch)
  - WHY: this codifies the hybrid trust boundary as an enforceable gate — F1/F4 rely on it.

  **Acceptance Criteria**:
  - [x] `dependency-cruiser` config + test created
  - [x] `pnpm arch:check` → PASS on clean tree (`pnpm boundary` → no violations)

  **QA Scenarios**:
  ```
  Scenario: Forbidden import fails the gate
    Tool: Bash
    Steps:
      1. Run `pnpm arch:check` on clean tree → assert exit 0
      2. Temporarily add `import { scrape } from 'collector-chatgpt'` into apps/web → run `pnpm arch:check` → assert exit non-zero with a clear rule violation message → revert
    Expected Result: boundary is enforced at CI, not just documented
    Evidence: .omo/evidence/task-23-arch.txt

  Scenario: Web production bundle excludes risky code
    Tool: Bash
    Steps:
      1. `pnpm --filter web build` → grep bundle for a unique scrape-module marker string → assert NOT present
    Evidence: .omo/evidence/task-23-bundle.txt
  ```

  **Commit**: YES — `test(repo): tier-isolation import boundary` | Files: .dependency-cruiser.cjs, eslint rules, CI | Pre-commit: `pnpm arch:check`

- [x] 24. kill switches + consent ledger (G7, G9) wired across adapters/collectors

  **What to do**:
  - Implement a per-provider/per-tier **kill switch** registry (config + DB-backed override) checked by every adapter/collector before any network call (short-circuit → disabled/stale, 0 requests). Auto-trip on N consecutive drift/parse failures (G7, from T15 pattern) → emit event + flip switch.
  - Implement the **consent ledger** (G9): risky-tier collectors (GLM undocumented, Claude-oauth, ChatGPT-scrape, cookie-swap) refuse to run unless a `(consentVersion, timestamp)` record exists for that tenant/provider. Expose consent grant/revoke + check.

  **Must NOT do**: No risky collection without recorded consent. No global kill switch that can't isolate one provider. No silent auto-trip without event.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: cross-cutting safety mechanism touching all adapters + DB + events.
  - **Skills**: [] — integration.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 4
  - **Blocks**: 28 | **Blocked By**: 15 (drift pattern), 18 (ingestion), 20 (poll wiring)

  **References**:
  - Package: adapter-core (T3 killSwitchKey), db (T6 consent_ledger), all adapters/collectors
  - Draft: G7 (auto-trip), G9 (consent ledger), Oracle (per-provider kill switch)
  - WHY: aggressive ToS posture REQUIRES the ability to disable one fragile/risky integration instantly without destabilizing the rest.

  **Acceptance Criteria (TDD)**:
  - [x] `packages/kill-consent/src/*.test.ts` created FIRST
  - [x] `pnpm --filter kill-consent test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Kill switch disables one provider; others unaffected; auto-trip on drift
    Tool: Bash (Vitest integration, MSW)
    Steps:
      1. Disable GLM switch → run poll → assert GLM short-circuits (MSW 0 GLM requests), OpenAI still polls
      2. Feed GLM N consecutive drifts → assert switch auto-trips + event emitted
    Evidence: .omo/evidence/task-24-killswitch.txt

  Scenario: Risky collector refuses without consent
    Tool: Bash (Vitest)
    Steps:
      1. No consent record → run Claude-oauth collector → assert refused with "consent required"
      2. Grant consent → assert runs; revoke → assert refuses again
    Evidence: .omo/evidence/task-24-consent.txt
  ```

  **Commit**: YES — `feat(core): kill switches + consent ledger` | Files: packages/kill-consent, adapter wiring | Pre-commit: `pnpm --filter kill-consent test`

- [x] 25. deletion/export flows + token revocation fail-closed (EC10)

  **What to do**:
  - Implement per-tenant **data deletion** (purge accounts, encrypted_credentials, usage_snapshots, devices, consent) and **data export** (JSON of accounts + snapshots, secrets excluded). Account/credential revocation mid-poll → stop polling that account, purge its snapshots, fail closed (EC10).
  - Server Actions/Route Handlers, tenant-scoped (G6). Confirmation + audit log (redacted).

  **Must NOT do**: No export of raw secrets. No partial-delete leaving orphaned ciphertext. No cross-tenant deletion. No soft-delete that retains plaintext.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-high` — Reason: data-lifecycle correctness + tenant safety, moderate complexity.
  - **Skills**: [] — Next.js server + db.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 4
  - **Blocks**: 28 | **Blocked By**: 6 (db), 8 (auth), 18 (ingestion)

  **References**:
  - Package: db (T6), auth (T8 tenant scope)
  - Draft: EC10 (revocation fail-closed), Oracle (deletion/export flows), G6
  - WHY: holding many users' credentials demands clean revoke+purge (privacy + breach hygiene).

  **Acceptance Criteria (TDD)**:
  - [x] `apps/web/src/server/data-rights.test.ts` created FIRST
  - [x] `pnpm --filter web test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Delete purges all tenant data; export excludes secrets
    Tool: Bash (Vitest integration + curl)
    Steps:
      1. Seed tenant with creds+snapshots+devices → call delete → assert ALL rows gone (accounts/creds/snapshots/devices/consent)
      2. Call export → assert JSON has accounts+snapshots, assert secret-guard finds NO secret strings in export
    Evidence: .omo/evidence/task-25-datarights.txt

  Scenario: Revoke account mid-poll fails closed
    Tool: Bash (Vitest)
    Steps:
      1. Revoke an account → trigger poll → assert no poll for it, snapshots purged, no error leaked
    Evidence: .omo/evidence/task-25-revoke.txt
  ```

  **Commit**: YES — `feat(web): deletion/export + revocation fail-closed` | Files: apps/web/src/server/data-rights | Pre-commit: `pnpm --filter web test`

- [x] 26. redacted observability (pino + redaction) + collector health/drift alerts

  **What to do**:
  - Add structured logging (pino) with a **redaction layer** that strips secret-shaped values (reuse secret-guard T9 patterns) from ALL log output across apps. Add collector/adapter **health surface**: last-success, consecutive-failure count, drift-event log, kill-switch state — exposed via an internal `/api/health` (tenant-admin) + logged.
  - In-app health indicators feed the dashboard "stale/last-checked" (no external alerting integrations v1 — Must NOT Have).

  **Must NOT do**: No raw secret/token/cookie/full-upstream-response in logs (G: never log raw). No email/Slack alerting (Must NOT Have). No PII in logs.

  **Recommended Agent Profile**:
  - **Category**: `unspecified-low` — Reason: cross-cutting wiring, lower complexity.
  - **Skills**: [] — logging.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 4
  - **Blocks**: 28 | **Blocked By**: 18, 20

  **References**:
  - External: `https://getpino.io/#/docs/redaction` — pino redaction paths
  - Package: secret-guard (T9 patterns), all adapters (health hooks)
  - Draft: "never log raw secrets", G7 (drift events), collector health/alert
  - WHY: undocumented endpoints WILL drift — observability is how operators notice before users do.

  **Acceptance Criteria (TDD)**:
  - [x] `packages/observability/src/redact.test.ts` created FIRST
  - [x] `pnpm --filter observability test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Redaction strips secrets from logs; health reports drift/kill state
    Tool: Bash (Vitest)
    Steps:
      1. Log an object containing `sk-ant-xxx` + a cookie → assert output has them redacted (`[REDACTED]`), original absent
      2. Simulate 3 drift events on GLM → assert /api/health shows GLM consecutive-failures:3 + kill state
    Evidence: .omo/evidence/task-26-observability.txt
  ```

  **Commit**: YES — `feat(core): redacted observability + drift alerts` | Files: packages/observability, health route | Pre-commit: `pnpm --filter observability test`

- [x] 27. E2E acceptance suites (web Playwright + extension + CLI integration, MSW)

  **What to do**:
  - Author the cross-surface E2E acceptance suites tying everything together with MSW mock providers + mock ingestion: (1) **PRIMARY flow** — extension runs the web-usage collectors (T29 claude-web, T30 chatgpt-web) on fixture authenticated tabs → multi-account sweep (T31) across 3 fixture accounts → push → ingestion → **usage-first dashboard (T32) renders per-account 5h/7d utilization**; (2) web dashboard provenance + partial-outage (Playwright); (3) CLI enroll→collect→switch (integration, isolated HOME); (4) DOM fallback (T17) path when the JSON endpoint (T30) is unavailable.
  - Enforce the global invariant test: **no raw secret/cookie ever leaves any client** (secret-guard over every captured push). Wire all into `turbo run e2e`.

  **Must NOT do**: No real accounts/keys (MSW only). No flaky waits (use deterministic wait conditions). No skipping the secret-egress invariant.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: multi-surface E2E orchestration is intricate; the integration glue + invariants matter most.
  - **Skills**: [`playwright`] — browser + MV3 E2E driving.

  **Parallelization**:
  - **Can Run In Parallel**: YES (after apps exist)
  - **Parallel Group**: Wave 4
  - **Blocks**: 28 | **Blocked By**: 18, 19, 20, 21, 22, 29, 30, 31, 32

  **References**:
  - External: `https://playwright.dev/docs/chrome-extensions` — load MV3 in Playwright
  - External: `https://github.com/mswjs/playwright` — `@msw/playwright` request mocking in E2E
  - Package: all apps; collectors (T29/T30/T31), usage-view (T32); secret-guard (T9 invariant)
  - Draft: AS5 (CI no real accounts), EC4 (outage), G10 (no raw secret leaves client)
  - WHY: this proves the PRIMARY flow (session collect → sweep → ingest → usage-first render) and the security invariant in one place.

  **Acceptance Criteria**:
  - [x] E2E suites created; `turbo run e2e` → PASS (0 real accounts) — 11 tests (pipeline/secret-egress/outage), in-process cross-surface integration

  **QA Scenarios**:
  ```
  Scenario: PRIMARY pipeline — session collect → sweep → usage-first dashboard
    Tool: Playwright + Bash (orchestrated, MSW)
    Steps:
      1. Extension on fixture claude.ai tab runs T29 → on fixture chatgpt.com tab runs T30 → structured usage collected
      2. Run T31 sweep across 3 fixture Claude accounts → push batch to ingestion
      3. Open usage-first dashboard (T32) as same tenant → assert each of the 3 Claude accounts shows 5h+7d utilization with source:extension, tier:undocumented badge
      4. Also run CLI `collect` (fixture Codex/Gemini creds) → assert those cards render too
    Expected Result: PRIMARY auth-usage flow verified end-to-end across multiple accounts
    Evidence: .omo/evidence/task-27-pipeline.png

  Scenario: Global secret-egress invariant
    Tool: Playwright + Bash
    Steps:
      1. Capture EVERY push body across CLI + extension suites → run secret-guard over each → assert ZERO secret-shaped strings anywhere
    Expected Result: no raw secret ever leaves a client (blocking gate)
    Evidence: .omo/evidence/task-27-egress.txt
  ```

  **Commit**: YES — `test(e2e): web+extension+cli acceptance suites` | Files: e2e/** | Pre-commit: `turbo run e2e`

- [x] 28. docs (Gemini GCP setup, self-host guide, open-core/license, per-provider consent)

  **What to do**:
  - Write README + docs: (1) **self-host guide** (Docker Postgres + env setup, all env vars marked Sensitive, master key handling); (2) **Gemini GCP setup** (service account, IAM roles Service Usage Consumer + Monitoring Viewer, OAuth consent); (3) **per-provider consent text** + tier/trust matrix (official/undocumented/disallowed, ToS notes, kill-switch usage); (4) **open-core/license** doc reflecting C2 (AGPL-3.0 default; "operator self-hosts a paid instance" model; contribution + trademark/hosted-fork stance).
  - Honest capability matrix: what's automated vs best-effort vs impossible (ChatGPT Plus caveat). Architecture diagram of the hybrid trust model.

  **Must NOT do**: No overpromising (ChatGPT Plus is best-effort/fragile). No instructions that encourage ToS violation as the default. No secrets in docs.

  **Recommended Agent Profile**:
  - **Category**: `writing` — Reason: technical documentation/prose.
  - **Skills**: [] — technical writing.

  **Parallelization**:
  - **Can Run In Parallel**: YES (last, needs impl reality)
  - **Parallel Group**: Wave 4 (tail)
  - **Blocks**: (none — final) | **Blocked By**: all impl tasks

  **References**:
  - Draft: C2 (open-core/operator model), C4 (Gemini setup), tier/consent matrix, license (AGPL default)
  - External: `https://www.gnu.org/licenses/agpl-3.0.en.html` — AGPL terms
  - WHY: this is an OSS project; honest docs (esp. impossibility caveats + ToS tiers) are part of the deliverable and protect users.

  **Acceptance Criteria**:
  - [x] README + docs render; links valid; capability matrix present
  - [x] `pnpm -w run docs:check` (markdown lint/link check) → PASS

  **QA Scenarios**:
  ```
  Scenario: Docs contain required sections + honest caveats
    Tool: Bash (markdown lint + grep)
    Steps:
      1. Run markdown link check → assert 0 broken links
      2. Grep docs for "self-host", "Service Usage Consumer", "best-effort", "AGPL", "consent" → assert all present
      3. Assert ChatGPT Plus section explicitly states "best-effort / may break / ToS"
    Expected Result: complete, honest documentation
    Evidence: .omo/evidence/task-28-docs.txt
  ```

  **Commit**: YES — `docs: gemini setup + self-host + consent + license` | Files: README.md, docs/** | Pre-commit: `pnpm -w run docs:check`

- [x] 29. [PRIMARY] collector-claude-web — claude.ai internal usage API via logged-in session (extension-side)

  **What to do**:
  - Implement the **primary** Claude Max/Pro subscription-usage reader as package `packages/collectors/claude-web` (filter `collector-claude-web`, runtime: extension, tier: undocumented). Running inside the extension on an authenticated `claude.ai` tab, call the **same internal usage endpoint the `claude.ai/settings/usage` page calls** (the org usage / `oauth/usage`-equivalent JSON the page fetches) using the existing session — parse → normalized `utilization_pct` metrics for `five_hour` / `seven_day` (+ sonnet/opus sub-windows) with `resetAt`, `source:extension`, `tier:undocumented`, `confidence:high` (structured JSON, not DOM).
  - Zod drift firewall (G7): on shape change → last-good + `isStale` + drift event; auto-trip kill switch after N. Expired/redirected-to-login session → `isStale` + re-auth hint (EC1). Output NormalizedMetric[] for T22/T31 to push — **raw session cookie NEVER read into the payload** (G10); only derived numbers leave.

  **Must NOT do**: Do NOT DOM-scrape here (that's the T17 fallback) — call the JSON endpoint. Do NOT send cookies/tokens to the server. Do NOT run server-side (extension only). Do NOT let `apps/web`/server import this package (T23/G2). Do NOT extract conversation content.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: undocumented internal endpoint + session context + strict no-egress + drift handling; this is the product's core data source.
  - **Skills**: [] — HTTP/Zod (browser fetch context).

  **Parallelization**:
  - **Can Run In Parallel**: YES (one of the Wave-2 collectors)
  - **Parallel Group**: Wave 2 (with T16,T17,T30)
  - **Blocks**: 22, 31, 32 | **Blocked By**: 3 (adapter-core)

  **References**:
  - URL (target): `https://claude.ai/settings/usage` — the page whose internal usage XHR/fetch this collector mirrors (capture the request in DevTools to get the exact `claude.ai/api/...` usage path + headers)
  - External: `https://github.com/nsanden/claude-rate-monitor` — `/api/oauth/usage` response shape (five_hour/seven_day utilization) for the normalized mapping
  - Package: adapter-core (T3 drift contract), shared-schema (T2), secret-guard (T9 self-check no cookie in output)
  - Draft: provider feasibility (Anthropic OAuth usage), Oracle verdict (client-only Claude usage), G7, G10, EC1
  - WHY: this is THE primary Claude Max coverage — reading exactly what the user sees on claude.ai, structured and stable-ish, while keeping the session cookie on the client.

  **Acceptance Criteria (TDD)**:
- [x] `packages/collectors/claude-web/src/collector.test.ts` created FIRST (MSW fakes claude.ai usage endpoint)
- [x] `pnpm --filter collector-claude-web test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Reads structured usage JSON → normalized metrics; cookie never in output
    Tool: Bash (Vitest + msw/node simulating browser fetch)
    Steps:
      1. MSW stubs the claude.ai usage endpoint returning {five_hour:{utilization:35,resets_at},seven_day:{utilization:14,resets_at}}
      2. Run collector with a fake session context → assert metrics {utilization_pct:35 & 14, resetAt set, source:extension, tier:undocumented, confidence:high}
      3. Run secret-guard over output batch → assert NO cookie/`sessionKey`/bearer strings (G10)
    Expected Result: structured usage extracted, zero credential egress
    Evidence: .omo/evidence/task-29-claude-web.txt

  Scenario: Session expired (redirect to login) + endpoint shape drift
    Tool: Bash (Vitest)
    Steps:
      1. MSW returns 401/login-redirect → assert isStale + reauth hint, no crash
      2. MSW returns drifted JSON ×N → assert last-good + isStale + drift event, kill switch trips after N
    Evidence: .omo/evidence/task-29-claude-web-edge.txt
  ```

  **Commit**: YES — `feat(collector-claude-web): claude.ai session usage reader` | Files: packages/collectors/claude-web/** | Pre-commit: `pnpm --filter collector-claude-web test`

- [x] 30. [PRIMARY] collector-chatgpt-web — chatgpt.com backend-api + Codex analytics via session (extension-side)

  **What to do**:
  - Implement the **primary** ChatGPT/Codex subscription-usage reader as package `packages/collectors/chatgpt-web` (filter `collector-chatgpt-web`, runtime: extension, tier: undocumented). Running inside the extension on an authenticated `chatgpt.com` tab, call the **same internal endpoints the `chatgpt.com/codex/cloud/settings/analytics` page calls** (the `chatgpt.com/backend-api/...` analytics/usage JSON) using the existing session — parse → normalized utilization metrics (Codex cloud usage analytics + ChatGPT Plus/Pro rolling-window remaining where exposed) with `resetAt`, `source:extension`, `tier:undocumented`, `confidence:medium`.
  - Zod drift firewall (G7) + kill switch. Session expired → `isStale` + re-auth hint. Output NormalizedMetric[] for T22/T31 to push — **raw session cookie NEVER leaves the browser** (G10). This package supersedes the T17 DOM scraper as the primary path; T17 remains a labeled fallback when the JSON endpoint is unavailable.

  **Must NOT do**: Do NOT prefer DOM scraping (T17 is fallback only). Do NOT transmit cookies/tokens to server. Do NOT run server-side. Do NOT let `apps/web`/server import this package (T23/G2). Do NOT extract conversation content.

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: undocumented backend-api endpoints + session context + drift + no-egress; core data source for ChatGPT/Codex coverage.
  - **Skills**: [] — HTTP/Zod (browser fetch context).

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 2 (with T16,T17,T29)
  - **Blocks**: 22, 31, 32 | **Blocked By**: 3 (adapter-core)

  **References**:
  - URL (target): `https://chatgpt.com/codex/cloud/settings/analytics` — capture its internal `chatgpt.com/backend-api/...` analytics/usage XHR in DevTools to get exact path + required headers
  - External: `https://github.com/openai/codex` — Codex usage surfaced via `chatgpt.com/backend-api/codex/*` (cross-reference for endpoint naming)
  - Package: adapter-core (T3), shared-schema (T2), secret-guard (T9)
  - Draft: provider feasibility (ChatGPT Plus impossibility via official API → session-endpoint path), G7, G10, EC1
  - WHY: this is THE primary ChatGPT Plus/Pro + Codex coverage — reading exactly what the analytics page shows, structured, while keeping the session on the client.

  **Acceptance Criteria (TDD)**:
- [x] `packages/collectors/chatgpt-web/src/collector.test.ts` created FIRST (MSW fakes backend-api analytics)
- [x] `pnpm --filter collector-chatgpt-web test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Reads Codex/ChatGPT analytics JSON → normalized metrics; cookie never in output
    Tool: Bash (Vitest + msw/node)
    Steps:
      1. MSW stubs chatgpt.com/backend-api analytics returning usage/limit fields → run collector
      2. assert normalized utilization metrics (source:extension, tier:undocumented, confidence:medium) with resetAt where present
      3. secret-guard over output → assert NO `__Secure-`/session/bearer strings (G10)
    Expected Result: structured analytics extracted, zero credential egress
    Evidence: .omo/evidence/task-30-chatgpt-web.txt

  Scenario: Expired session + drift → graceful, falls back to T17 DOM marker
    Tool: Bash (Vitest)
    Steps:
      1. MSW returns 401 → assert isStale + reauth hint
      2. MSW returns drifted JSON → assert last-good + isStale + drift event; assert collector signals "fallback available" so the extension may invoke T17
    Evidence: .omo/evidence/task-30-chatgpt-web-edge.txt
  ```

  **Commit**: YES — `feat(collector-chatgpt-web): chatgpt.com/Codex session usage reader` | Files: packages/collectors/chatgpt-web/** | Pre-commit: `pnpm --filter collector-chatgpt-web test`

- [x] 31. [PRIMARY] multi-account usage sweep orchestrator (extension)

  **What to do**:
  - Implement, inside `apps/extension`, the **multi-account sweep** that delivers "all my accounts at a glance" for same-provider multi-account setups (Claude Max ×3, GPT ×4, Gemini ×10). For each enrolled account of a provider: (1) snapshot the CURRENT live session cookies (to restore later), (2) cookie-swap to that account's saved session (reuse T22 swap primitive), (3) run the web-usage collector (T29 claude-web / T30 chatgpt-web), (4) tag the normalized metric with that account's `accountId`/label, (5) move to next account; **finally restore the original live session** (guaranteed via try/finally, even on error — EC10).
  - Batch all accounts' derived metrics → sign with deviceId (T7) → preSendGuard (T9) → push to ingestion (T18). Sequential per provider with jitter (poll-governor T10) to avoid hammering. Per-account failure is isolated (one account login-expired → mark that account stale, continue others, EC4).

  **Must NOT do**: Do NOT leave the browser on the wrong account (must restore original session in `finally`). Do NOT store raw cookies beyond the swap op (G10). Do NOT push raw cookies (only derived numbers). Do NOT run in `apps/web` (extension only, G2). Do NOT parallelize swaps on the same provider domain (cookie jar is shared → must be sequential).

  **Recommended Agent Profile**:
  - **Category**: `deep` — Reason: stateful multi-session orchestration with strict restore-invariant + per-account isolation; correctness-critical (wrong restore = user locked into wrong account).
  - **Skills**: [] — WebExtension cookies/session orchestration.

  **Parallelization**:
  - **Can Run In Parallel**: YES (after its deps)
  - **Parallel Group**: Wave 3
  - **Blocks**: 27, 32 | **Blocked By**: 22 (extension + swap primitive), 29 (claude-web), 30 (chatgpt-web)

  **References**:
  - External: `https://developer.chrome.com/docs/extensions/reference/api/cookies` — getAll/set/remove for snapshot/restore
  - Package: collector-claude-web (T29), collector-chatgpt-web (T30), hmac (T7), secret-guard (T9), poll-governor (T10)
  - Draft: Interpretation 1 research (cookie-swap), EC4 (per-account isolation), EC5 (per-account cards, same metricType only), EC10 (restore/fail-closed), G10
  - WHY: this is the engine that turns "I have 3 Claude + 10 Gemini accounts" into one aggregated view — without it, only the currently-logged-in account is visible.

  **Acceptance Criteria**:
  - [x] `apps/extension/src/sweep.test.ts` (Vitest) created FIRST
  - [x] `pnpm --filter extension test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Sweep collects all accounts then restores original session (fixture domains)
    Tool: Playwright (channel:'chromium', launchPersistentContext, --load-extension) + local fixture server
    Preconditions: fixture "provider" domain with 3 saved account sessions (cookie sets A,B,C); current live session = A; MSW-style fixture usage endpoint returns distinct utilization per account
    Steps:
      1. Start sweep for the provider → assert it visits A,B,C sequentially and collects a metric per account tagged with the right accountId
      2. Capture the push to mock ingestion → assert 3 metrics, distinct values, all with valid HMAC + deviceId, NO cookie strings (secret-guard)
      3. After sweep → assert the live session cookie is restored to A (original)
    Expected Result: all accounts aggregated; original session intact
    Evidence: .omo/evidence/task-31-sweep.png + task-31-push.txt

  Scenario: One account session expired + error mid-sweep restores original (finally)
    Tool: Playwright
    Steps:
      1. Make account B's session invalid (login redirect) → run sweep → assert A and C collected, B marked stale, sweep does not abort
      2. Force an exception during C's collection → assert `finally` still restores original session A (browser not left on wrong account)
    Evidence: .omo/evidence/task-31-restore.txt
  ```

  **Commit**: YES — `feat(extension): multi-account usage sweep + session restore` | Files: apps/extension/src/sweep/** | Pre-commit: `pnpm --filter extension test`

- [x] 32. [PRIMARY] usage-first dashboard view (per-account subscription utilization)

  **What to do**:
  - Make the **subscription usage the dashboard's primary view** (this is the product's core). Build a usage-first layout in `apps/web`: grouped by provider → account, each account card shows the auth-connected windows (Claude: 5h + 7d + opus/sonnet; ChatGPT/Codex: rolling-window + Codex analytics; Gemini: daily/quota) as utilization bars + **remaining** + **reset countdown** (UTC compute, local render, DST-safe EC6). Multi-account grouping/pagination for large sets (Gemini ×10, EC12). Provenance/stale/last-checked badges (T19 components). API-key metrics (T11-15) shown as a secondary/collapsible section.
  - Reads snapshots via SWR (no render-time polling, A5). "Refresh now" triggers the extension sweep (T31) via the extension messaging bridge (no server proxy). Empty/partial-outage states (EC4) reused from T19.

  **Must NOT do**: Do NOT make API-key usage the primary surface (it's secondary). Do NOT poll providers on render. Do NOT show raw secrets. Do NOT build historical charts (Must NOT Have) — current snapshot + reset only. Do NOT sum incompatible metric types (EC5).

  **Recommended Agent Profile**:
  - **Category**: `visual-engineering` — Reason: primary product UI/UX, multi-account information density, data-viz of utilization windows.
  - **Skills**: [`frontend-ui-ux`] — usage dashboard layout/hierarchy. [`web-design-guidelines`] — accessibility/UX audit.

  **Parallelization**:
  - **Can Run In Parallel**: YES
  - **Parallel Group**: Wave 4
  - **Blocks**: 27 | **Blocked By**: 19 (dashboard UI base/components), 29, 30, 31 (data sources)

  **References**:
  - Package: apps/web (T19 components), shared-schema (T2 provenance/window fields), db (T6 read)
  - URL (parity target): `https://claude.ai/settings/usage`, `https://chatgpt.com/codex/cloud/settings/analytics` — the views we mirror (windows, remaining, reset)
  - Draft: EC5 (no incompatible aggregation), EC6 (timezone/rolling reset), EC12 (large tenant grouping), A5 (SWR, no render poll)
  - WHY: the user's explicit ask — "show what claude.ai/usage and chatgpt analytics show, across all my accounts, in one place."

  **Acceptance Criteria**:
  - [x] `apps/web/src/components/UsageView.test.tsx` created FIRST
  - [x] `pnpm --filter web test` → PASS

  **QA Scenarios**:
  ```
  Scenario: Usage-first view renders per-account windows across many accounts
    Tool: Playwright (channel:'chromium') + @msw/playwright
    Preconditions: seed DB with snapshots for 3 Claude + 2 ChatGPT + 10 Gemini accounts (mixed windows)
    Steps:
      1. Sign in → land on dashboard → assert the PRIMARY section is subscription usage (not API keys)
      2. assert each Claude account card shows 5h AND 7d utilization bars + remaining + reset countdown via `.usage-card[data-provider="anthropic"][data-account]`
      3. assert 10 Gemini accounts are grouped/paginated (not overflowing); API-key metrics are in a secondary collapsible section
      4. Click "Refresh now" → assert it posts a message to the extension bridge (mocked) — NOT a server provider call
      5. screenshot
    Expected Result: subscription usage is primary, multi-account legible, reset countdowns live
    Evidence: .omo/evidence/task-32-usage-view.png

  Scenario: Mixed metric types + partial outage render safely
    Tool: Playwright
    Steps:
      1. Seed one account with only USD balance (KiMi) + one stale → assert balance shown with "no live quota" note, stale card shows last-checked, NO summing of % with USD (EC5)
    Evidence: .omo/evidence/task-32-mixed.png
  ```

  **Commit**: YES — `feat(web): usage-first subscription dashboard view` | Files: apps/web/src/app, components (usage-view) | Pre-commit: `pnpm --filter web test`

---

## Final Verification Wave (MANDATORY — after ALL implementation tasks)

> 4 review agents run in PARALLEL. ALL must APPROVE. Present consolidated results to user and get explicit "okay" before completing.
>
> **Do NOT auto-proceed after verification. Wait for user's explicit approval before marking work complete.**
> **Never mark F1-F4 as checked before getting user's okay.** Rejection or user feedback → fix → re-run → present again → wait for okay.

- [~] F1. **Plan Compliance Audit** — `oracle` — VERDICT: APPROVE (re-audit, after CLI hybrid-trust fix). BLOCKED ON: explicit user approval to close the Final Wave.
  Read the plan end-to-end. For each "Must Have": verify implementation exists (read file, curl ingestion endpoint, run command). For each "Must NOT Have": search codebase for forbidden patterns (chat proxy, raw Claude.ai token storage, risky import in apps/web) — reject with file:line if found. Verify hybrid trust boundary (no raw secret server-side). Check evidence files exist in `.omo/evidence/`. Compare deliverables against plan.
  Output: `Must Have [N/N] | Must NOT Have [N/N] | Tasks [N/N] | VERDICT: APPROVE/REJECT`

- [~] F2. **Code Quality Review** — `unspecified-high` — VERDICT: APPROVE (330 tests pass, typecheck/lint clean, 0 as-any/@ts-ignore). BLOCKED ON: explicit user approval to close the Final Wave.
  Run `turbo run typecheck lint test`. Review all changed files for: `as any`/`@ts-ignore`, empty catches, console.log with secrets, commented-out code, unused imports, hardcoded keys. Check AI slop: excessive comments, over-abstraction, generic names (data/result/item/temp). Verify crypto uses fresh IV per op, HMAC uses timingSafeEqual + raw bytes.
  Output: `Build [PASS/FAIL] | Lint [PASS/FAIL] | Tests [N pass/N fail] | Files [N clean/N issues] | VERDICT`

- [~] F3. **Real Manual QA** — `unspecified-high` (+ `playwright` skill) — VERDICT: APPROVE (all QA scenarios + edge cases pass; 6 minor non-blocking test-strength notes). BLOCKED ON: explicit user approval to close the Final Wave.
  Start from clean state (fresh DB seed, MSW mock servers). Execute EVERY QA scenario from EVERY task — exact steps, capture evidence. Test cross-surface integration (extension/CLI push → ingestion → dashboard render). Test edge cases: empty state, expired token, partial outage, replay rejection, secret-shape rejection, kill switch. Save to `.omo/evidence/final-qa/`.
  Output: `Scenarios [N/N pass] | Integration [N/N] | Edge Cases [N tested] | VERDICT`

- [~] F4. **Scope Fidelity Check** — `deep` — VERDICT: APPROVE (32/32 tasks 1:1 compliant; no scope creep/contamination/Must-NOT-do violations; frozen contracts stable+consumed). BLOCKED ON: explicit user approval to close the Final Wave.
  For each task: read "What to do", read actual diff (git log/diff). Verify 1:1 — everything in spec built (no missing), nothing beyond spec (no creep, esp. no chat proxy/billing/plugin-framework). Check "Must NOT do" compliance. Verify tier-isolation (no risky import in apps/web). Detect cross-task contamination. Flag unaccounted changes.
  Output: `Tasks [N/N compliant] | Contamination [CLEAN/N issues] | Unaccounted [CLEAN/N files] | VERDICT`

---

## Commit Strategy

> Conventional Commits, scope = package. Every commit green (`turbo run typecheck lint test --filter=...[HEAD^1]`). Test+impl together. One logical change per commit; never mix refactor+feature.

- **T1**: `chore(repo): scaffold turborepo + pnpm workspaces + CI` — root configs
- **T2**: `feat(shared-schema): normalized-metric Zod contract` — packages/shared-schema
- **T3**: `feat(adapter-core): typed ProviderAdapter interface` — packages/adapter-core
- **T4**: `feat(db): HMAC push contract + Drizzle schema scaffold` — packages/db, packages/hmac (types)
- **T5**: `feat(crypto): versioned AES-256-GCM envelope + HKDF` — packages/crypto
- **T6**: `feat(db): tenant-scoped models + migrations` — packages/db
- **T7**: `feat(hmac): Stripe-style sign/verify + replay nonce` — packages/hmac
- **T8**: `feat(auth): Better Auth + organization + device tokens` — packages/auth
- **T9**: `feat(secret-guard): secret-shape egress denylist` — packages/secret-guard
- **T10**: `feat(poll-governor): budget/backoff/jitter/cache` — packages/poll-governor
- **T11-15**: `feat(adapter-<provider>): usage normalization + tests` — per adapter
- **T16**: `feat(collector-claude): oauth/usage reader` — packages/collectors/claude-oauth (name `collector-claude`)
- **T17**: `feat(collector-chatgpt): DOM scrape extractor` — packages/collectors/chatgpt-scrape (name `collector-chatgpt`)
- **T18**: `feat(ingestion): HMAC verify + nonce + secret-guard + snapshot` — apps/ingestion-api
- **T19**: `feat(web): dashboard UI` — apps/web (ui)
- **T20**: `feat(web): poll cron + adapter wiring + tenant guard` — apps/web (server)
- **T21**: `feat(cli): local collector + active-key write + enroll` — apps/cli
- **T22**: `feat(extension): cookie-swap switch + scrape push` — apps/extension
- **T23**: `test(repo): tier-isolation import boundary` — root + dependency-cruiser
- **T24**: `feat(core): kill switches + consent ledger` — multiple
- **T25**: `feat(web): deletion/export + revocation fail-closed` — apps/web
- **T26**: `feat(core): redacted observability + drift alerts` — multiple
- **T27**: `test(e2e): web+extension+cli acceptance suites` — e2e
- **T28**: `docs: gemini setup + self-host + consent + license` — docs
- **T29**: `feat(collector-claude-web): claude.ai session usage reader` — packages/collectors/claude-web (name `collector-claude-web`)
- **T30**: `feat(collector-chatgpt-web): chatgpt.com/Codex session usage reader` — packages/collectors/chatgpt-web (name `collector-chatgpt-web`)
- **T31**: `feat(extension): multi-account usage sweep + session restore` — apps/extension/src/sweep
- **T32**: `feat(web): usage-first subscription dashboard view` — apps/web (usage-view)

---

## Success Criteria

### Verification Commands
```bash
turbo run typecheck            # Expected: all packages pass, 0 errors
turbo run lint                 # Expected: 0 errors (incl. tier-isolation boundary)
turbo run test                 # Expected: all unit/integration pass, 0 fail
turbo run e2e                  # Expected: Playwright web+ext + CLI pass (MSW, 0 real accounts)
pnpm build                     # Expected: all apps build; risky-tier absent from apps/web bundle
```

### Final Checklist
- [ ] All "Must Have" present
- [ ] All "Must NOT Have" absent (verified by F1/F4 codebase search)
- [ ] Hybrid trust boundary intact: no raw Claude.ai token/cookie server-side (secret-shape test green)
- [ ] 3 frozen contracts stable and consumed by all downstream
- [ ] All 7 adapters + 4 apps tested with MSW (no real paid accounts touched)
- [ ] Guardrails G1-G11 implemented as code+tests
- [ ] Final Verification Wave F1-F4 all APPROVE + user explicit okay

# Multi-Tenant Durable One Brain Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove single-owner gate; per-user isolation everywhere; durable Supabase Worker/API; Google login; GitHub connect + auto private vault repo; graph/SVG/Mermaid/JSON export; Worker-served web; honest docs.

**Architecture:** Identity-first handler: authorize() resolves userId (session/PAT/local-dev header), then a user-scoped store + scoped token/billing/usage/job/outbox/audit accessors serve the request. Local dev = per-user file vault dirs (labelled local-dev only); configured Supabase = PostgREST tenant backend, cache reloaded from Supabase, writes awaited before response; production without Supabase fails closed.

**Tech Stack:** Node ESM zero-dep, node --test, Supabase PostgREST/Auth JWKS, GitHub App user tokens, Cloudflare Workers assets.

**Spec:** docs/superpowers/specs/2026-12-29-multi-tenant-durable-design.md

## Global Constraints
- No push; no `.github/workflows` in tree; no secrets committed.
- Red/green TDD per fix: failing test first, watch fail, implement, watch pass.
- Existing 102 tests stay green; owner-only assertions updated to new spec and noted.
- Staff role metadata-only; never another user's content.
- GitHub user token never persisted; vault repo private-only.
- Production mode fails closed without Supabase env.

## Review Focus
- Cross-tenant id guessing on every endpoint (read/search/export/MCP/jobs/tokens) → 404/empty, never data.
- PAT of A presented with B's ids / B's vault binding → refused.
- Worker restart (new handler, same Supabase) → prior data visible; writes awaited.
- Redirect `installation_id` not owned by signed-in user → refused; public repo → refused.
- Graph SVG with `<script>`/quotes/unicode in titles → escaped valid XML; other user's nodes absent.

---
### Task 1: Spec + plan docs
**Files:** Create spec + this plan.
- [x] Step 1: Write spec (approaches, chosen A)
- [x] Step 2: Write plan with checkbox tasks
- [x] Step 3: Commit docs

### Task 2: Multi-tenancy core + handler isolation (local dev users)
**Files:** Create `packages/core/src/tenant.mjs`; Modify `apps/api/src/handler.mjs`, `apps/mcp/src/tools.mjs` (scoped store passed in); Test `tests/multi-tenant.test.mjs`
**Interfaces:** Produces `sanitizeUserId(id)`, `storeForUser(baseStore,userId)`, `TenantRegistry` (per-user jobs/tokens/billing/usage/outbox/audit/dedupe scoping helpers); handler `authorize()` returns user without owner gate; local dev user via `x-one-brain-dev-user` header / `one_brain_dev_user` cookie.
- [x] Step 1: Failing tests: A cannot read/search/export/MCP/projects/context/digest/jobs/tokens of B; PAT A cannot access B; non-owner GitHub login now gets own tenant; staff metadata-only
- [x] Step 2: Run, watch fail (not_owner / shared store leaks)
- [x] Step 3: Implement scoped stores + remove owner gate + scope jobs/billing/usage/audit/digest/admin
- [x] Step 4: Run new + full suite green (update H1 test to new spec, note it)
- [x] Step 5: Commit

### Task 3: Durable Supabase backend + migration + production fail-closed
**Files:** Create `packages/core/src/durable.mjs`, `supabase/migrations/20261229000003_multi_tenant_durable.sql`; Modify handler, `apps/worker/src/worker.mjs`, core index; Test `tests/durable.test.mjs` (mocked PostgREST)
**Interfaces:** Produces `SupabaseTenantBackend({url,serviceKey,fetchFn})` with user-scoped CRUD for users/vaultMappings/items/projects/links/tokens/jobs/usage/billingEvents/entitlements/dedupe/outbox/audit; `DurableTenantStore` sync-cache facade with `ready(userId)` reload + `flush()` awaited writes.
- [x] Step 1: Failing tests: restart sees prior data; token hash only in Supabase; production w/o Supabase 503; every PostgREST query carries user_id filter
- [x] Step 2: Run, watch fail
- [x] Step 3: Implement backend + wire handler/Worker (no authoritative memory)
- [x] Step 4: Green; commit

### Task 4: Google login via Supabase Auth (JWKS) + onboarding UI
**Files:** Create `packages/core/src/supabase-auth.mjs`; Modify handler (`/auth/google`, callback), `apps/web/*`; Test in `tests/multi-tenant.test.mjs`/`tests/durable.test.mjs`
**Interfaces:** Produces `supabaseGoogleAuthorizeUrl()`, `verifySupabaseJwt(token,{jwksUrl,fetchFn,jwtSecret})`, `exchangeSupabaseCode()`.
- [x] Step 1: Failing tests: redirect URL, JWKS RS256 verify (mocked), bad sig/exp refused, session cookie + user record, Google user isolated
- [x] Step 2: Watch fail; Step 3: Implement; Step 4: Green; Step 5: Commit

### Task 5: GitHub connect + auto repo creation + fallback
**Files:** Create `packages/core/src/github-connect.mjs`; Modify handler (`/auth/github/connect`, callback, `/v1/vault/connect` status), web onboarding; Test `tests/github-connect.test.mjs`
**Interfaces:** Produces `connectGitHubVault({fetchFn,userToken,...})` → `{ok,vault}` or `{ok:false,fallback:{createUrl,instructions}}`; refuses unowned installation + public repo; never returns/persists user token.
- [x] Step 1: Failing tests: auto-create success, create-failure fallback box, unowned installation refused, public refused, mapping stored, token absent from stored rows
- [x] Step 2: Watch fail; Step 3: Implement; Step 4: Green; Step 5: Commit

### Task 6: Graph + exports
**Files:** Create `packages/core/src/graph.mjs`; Modify handler routes; Test `tests/graph.test.mjs`
**Interfaces:** Produces `buildGraph(items)`, `graphToSvg(graph)`, `graphToMermaid(graph)`, `escapeXml()`.
- [x] Step 1: Failing tests: nodes/edges, SVG escaping+validity, Mermaid, JSON export, isolation
- [x] Step 2: Watch fail; Step 3: Implement; Step 4: Green; Step 5: Commit

### Task 7: Worker serves web; wrangler optional bindings; docs rewrite
**Files:** Modify `wrangler.toml`, worker (assets), `docs/ACTIVATION.md`, README/ARCHITECTURE/SECURITY/SETUP/ROADMAP, web onboarding copy; Test markers in existing/new tests
- [x] Step 1: Failing tests: worker serves `/` HTML, wrangler assets + optional queues/R2, docs warnings present
- [x] Step 2: Watch fail; Step 3: Implement; Step 4: Green; Step 5: Commit

### Task 8: Verification
- [x] Full suite green; live local smoke (two dev users isolation + graph.svg); OpenFactory audit; secret grep; plan checklist marked done; final commit

---
### Reviewer-fix round (H1–H4 + Medium + Low) — 2026-12-29
- [x] Red: `tests/reviewer-fixes.test.mjs` 16 tests, all failing first
- [x] H1 per-user vault sync/verify/rebuild from stored mapping +
  installation token; env repo legacy local-tenant only; verify refuses
  unowned; state set only after DB write
- [x] H2 migration 3: non-partial `(user_id,record_id)` unique indexes,
  policies dropped before `user_id` type change, text-safe owner policies
  on all tenant tables; fake-supabase enforces limit/offset/order +
  full_name unique. **No psql/docker available: real-Postgres run NOT
  done** — static SQL test + fake only, documented in ACTIVATION.md
- [x] H3 Worker queue: durable queued/final job, idempotent durable
  usage, flushPersistence before ack, GET finds queued; scheduled
  reconcile/sync per-user via mappings, honest skip when unconfigured
- [x] H4 durable outbox read/commit/ack + pending count + restart test
- [x] Medium: >1000 pagination, flushPersistence structured error +
  per-request isolation, Entire staff-only, webhook full_name+installation
  agreement, staff email_verified, connect pagination + personal
  installation preference, account deletion incl. billing_events/audit_log
  + anonymized audit, idempotent usage, Node fail-closed auth w/o
  Supabase, Telegram TELEGRAM_USER_ID required
- [x] Low: JWT aud/nbf/kid strict, `gh:<id>` sub, GitHub link hidden when
  unconfigured, Secure cookie on https, SVG XML-invalid strip, Mermaid
  unique ids, userDirName hash suffix
- [x] Full suite green; smoke; honest limits in final report

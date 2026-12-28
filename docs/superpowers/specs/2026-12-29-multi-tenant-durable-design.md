# One Brain: Multi-Tenant, Durable, Google + GitHub Onboarding — Design

Date: 2026-12-29. Status: approved by task brief (audit-fix mandate); no open
questions that change what gets built — defaults below are the builder's calls.

## Intent / why
Audit (true): single-owner `not_owner` gate, Worker in-memory non-durable
store, no Google login, no automatic repo creation, no graph/SVG export.
Goal: any user can sign in (Google via Supabase, or GitHub), connect GitHub,
get a private `one-brain-vault`, and use an isolated brain whose authoritative
state survives Worker restarts (Supabase PostgREST). Local file vault becomes
local-dev only, labelled as such.

## Goals
1. Multi-tenancy: every record scoped by `user_id` (items, projects,
   decisions, links, PATs, ingestion jobs, quota/usage, billing/entitlement,
   outbox, audit, digest, MCP). Staff = separate metadata-only role.
2. Durable Supabase store for Worker/API reads AND writes; no authoritative
   in-memory state in the Worker. Fail closed in production without Supabase.
3. Google login via Supabase Auth (OAuth redirect, JWKS-verified JWT,
   session cookie, user record). GitHub sign-in kept as alternative.
4. GitHub connect: App user-token flow, try auto-create private
   `one-brain-vault`, manual fallback box, installation ownership verified
   via API (never trust redirect `installation_id`), private-only, mapping
   stored, GitHub user token never persisted after setup.
5. Graph JSON / SVG / Mermaid / JSON export from Markdown items, per-user.
6. Web app served from Worker (static assets binding + embedded fallback);
   Queues/R2/billing/Telegram/domain optional for launch.
7. Honest docs + ACTIVATION rewrite (free tiers, limits, warnings).

## Non-goals / anti-goals
No push, no `.github/workflows` in tree, no secrets, no live account actions.
No sharing/collaboration between users. No trusting client-supplied user ids.
Staff must never read another user's content (metadata counts only).

## Approaches considered
A. **Per-user scoped store facade over existing sync store + async durable
   backend (chosen).** Handler resolves identity first, then obtains a
   store bound to that user (`storeFor(userId)`): local dev = per-user
   directory under the vault root (default `local` user keeps the root, so
   CLI/existing vaults keep working); Supabase mode = PostgREST-backed
   tenant store whose cache is reloaded from Supabase and whose writes are
   awaited before the response. Reuses rank/context/MCP/ingestion unchanged.
B. Rewrite handler fully async against Supabase only. Cleaner long-term but
   breaks local-dev/CLI file vault and risks the 102-test suite wholesale.
C. One deployment per user. Rejected: that is the audited single-owner model.
Chosen A: isolation is enforced at one seam (identity → scoped store +
scoped token/billing/usage/job/outbox/audit accessors), testable locally
with dev users and in production shape with mocked Supabase.

## Identity model
- Canonical `userId` string. Session cookie payload `sub` = userId.
- Google: `GET /auth/google` → Supabase `${SUPABASE_URL}/auth/v1/authorize?
  provider=google&redirect_to=<PUBLIC_BASE_URL>/auth/google/callback`;
  callback exchanges `code` at `/auth/v1/token?grant_type=pkce` (verifier
  cookie) or accepts Supabase session tokens, verifies the access JWT via
  JWKS (`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`, RS256/ES256 via
  node:crypto JWK import; HS256 only if `SUPABASE_JWT_SECRET` set — mocked
  in tests), creates/updates the user record, sets session cookie.
- GitHub sign-in: existing OAuth+PKCE, minus owner allowlist; any GitHub
  user gets their own tenant (`gh:<id>`). Staff via `STAFF_GITHUB_LOGINS`
  or `STAFF_USER_IDS`/`STAFF_EMAILS` (metadata-only endpoints).
- Local dev (no auth env): `x-one-brain-dev-user` header or
  `one_brain_dev_user` cookie selects the dev user (sanitised); default
  `local`. Never honoured when auth is configured or in production.
- PATs: bound to `userId` (+ legacy vault binding accepted only when it
  matches that user's vault id); a PAT can only ever reach its owner's data.

## Durable store
`packages/core/src/durable.mjs`: `SupabaseTenantBackend` (PostgREST, service
key server-side, every query filtered by `user_id=eq.…`) over tables:
`app_users`, `vault_mappings`, `tenant_items`, `tenant_projects`,
`item_links` (tenant columns added), `api_tokens` (hash only),
`ingestion_jobs`, `usage_events`, `billing_events`, `entitlements`,
`webhook_dedupe`, `outbox`, `audit_log`. Rows carry typed columns where the
old schema has them plus a `data jsonb` full record; `user_id text` is the
tenant key (Google/GitHub/local ids are not all UUIDs). Migration 3 creates
missing tables/columns, enables RLS, owner-select policies
(`user_id = auth.uid()::text` where applicable), revokes client writes.
Simulated restart = new handler instance + same mocked Supabase sees data.
Production (`ONE_BRAIN_ENV=production`, `NODE_ENV=production`, or Worker
without `ALLOW_LOCAL_MODE=1`): missing Supabase env → 503
`supabase_not_configured` on API/MCP/auth (fail closed).

## GitHub connect
`GET /auth/github/connect` (session required): GitHub App user OAuth
(`GITHUB_APP_CLIENT_ID/SECRET`, falling back to OAuth app creds) with
`repository_creation` intent via App installation flow; callback:
exchange code → user token (memory only) → `GET /user`,
`GET /user/installations` (verify installation belongs to this user; a
redirect `installation_id` not in that list is refused),
`GET /user/installations/:id/repositories`; try
`POST /user/repos {name:"one-brain-vault",private:true,auto_init:true}`;
on failure return fallback payload `{fallback:{createUrl:
"https://github.com/new?name=one-brain-vault&visibility=private",
instructions:[tick Add README, Connect, select only that repo]}}`.
Verify chosen repo private + in installation's selected repos, refuse
public, store `vault_mappings` row, discard user token. Web onboarding:
Sign in with Google → Connect GitHub → vault ready (fallback box in UI).

## Graph / exports
From the user's items: nodes (project/item/decision), edges (item→project,
supersedes, explicit links). `GET /v1/graph`, `/v1/graph.svg` (escaped,
valid XML), `/v1/graph.mermaid`, `/v1/export.json`. Session/PAT-read scoped.

## Worker / web / docs
`wrangler.toml`: `[assets] directory="apps/web"` + `ASSETS` binding;
Worker serves assets, embedded minimal shell fallback if binding absent.
Queues/R2/crons commented optional. ACTIVATION: Cloudflare Workers free +
Supabase free + GitHub App only; warn Supabase pause/2-project limit,
Workers 10ms CPU free tier, Google verification/domain, never Gemini free
tier for user content.

## Constraints
Node ESM, zero new runtime deps, tests via `node --test`, red/green TDD,
logical commits, no push, no workflows dir, no secrets.

# Architecture

Latest direction wins over the blueprint where they conflict:
**Entire unchanged + thin One Brain layer.** One memory across
projects/devices/tools is primary; notes/links secondary.

**State:** code complete for Phases 0–5, **not deployed**. Activation is
env/accounts only ([ACTIVATION.md](ACTIVATION.md)). With no auth env the
API runs in local mode (loopback, open, `x-one-brain-mode: local`);
partial auth env fails closed (`503 auth_not_configured`), and
`ALLOW_LOCAL_MODE=1` is the explicit, warned escape hatch for binding /
serving beyond loopback without auth. Auth mode is **multi-tenant**:
Google via Supabase Auth (JWKS-verified JWT) or GitHub OAuth; identity is
the tenant key and every request uses only that user's scoped store.
Staff is a separate metadata-only role. Production fails closed without
Supabase durable storage.

## Monorepo
- `apps/web` — installable PWA (manifest, service worker, share target),
  hash routes: home/inbox/item/search/projects/project/connect/vault/
  usage/settings/admin/onboarding/pricing/security/privacy/terms/refunds/
  changelog/status. No framework; item content via `textContent` only.
  Offline shows a clearly labelled demo seed; local mode shows a banner.
- `apps/api` — transport-agnostic route handler (`src/handler.mjs`) +
  Node wrapper (`src/server.mjs`, static PWA, loopback default) +
  ustar export (`src/tar.mjs`) + weekly digest (`src/digest.mjs`).
  `createApp(store, options)` takes injectable
  `{env, fetchFn, tokenStore, billingStore, usageMeter, ingestion, logger,
  metrics, audit, pauseSwitch, ...}` for tests.
- `apps/mcp` — shared tool logic (`src/tools.mjs`: 7 tools, read/capture
  scope map) used by both the stdio server (`src/server.mjs`) and remote
  `POST /mcp` in the API. One definition, scope-checked remotely.
- `apps/cli` — `doctor` (env names only), `connect` (per-tool MCP config:
  cursor/antigravity/claude-code/codex, local stdio or remote + token-env),
  `search`, `save`, `pull/context`, `digest`, `export`, `collect-entire`.
- `apps/worker` — Cloudflare Worker `{fetch, queue, scheduled}` adapting
  Requests to the same handler; `/v1/*` + `/mcp` fail closed without
  full auth (or `ALLOW_LOCAL_MODE=1`). Ingestion POSTs are authorized
  (same capture check as HTTP) before enqueue, with user/vault stamped
  server-side; the queue consumer trusts only stamped fields and runs
  the core ingestion engine. Cron does weekly digest + nightly
  reconcile (rebuild + sync flush when configured; flush re-verifies
  the vault repo is private). Serves the web app via the `[assets]`
  binding (embedded shell fallback). Authoritative state is the Supabase
  durable backend (`packages/core/src/durable.mjs`): reads reload the
  tenant's rows, writes are awaited before the response; no authoritative
  in-memory state. Queues/R2/crons are optional adapters. Imports
  cleanly in Node; no top-level Cloudflare globals.
- `packages/core` — vault Markdown/frontmatter, redaction, hybrid ranking,
  context packs, Entire collector, URL classifier, local-dev vault store,
  tenant seam (`tenant.mjs`), durable Supabase backend (`durable.mjs`),
  Supabase Google auth (`supabase-auth.mjs`), GitHub connect/auto-repo
  (`github-connect.mjs`), graph/SVG/Mermaid (`graph.mjs`),
  auth (OAuth/PKCE/sessions/App JWT/PATs/webhook signatures), GitHub sync
  (outbox, batch commits, re-index, rebuild), providers (local fallback/Gemini/Groq),
  ingestion engine (classify/quota/SSRF-safe fetch), billing (plans,
  metering, idempotent events, checkout adapter), observability (logger,
  metrics, audit, pause switch). Zero dependencies, Node 20+ ESM.
- `supabase/migrations` — schema + hybrid-search RPC, webhook events,
  indexes, RLS, plus migration 3 tenant tables (`app_users`,
  `vault_mappings`, `tenant_items`, `tenant_projects`, `ingestion_jobs`,
  `billing_events`, `entitlements`, `webhook_dedupe`). Not applied yet.
- `wrangler.toml` — Worker + `[assets]` web binding; queues/R2/crons
  commented as optional; secrets listed for `wrangler secret put`.
- `docs/ci/` — GitHub Actions template + manual upload instructions
  (no `.github/workflows` in this tree).

## Data
Markdown files in the vault are the source of truth
(`knowledge/YYYY/MM/`, `notes/`, `projects/<slug>/decisions/`, `sessions/`).
Production: that same folder in each user's private GitHub repo, synced
by a one-writer outbox with batch commits (chronological, latest
version per path; rebuild suppression is per user); Supabase Postgres
holds the durable tenant state + rebuildable search index. All
PostgREST list pagination is ordered by the stable `(user_id,
record_id)` key. With the backend configured the DB vault mapping is
authoritative (no in-memory/env fallback) and account deletion marks a
per-user local tombstone before sweeping (pending tagged writes awaited,
new writes/job completions refused or skipped), writes a durable
`app_users` tombstone (`deleted_at` + account `generation`, PII cleared,
migration 5) before the sweep, and clears all per-user caches. Durable
writes/job completions check `deleted_at` + expected generation at write
time (cached pre-check, fresh post-write verify against the pre-write
baseline + rollback, so unstamped gated writes cannot resurrect either);
queue messages and sessions are generation-stamped, re-registration
increments generation, and stale local tombstones are rechecked against
the backend on authorize/write. Auth/production tenant writes fail
closed on unknown/absent account state or `generation=null` (exemptions
only: billing, audit, token revoke, system rows). Local-dev without
Supabase: in-process tombstone only; unstamped dev writes still work. Optional R2 holds
uploads in flight. Decisions carry
`supersedes`/`superseded_by`; superseded items stay for history but are
excluded from search and context packs. Delete removes vault+index (repo
file delete enqueued); purge of git history is manual, never automated.

## Retrieval
Keyword score + vector similarity, project boost, "why this result" on every
hit. Locally the vector side is a deterministic hashed bag-of-words
embedding **fallback**, labelled as such in code, API and UI; with
`GEMINI_API_KEY` set, providers supply real embeddings/extraction, and
Supabase `hybrid_search` does RRF over tsvector + pgvector. Context packs
are compiled under a token budget, current decisions first, retrieved
memory labelled untrusted.

## Auth and scopes
Google via Supabase Auth (OAuth redirect + PKCE, JWT verified against
project JWKS) or GitHub OAuth (PKCE, timing-safe state) → signed session
cookie (24h default, `SESSION_TTL_SEC`). Any user gets an isolated
tenant; there is no owner allowlist. Connect GitHub uses a GitHub App
user token in memory only to verify installation ownership and
auto-create/verify the private `one-brain-vault` (manual fallback box
otherwise); the token is never persisted. PATs (shown once, SHA-256 at
rest, owner-bound) carry `read`/`capture` scopes for API + remote MCP;
capture implies read. Token management, vault admin, export, checkout
and account deletion are session/local only. `emailVerified` comes only
from the top-level `email_verified` claim, never `user_metadata`.
Out-of-request persistence flushes (Worker queue) are scoped to the
owning user's tagged writes where the user is known.
Admin/audit/metrics/health-detail are staff/local and metadata-only;
public `/health` is `{"ok":true}` only. Cookie mutations check `Origin`
when present. Every save path (notes/knowledge/projects/links/decisions,
MCP tools, ingestion) enqueues a vault outbox upsert when sync is
configured; sync flush re-verifies repo privacy. Webhooks authenticate
by signature (GitHub repo/installation binding + dedupe-after-success,
provider billing verification + idempotency, Telegram secret + required
chat allowlist + update dedupe). `/.well-known/oauth-protected-resource`
advertises the MCP resource; PATs have no `aud` claim (documented stub).
MCP `tools/call` without an id (notification) never executes.

## Ingestion
Classify → link-card (social, never fetched) | article via SSRF-safe fetch
→ extract | YouTube via Gemini | file/audio via Gemini/Groq → schema
validation → redaction → save. The handler resolves plan entitlement to
item/media-minute limits and passes them to the engine; usage is
recorded only when a job commits (ready) — not failures, duplicates or
needs_input link cards. Quotas reserve/commit/release; the pause switch
returns `503 ingestion_paused` while reads keep working. Jobs persist in
Supabase `ingestion_jobs` when the durable backend is configured.

## Billing
Plans free/plus/pro = $0/$4/$9 (20/120/400 items, 30/300/1200 media
minutes). Usage metering records events; limits gate **new processing
only** — lapsed plans keep data readable/exportable, with a 7-day grace
after failed payment. Checkout + webhooks go through a Merchant of Record
(Dodo default, Paddle optional); without keys, checkout is an honest
`503 not_configured`.

## Entire collector
Reads `refs/entire/checkpoints/*` ref names, SHAs and commit subjects from a
local Git repo via `git for-each-ref`. Normalizes each into a short
`session-note`. Never reads raw transcripts/prompts. Graceful when Entire
or the repo is absent. Entire itself is not modified or vendored. HTTP
collection requires the `ONE_BRAIN_ENTIRE_REPOS` exact-path allowlist.

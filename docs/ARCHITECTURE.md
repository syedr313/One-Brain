# Architecture

Latest direction wins over the blueprint where they conflict:
**Entire unchanged + thin One Brain layer.** One memory across
projects/devices/tools is primary; notes/links secondary.

**State:** code complete for Phases 0–5, **not deployed**. Activation is
env/accounts only ([ACTIVATION.md](ACTIVATION.md)). With no auth env the
API runs in local mode (loopback, open, `x-one-brain-mode: local`);
partial auth env fails closed (`503 auth_not_configured`), and
`ALLOW_LOCAL_MODE=1` is the explicit, warned escape hatch for binding /
serving beyond loopback without auth. Auth mode is single-tenant:
`ONE_BRAIN_OWNER_GITHUB_LOGINS` is required and PATs are vault-bound.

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
  the vault repo is private). **Worker store is non-durable** even with
  Supabase env: in-memory reads, column-mapped Supabase write-through
  only (UUID vault ids) until Supabase-backed reads are wired. Imports
  cleanly in Node; no top-level Cloudflare globals.
- `packages/core` — vault Markdown/frontmatter, redaction, hybrid ranking,
  context packs, Entire collector, URL classifier, local vault store,
  auth (OAuth/PKCE/sessions/App JWT/PATs/webhook signatures), GitHub sync
  (outbox, batch commits, re-index, rebuild), Supabase client (every
  method requires `vaultId`), providers (local fallback/Gemini/Groq),
  ingestion engine (classify/quota/SSRF-safe fetch), billing (plans,
  metering, idempotent events, checkout adapter), observability (logger,
  metrics, audit, pause switch). Zero dependencies, Node 20+ ESM.
- `supabase/migrations` — schema + hybrid-search RPC (RRF keyword+vector,
  `p_vault_id` mandatory), webhook events, indexes, vault-scoped RLS.
  Not applied anywhere yet.
- `wrangler.toml` — Worker bindings: queues (+DLQ), R2, crons, vars;
  secrets listed as comments for `wrangler secret put`. Not deployed.
- `docs/ci/` — GitHub Actions template + manual upload instructions
  (no `.github/workflows` in this tree).

## Data
Markdown files in the vault are the source of truth
(`knowledge/YYYY/MM/`, `notes/`, `projects/<slug>/decisions/`, `sessions/`).
Production target: that same folder in a private user-owned GitHub repo,
synced by a one-writer outbox with batch commits; Supabase Postgres is a
rebuildable search index; R2 holds uploads in flight. Decisions carry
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
GitHub OAuth (PKCE, timing-safe state cookie) → signed session cookie
(24h default, `SESSION_TTL_SEC`), owner-allowlist bound
(`ONE_BRAIN_OWNER_GITHUB_LOGINS`, required with auth). PATs (shown once,
SHA-256 at rest, vault-bound) carry `read`/`capture` scopes for API +
remote MCP; capture implies read. Token management, vault admin, export,
checkout and account deletion are owner-session/local only.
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
returns `503 ingestion_paused` while reads keep working. Jobs are
in-memory on this deployment (engine state machine); the Supabase
`ingestions` table is the persistence target at activation.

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

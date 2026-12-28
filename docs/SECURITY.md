# Security

## Data locations
| Data | Where | Who can read it |
| --- | --- | --- |
| Vault Markdown (source of truth) | User's **private** GitHub repo | User, GitHub, the One Brain GitHub App (that repo only) |
| Tenant state + search index | Supabase Postgres | API only, `user_id`-scoped; RLS owner-select |
| Uploads in flight | Cloudflare R2 (temporary) | Ingestion worker |
| Entire session history | Each project repo (unchanged) | User — One Brain reads checkpoint metadata only |
| PATs | SHA-256 hash only | Nobody; raw token shown once |
| Audit log | API/Supabase | Staff/local; who/what/id only, never content |

A private repo is **not end-to-end encrypted**; say so plainly to users
(the PWA Security page does).

## Vault rules
- **Private vault, user-owned.** Verify refuses public repos
  (`vault_public`); sync pauses (with audit event) if the repo becomes
  public, is deleted, or the GitHub App installation is revoked/removed.
  Every sync flush re-verifies the repo is private before writing
  (`verifyCacheMs` default `0`; a cache is explicit opt-in only).
  CLI/MCP-stdio saves queue in `<vault>/.onebrain-outbox.jsonl`
  (redacted, dotfile, never exported) and drain on the next API sync —
  manual, `ONE_BRAIN_SYNC_INTERVAL_SEC` timer (Node: iterates every
  stored vault mapping when the durable backend is configured, legacy
  local tenant otherwise), or the Worker scheduled cron. Pending
  durable outbox rows flush in chronological order, latest version per
  path only, so a stale version never commits over a newer one.
  Rebuild/reindex outbox suppression is per user: one tenant's rebuild
  never suppresses another tenant's concurrent save.
- **Delete ≠ purge.** Delete removes the item from vault + index and
  enqueues the repo file delete. Git history still contains past
  versions. Purge = history rewrite / repo recreate on GitHub: documented,
  manual, never automated, never a silent side effect. Account deletion
  erases local items + tokens and lists exactly what remains (the user's
  GitHub repo, MoR billing records). With the durable backend configured
  the DB vault mapping is authoritative — there is no in-memory/env
  fallback — and deletion clears every per-user cache (state, tenant/
  wrapped stores, sync instances, jobs, tokens, outbox), so a deleted
  account cannot resurrect via rebuild/sync/status. Deletion first marks
  a per-user local tombstone (handler + durable backend), awaits that
  user's pending tagged writes so a concurrent save lands before the
  sweep and is swept, then writes a DURABLE tombstone before sweeping the
  other tables: the `app_users` row is retained with `deleted_at` set,
  its account `generation` kept, and email/provider PII cleared
  (migration 5). Every durable write and job completion checks
  `deleted_at` + expected generation against `app_users` at write time
  (briefly cached pre-check, fresh post-write verify with compensating
  rollback), so a gated save or queued ingestion completing late in
  ANOTHER isolate acks as skipped / is rolled back and recreates no rows.
  Queue messages are stamped server-side with the account generation;
  re-registration (login) increments generation and clears `deleted_at`
  (conditional compare-and-swap write, so a login racing deletion cannot
  resurrect the tombstone), which makes every pre-deletion queue job skip
  on generation mismatch even after re-register. Unstamped
  pre-generation queue messages for a registered account are also
  skipped. In auth/production mode tenant writes fail closed when the
  account state is unknown (read failure = `503
  account_state_unavailable`, never proceed with `generation=null`),
  the `app_users` row is absent, or the write is unstamped
  (`generation=null`); the only exemptions are billing webhooks, audit
  rows, token revoke, and system/anonymized rows, and even those are
  baseline-checked so a gated exempt write cannot land in a
  re-registered account. The post-write verify compares against the
  pre-write baseline, so even a local-dev unstamped write gated across
  delete + re-register is rolled back. Sessions carry the account
  generation from login: a stale-generation session (including a stale
  delete request) is refused, a legacy session without a generation
  may read but never write/delete (sign in again), and a valid session
  with no `app_users` row creates/checks the row before its first
  write. PAT verification reads fresh account state and refuses
  unstamped tokens in auth/production mode. A completed-deletion local tombstone is rechecked against the
  backend on authorize/write: if a fresh account exists (generation
  changed in another isolate) the stale local tombstone clears.
  `upsertUser` clears the local tombstone only after the upsert succeeds.
  Limits: local-dev without Supabase has no durable layer — deletion is
  an in-process tombstone only, a deleted dev user stays blocked until
  process restart, and there is no cross-process guarantee. Billing
  webhooks carry no generation; pre-deletion events arriving after
  re-register are ignored only when timestamped before the current
  registration. A write whose rollback races a same-record-id write from
  the re-registered account can delete that newer row (no per-row
  generation column).
- Export is a `.tar` of the vault Markdown, exactly as stored.

## Auth boundary
- **Local mode** (no auth env at all): open API, loopback bind by
  default, `x-one-brain-mode: local` header. The Node server **refuses**
  a non-loopback `HOST`, and the Worker refuses `/v1/*` + `/mcp`
  (`503 auth_not_configured`), unless `ALLOW_LOCAL_MODE=1` is set
  explicitly — a documented open-API risk, never for production.
- **Partial auth fails closed:** an incomplete sign-in method (GitHub
  trio or Supabase Google trio) = `503 auth_not_configured` on `/v1/*`,
  `/mcp`, `/auth/*`. It never falls back to local-dev mode. Production
  without Supabase durable storage = `503 supabase_not_configured`.
- **Multi-tenant isolation:** identity (Google/GitHub session `sub`, PAT
  owner, local-dev header in local-dev only) is the tenant key. Items,
  projects, decisions, links, PATs, jobs, quota/usage, billing/
  entitlement, outbox, audit, digest and MCP are all scoped by it;
  cross-tenant ids return 404/empty. Isolation is test-covered per
  endpoint. Staff is metadata-only (aggregate counts, never content).
  PATs are bound to their owner (and that owner's vault); a token bound
  to another vault is `401`.
- **Auth mode:** `/v1/*` and `/mcp` require a session cookie
  (HttpOnly, SameSite=Lax, PKCE + timing-safe state check, 24h default
  TTL via `SESSION_TTL_SEC`) or a Bearer PAT, except signed webhooks,
  public `GET /health` (`{"ok":true}` only; detail at staff/local
  `GET /v1/health/detail`), and public pages. Cookie-authenticated
  mutations with a mismatched `Origin` header are refused (`403`).
- **PAT scopes:** `read` (GET/search/context/read MCP tools), `capture`
  (writes; implies read). Tokens are shown once, stored hashed, revocable.
  A PAT can never manage tokens, verify/sync the vault, export, check out,
  or delete the account — session/local only. Admin/audit/metrics are
  staff (`STAFF_GITHUB_LOGINS`) or local only; admin returns metadata
  counts, never content.
- **MCP audience stub:** `/.well-known/oauth-protected-resource` advertises
  the resource + scopes. PATs carry no `aud` claim, so `MCP_AUDIENCE`
  checking only bites future OAuth access tokens that carry one. Documented
  here and in the metadata response; do not claim full OAuth 2.1 yet.
- Staff-by-email requires a verified email from the top-level
  `email_verified` claim only; `user_metadata.email_verified` is
  user-editable and never trusted.
- GitHub App: Contents RW + Metadata R + Administration (repo creation)
  + Email R, single selected vault repo per user. Connect verifies the
  installation belongs to the signed-in user via the API (a redirect
  `installation_id` is never trusted), refuses public/unselected repos
  with a manual fallback box, and never persists the GitHub user token.
  Installation tokens are minted per sync, never stored.

## Content rules
- **No secrets in the brain.** Redaction (API keys, GitHub/AWS/Google/Slack
  tokens, JWTs, private keys, password assignments, bearer tokens) runs
  before every vault write, in core, API, MCP and CLI paths. Tested.
- **No raw session logs.** The Entire collector reads checkpoint metadata
  only. Full history stays in each project repository. Raw audio
  transcripts are dropped after extraction, never persisted.
- **No scraping.** Instagram/Facebook (and TikTok/X/LinkedIn) links become
  link cards asking for a user-supplied file or note. No automated
  collection, no social passwords or cookies, ever.
- **SSRF-safe.** Article URLs go through `ssrfSafeFetch`: http/https only,
  no embedded credentials, DNS answers checked against
  private/loopback/link-local/reserved ranges, redirects re-validated,
  body capped, timeout. Known limit: DNS is re-resolved by fetch, so a
  rebinding/TOCTOU window remains — acceptable for article text, noted in
  core. User URLs are never fetched for link-card platforms.
- **Prompt injection.** Retrieved memory is labelled untrusted data in
  context packs. Agent `save_knowledge` lands in Inbox for review;
  `record_decision` is `ready` immediately (explicit decision, superseding
  is explicit). Extraction uses a fixed workflow with schema validation
  and no tools for the reading model; claims are stored unverified.
- **Per-user vault sync:** sync/verify/rebuild use only the caller's
  stored mapping (repo + installation) with that installation's token;
  the env repo/installation serve the explicit local tenant only.
  `/v1/vault/verify` refuses a repo/installation not connected to the
  caller (ownership proven like Connect GitHub); its
  installation-repository scan is capped at 100 pages x 100 = 10,000
  repositories (stops early at `total_count`). Repo-name matching is
  case-insensitive and mapping `full_name` is stored lowercase.
  Durable outbox rows are per-user, loaded on flush, committed to the
  caller's repo, then acked.
- **Webhooks:** GitHub (HMAC `x-hub-signature-256`; tenant resolution
  requires repo `full_name` AND installation to agree on one stored
  mapping — a mismatched pair resolves to nobody and is ignored `202`;
  with neither a mapping nor the legacy local env repo, fail-closed
  `503 webhook_not_configured` with no reindex/sync-state change;
  delivery dedupe is marked only after successful processing so a
  failed reindex redelivery reprocesses; a push without
  `installation.id` reindexes via the stored mapping's installation,
  and if no installation is known the delivery is not dedupe-marked),
  billing
  (provider-specific signature verification, idempotent by event id;
  `adjustment.created` only refunds for refund/chargeback types),
  Telegram (secret-token header + **required** chat allowlist + **required** `TELEGRAM_USER_ID` +
  `update_id` dedupe marked only after successful processing, so a
  failed capture reprocesses on redelivery; captures belong to the
  tenant named by `TELEGRAM_USER_ID`). Forged
  signatures are rejected; unconfigured webhook secrets return `503`,
  never accept-all.
- **Durable Worker:** authoritative state is Supabase PostgREST; reads
  reload the tenant's rows and writes are awaited before the response.
  The local file vault is local-dev only, labelled. Queue ingestion
  authorizes before enqueue and stamps
  user/vault server-side; the consumer trusts only stamped fields.
- **Errors:** upstream/provider error detail is logged server-side;
  clients get generic messages with stable codes. Export tar entry
  names are sanitised (`..`/absolute/duplicate names cannot escape).
  Checkout `successUrl` must be relative or same-origin.
- **Pause switch:** `ONE_BRAIN_PAUSE_INGESTION=1` (or operator switch)
  stops capture with `503 ingestion_paused`; reads/search keep working.
- **Logs/metrics:** structured JSON per request (method/path/status/ms/
  request id), sensitive keys scrubbed, never bodies/cookies/tokens.
- **Tenant isolation:** RLS owner-select on tenant tables; authenticated
  users are SELECT-only. A service-role key bypasses RLS, so the durable
  backend always filters by `user_id` (exceptions: PAT lookup by SHA-256
  hash and vault-mapping lookup by repo/installation for webhooks, both
  returning the owning user). Isolation tests cover read/search/export/
  MCP/jobs/tokens/usage/account-delete cross-tenant.
- **PWA:** item content renders via `textContent` only (no `innerHTML`
  assignment in `app.js` — tested); source links are http/https only.
- `.env` is gitignored; only `.env.example` placeholders are committed.
  Cloudflare secrets via `wrangler secret put`, never in `wrangler.toml`.

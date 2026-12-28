# Security

## Data locations
| Data | Where | Who can read it |
| --- | --- | --- |
| Vault Markdown (source of truth) | User's **private** GitHub repo | User, GitHub, the One Brain GitHub App (that repo only) |
| Search index | Supabase Postgres (rebuildable) | API, vault-scoped; RLS per vault |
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
  manual, `ONE_BRAIN_SYNC_INTERVAL_SEC` timer (Node), or the Worker
  scheduled cron draining the shared handler outbox.
- **Delete ≠ purge.** Delete removes the item from vault + index and
  enqueues the repo file delete. Git history still contains past
  versions. Purge = history rewrite / repo recreate on GitHub: documented,
  manual, never automated, never a silent side effect. Account deletion
  erases local items + tokens and lists exactly what remains (the user's
  GitHub repo, MoR billing records).
- Export is a `.tar` of the vault Markdown, exactly as stored.

## Auth boundary
- **Local mode** (no auth env at all): open API, loopback bind by
  default, `x-one-brain-mode: local` header. The Node server **refuses**
  a non-loopback `HOST`, and the Worker refuses `/v1/*` + `/mcp`
  (`503 auth_not_configured`), unless `ALLOW_LOCAL_MODE=1` is set
  explicitly — a documented open-API risk, never for production.
- **Partial auth fails closed:** any of client id / client secret /
  `SESSION_SECRET` set without the others = `503 auth_not_configured`
  on `/v1/*`, `/mcp`, `/auth/*`. It never falls back to local mode.
- **Single-tenant owner binding:** auth mode requires
  `ONE_BRAIN_OWNER_GITHUB_LOGINS`; empty fails closed, non-owner logins
  get `403 not_owner` at callback and on every session use. PATs are
  bound to the deployment vault (`vault_id`); a token for another vault
  is `401`. Account export/deletion remain owner-session only.
- **Auth mode:** `/v1/*` and `/mcp` require a GitHub-OAuth session cookie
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
- GitHub App: Contents RW + Metadata R + Email R, single selected vault
  repo. Installation tokens are minted per sync, never stored.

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
- **Webhooks:** GitHub (HMAC `x-hub-signature-256`; `ONE_BRAIN_VAULT_REPO`
  is **required** when the webhook secret is set, else fail-closed
  `503 webhook_not_configured` with no reindex/sync-state change;
  repository must match it and installation id must match when set, else
  ignored `202`; delivery dedupe is marked only after successful
  processing so a failed reindex redelivery reprocesses), billing
  (provider-specific signature verification, idempotent by event id;
  `adjustment.created` only refunds for refund/chargeback types),
  Telegram (secret-token header + **required** chat allowlist +
  `update_id` dedupe marked only after successful processing, so a
  failed capture reprocesses on redelivery; captures bucket to the first
  owner login unless `TELEGRAM_OWNER_USER_ID` overrides). Forged
  signatures are rejected; unconfigured webhook secrets return `503`,
  never accept-all.
- **Worker store is non-durable** even with Supabase env: in-memory
  reads, Supabase write-through only until Supabase-backed reads are
  wired. Queue ingestion authorizes before enqueue and stamps
  user/vault server-side; the consumer trusts only stamped fields.
- **Errors:** upstream/provider error detail is logged server-side;
  clients get generic messages with stable codes. Export tar entry
  names are sanitised (`..`/absolute/duplicate names cannot escape).
  Checkout `successUrl` must be relative or same-origin.
- **Pause switch:** `ONE_BRAIN_PAUSE_INGESTION=1` (or operator switch)
  stops capture with `503 ingestion_paused`; reads/search keep working.
- **Logs/metrics:** structured JSON per request (method/path/status/ms/
  request id), sensitive keys scrubbed, never bodies/cookies/tokens.
- **Tenant isolation:** Supabase RLS is vault-scoped on every table;
  authenticated users are SELECT-only. A service-role key bypasses RLS, so
  the API data layer must always filter by `vault_id` (core
  `SupabaseClient` methods all require it; `hybrid_search` raises without
  `p_vault_id`) and isolation must be tested per endpoint before launch.
- **PWA:** item content renders via `textContent` only (no `innerHTML`
  assignment in `app.js` — tested); source links are http/https only.
- `.env` is gitignored; only `.env.example` placeholders are committed.
  Cloudflare secrets via `wrangler secret put`, never in `wrangler.toml`.

# One Brain

One memory across all your projects, laptops, IDEs, agents and AI models.

**Rule: Entire records. One Brain collects and carries.**
Entire is used unchanged (it records sessions per project). One Brain is the
thin layer on top: it collects short notes into one private vault you own,
and serves them to any MCP tool. Notes and links are secondary.

```
5 projects → Antigravity/Cursor/Claude/Codex → Entire (unchanged)
  → checkpoint metadata only → short notes → private vault (Markdown)
  → MCP brain link → Cursor · Claude · Codex · Grok · any MCP tool
```

## Status (honest)

**Code complete for Phases 0–5. Not live yet.** Activation is env/accounts
only — GitHub OAuth + App, Supabase, Cloudflare, Gemini/Groq, billing,
Telegram — following [docs/ACTIVATION.md](docs/ACTIVATION.md) click by
click. Until those accounts exist, everything runs locally in **local mode**
(no auth env: open API on loopback only, `x-one-brain-mode: local` header).
Partial auth env fails closed (`503 auth_not_configured`); auth mode also
requires `ONE_BRAIN_OWNER_GITHUB_LOGINS` (single-tenant owner allowlist).
`ALLOW_LOCAL_MODE=1` explicitly overrides the loopback/Worker guard —
an open API, never for production. Public `GET /health` is `{"ok":true}`
only; configured flags live at staff/local `GET /v1/health/detail` and
mean env is set, not that a provider was live-verified.

## Run it (local)

Requires Node 20+. No dependencies to install.

```bash
npm test                                   # full suite (core + apps, mocked providers)
ONE_BRAIN_VAULT=./vault-data npm start     # API + web/PWA on http://127.0.0.1:8787 (local mode)
node apps/cli/src/cli.mjs doctor           # env names configured/missing (never values)
node apps/cli/src/cli.mjs save --title "Use Supabase auth" --body "Why: free tier" --project shop-app
node apps/cli/src/cli.mjs search supabase auth
node apps/cli/src/cli.mjs pull --project shop-app   # context pack; --write-agents writes AGENTS.one-brain.md for review
node apps/cli/src/cli.mjs connect --tool cursor --remote https://<your-domain> --token-env ONE_BRAIN_TOKEN
node apps/cli/src/cli.mjs digest           # weekly digest (Markdown)
node apps/cli/src/cli.mjs export           # tar of the vault Markdown
node apps/cli/src/cli.mjs collect-entire --repo /path/to/project
```

CLI and MCP-stdio saves also append to `<vault>/.onebrain-outbox.jsonl`;
the next API vault sync drains that file and flushes it to the private
GitHub vault repo — manual `POST /v1/vault/sync`, or automatic on the Node
API with `ONE_BRAIN_SYNC_INTERVAL_SEC=<seconds>` (Worker: the scheduled
cron drains the shared outbox). Quotas/usage run on calendar-month (UTC)
windows. Telegram captures bucket to the first owner login unless
`TELEGRAM_OWNER_USER_ID` is set.

MCP: stdio (`node apps/mcp/src/server.mjs` with `ONE_BRAIN_VAULT` set) and
remote (`POST /mcp`, Bearer PAT with read/capture scope). Tools:
`search_knowledge`, `get_project_context`, `get_source`, `save_knowledge`,
`record_decision`, `link_to_project`, `report_feedback` — one shared
implementation in `apps/mcp/src/tools.mjs`.

## API (summary)

`GET /health` (`{"ok":true}` only) · `GET /v1/health/detail`
(staff/local: phase, mode, configured flags) · `GET /metrics` ·
`GET /v1/audit` (staff/local) · `GET /auth/github` + callback ·
`POST /auth/logout` · `GET /v1/me` · `POST|GET|DELETE /v1/tokens`
(PATs, shown once) · `POST /v1/notes` · `POST /v1/knowledge` ·
`POST /v1/knowledge/search` · `GET|DELETE /v1/knowledge/:id` ·
`POST /v1/knowledge/:id/links` · `GET|POST /v1/projects` ·
`POST /v1/projects/:slug/context` · `POST /v1/ingestions` ·
`GET /v1/ingestions/:id` · `POST /v1/ingestions/:id/retry` ·
`POST /v1/capture/telegram` · `POST /v1/capture/shortcut` ·
`POST /v1/vault/verify|sync|rebuild` · `GET /v1/vault/status` ·
`GET /v1/export` (.tar) · `POST /v1/account/delete` ·
`GET /v1/billing/plans` · `GET /v1/usage` · `POST /v1/billing/checkout` ·
`POST /v1/webhooks/github|billing` (signed, deduped/idempotent) ·
`GET /v1/digest/weekly` · `GET /v1/admin/overview` (metadata only) ·
`POST /mcp` · `GET /.well-known/oauth-protected-resource` ·
`POST /v1/collect/entire` (operator allowlist only)

Errors are structured: `{error:{code,message,cause,fix,docs}}`.
Unconfigured features return `503 not_configured` with the fix, never a
fake success.

## Honest limits

- **Not deployed.** No GitHub App, Supabase project, Cloudflare Worker,
  billing account or Telegram bot exists yet. [ACTIVATION](docs/ACTIVATION.md)
  is the exact path; each step is Saba's accounts + env.
- Search vector side is a deterministic local hash-embedding fallback,
  clearly labelled — not a trained semantic model — until Gemini
  embeddings are configured.
- Instagram/Facebook links are never scraped: link card + your note/file only.
- A private GitHub repo is not end-to-end encrypted. Delete ≠ purge: git
  history keeps past versions; purge is manual and documented.
- Entire collector reads checkpoint ref metadata only; raw transcripts and
  secrets never enter the brain vault. Unpushed work does not reach a new laptop.
- Worker store is **non-durable even with Supabase env set**: in-memory
  per-isolate reads, Supabase write-through only until Supabase-backed
  reads are wired. A cold isolate starts empty.

Docs: [ACTIVATION](docs/ACTIVATION.md) · [ARCHITECTURE](docs/ARCHITECTURE.md) ·
[SECURITY](docs/SECURITY.md) · [SETUP](docs/SETUP.md) ·
[ROADMAP](docs/ROADMAP.md) · [CI](docs/ci/README.md) ·
[BLUEPRINT](docs/BLUEPRINT.md) · [HANDOFF](docs/HANDOFF.md)
(The original .docx blueprint is a binary and is excluded from the GitHub snapshot.)

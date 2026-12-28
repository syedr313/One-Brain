# Setup

## Local (works now, no accounts)
1. Node 20+. Clone/open this folder. No `npm install` needed (zero deps).
2. `npm test` — full suite, mocked providers, no network.
3. `ONE_BRAIN_VAULT=./vault-data npm start` → http://127.0.0.1:8787
   (API + PWA). With no auth env this is **local mode**: open API,
   loopback only, `x-one-brain-mode: local` on every response. The server
   warns if you bind beyond loopback in local mode — don't.
4. Connect an agent:
   - Local stdio: `node apps/cli/src/cli.mjs connect` (dry run;
     `--write <path>` writes the config, backing up any existing file).
   - Per tool: `connect --tool cursor|antigravity|claude-code|codex`,
     add `--remote <url> --token-env ONE_BRAIN_TOKEN` for remote MCP.
5. `node apps/cli/src/cli.mjs doctor` — vault status + which env names are
   configured/missing (names only, never values).
6. Collect from a project where Entire is enabled:
   `node apps/cli/src/cli.mjs collect-entire --repo /path/to/project`

Keep `vault-data/` private. In production it becomes your private GitHub
vault repo — never make it public (the API refuses public vaults and
pauses sync if one becomes public). CLI/MCP-stdio saves queue in
`vault-data/.onebrain-outbox.jsonl`; they reach the GitHub repo on the
next API sync — manual (`POST /v1/vault/sync` / PWA **Sync now**) or
automatic with `ONE_BRAIN_SYNC_INTERVAL_SEC=<seconds>` on the Node API.

## Going live (Phases 2–5 code is done; this is accounts + env)
Follow **[ACTIVATION.md](ACTIVATION.md)** click by click:
GitHub OAuth app → private vault repo → GitHub App (Contents RW, Metadata R,
Email R; webhook events) → Supabase project + both migrations → Cloudflare
Worker/Queues/R2 + secrets → Gemini paid key → Groq key → Dodo/Paddle +
webhook → Telegram bot → domain/DNS → smoke checklist.

Env reference: `.env.example` (grouped, no values). On Cloudflare the same
names go in `wrangler secret put`; non-secret vars live in `wrangler.toml`.

## CI
Workflow template in `docs/ci/ci.yml`; upload instructions in
`docs/ci/README.md` (Add file → `.github/workflows/ci.yml`).

## Honest limits
- Nothing above is live until the accounts exist. Unconfigured features
  return `503 not_configured` with the fix — never a fake success.
- The Worker store is non-durable even with Supabase env set (in-memory
  reads, Supabase write-through only until Supabase-backed reads are
  wired); the PWA is served by the Node API or Cloudflare Pages, not yet
  bundled into the Worker. Auth requires ONE_BRAIN_OWNER_GITHUB_LOGINS;
  partial auth fails closed; ALLOW_LOCAL_MODE=1 is an open-API override,
  never for production (docs/ACTIVATION.md).
- Search embeddings are a labelled local hash fallback until Gemini is
  configured. A private repo is not end-to-end encrypted.

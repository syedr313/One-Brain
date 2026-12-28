# Setup

## Local (works now)
1. Node 20+. Clone/open this folder. No `npm install` needed (zero deps).
2. `npm test` — expect 14 passing.
3. `ONE_BRAIN_VAULT=./vault-data npm start` → http://localhost:8787
4. Connect an agent: `node apps/cli/src/cli.mjs connect` shows the MCP
   config; add `--write <path>` to write it into that config file.
5. Collect from a project where Entire is enabled:
   `node apps/cli/src/cli.mjs collect-entire --repo /path/to/project`

Keep `vault-data/` private. In production it becomes your private GitHub
vault repo — never make it public.

## Not live yet (Phase 2+)
- GitHub sign-up, GitHub App, private vault creation and two-way sync.
- Supabase project + applying `supabase/migrations/20261228000001_one_brain.sql`.
- Cloudflare Workers/Queues/R2 deployment (`wrangler.toml` is a placeholder;
  the current API is Node + local files and needs a Workers adapter).
- Remote MCP over HTTPS with OAuth 2.1 / personal access tokens.
- AI extraction (YouTube via Gemini paid tier), transcription of
  user-uploaded audio (Groq Whisper), real embeddings.
- Billing, plans, usage metering.

Each needs its own accounts, secrets in secret stores (never in this repo),
and live verification before being claimed as working.

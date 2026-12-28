# Activation — from code-complete to live, click by click

Phases 2–5 code is complete in this repo. **Nothing is live until you create
the accounts below and set the env.** Each step names the exact clicks, the
env var it produces, and where that var goes. Order matters: GitHub first
(sign-in + vault), then Supabase, Cloudflare, providers, billing, Telegram,
domain. You can stop after any step — the app degrades honestly
(`not_configured` errors, local mode) instead of pretending.

Local first (no accounts): `npm test`, then
`ONE_BRAIN_VAULT=./vault-data npm start` → http://127.0.0.1:8787
(local mode, loopback only).

> **Fail-closed rules (read before setting any env):**
> - Auth needs ALL of `GITHUB_OAUTH_CLIENT_ID` +
>   `GITHUB_OAUTH_CLIENT_SECRET` + `SESSION_SECRET` +
>   `ONE_BRAIN_OWNER_GITHUB_LOGINS` (required, single-tenant owner
>   allowlist). Partial auth env = `503 auth_not_configured`, never open
>   local mode. Auth without the owner allowlist also fails closed;
>   non-owner GitHub accounts get `403 not_owner`.
> - `ALLOW_LOCAL_MODE=1` is the explicit escape hatch that lets the Node
>   server bind beyond loopback / the Worker serve `/v1/*` + `/mcp`
>   without auth. **Warning: that is an open, unauthenticated API.**
>   Never set it in production.
> - Telegram: `TELEGRAM_ALLOWED_CHAT_IDS` is **required** when
>   `TELEGRAM_WEBHOOK_SECRET` is set (else `503 telegram_not_configured`).
> - GitHub webhook: `ONE_BRAIN_VAULT_REPO` is **required** when
>   `GITHUB_WEBHOOK_SECRET` is set (else `503 webhook_not_configured`,
>   no reindex and no sync-state change — fail closed).
> - Quotas/usage are **calendar-month (UTC)** windows: item and
>   media-minute counts reset on the 1st (UTC), in the API, the Worker
>   queue consumer and the core ledger/meter alike.
> - The Worker store is **non-durable** even with Supabase env set:
>   reads are in-memory per isolate, Supabase is write-through only
>   until Supabase-backed reads are wired. A cold isolate starts empty.

Secrets rule: values go into `.env` locally (gitignored) or
`npx wrangler secret put NAME` on Cloudflare. Never into this repo,
never into chat.

---

## 1. GitHub OAuth app (sign-in)

1. GitHub → your avatar → **Settings → Developer settings → OAuth Apps →
   New OAuth App**.
2. Application name: `One Brain`. Homepage URL: your deployment URL
   (use `http://127.0.0.1:8787` while testing locally).
3. Authorization callback URL:
   `http://127.0.0.1:8787/auth/github/callback` locally, later
   `https://<your-domain>/auth/github/callback`.
   (GitHub allows one callback URL per OAuth app — make a second app for
   production, or update this one when you deploy.)
4. **Register application** → copy the **Client ID** →
   `GITHUB_OAUTH_CLIENT_ID`.
5. **Generate a new client secret** → copy it once →
   `GITHUB_OAUTH_CLIENT_SECRET`.
6. Generate a session secret: `openssl rand -hex 32` → `SESSION_SECRET`.
7. **Required:** `ONE_BRAIN_OWNER_GITHUB_LOGINS=your-login` — only these
   GitHub logins can sign in (single-tenant). Optional:
   `STAFF_GITHUB_LOGINS=your-login` for admin/audit/metrics.
   Optional: `SESSION_TTL_SEC` (default 86400 = 24h).
8. Restart the API. Public `GET /health` returns only `{"ok":true}`;
   detailed flags are at `GET /v1/health/detail` (staff/local) and should
   show `"githubOAuth": true, "session": true`, mode `auth`. Sign in via
   **Get started** in the PWA.

## 2. Private vault repo (per user; yours first)

1. GitHub → **New repository** → name `one-brain-vault` → **Private**
   (this is the critical click) → Create. The PWA onboarding links here
   prefilled, but check **Private** yourself.
2. Set `ONE_BRAIN_VAULT_REPO=your-login/one-brain-vault`.
3. In the PWA **Vault** page, verify it: the API refuses public repos
   (`vault_public`) and pauses sync if the repo ever becomes public.

## 3. GitHub App (vault sync + webhooks)

1. GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Name: `One Brain` (must be globally unique; add a suffix if taken).
   Homepage URL: your deployment URL.
3. Webhook: Active ✓. Webhook URL:
   `https://<your-domain>/v1/webhooks/github`.
   Webhook secret: generate `openssl rand -hex 32` → paste here and set
   `GITHUB_WEBHOOK_SECRET` to the same value.
4. Repository permissions — exactly these, nothing more:
   - **Contents: Read and write**
   - **Metadata: Read-only** (mandatory)
   - **Email addresses: Read-only** (account permissions section)
5. Subscribe to events: **Push**, **Repository**, **Installation**,
   **Installation repositories**.
6. "Where can this GitHub App be installed?" → **Only on this account**
   for your own deployment (switch to Any account before public launch).
7. **Create GitHub App** → note the **App ID** → `GITHUB_APP_ID`.
8. Scroll to **Private keys → Generate a private key** → a `.pem` downloads.
   Its contents → `GITHUB_APP_PRIVATE_KEY` (literal `\n` escapes accepted).
9. Left sidebar **Install App** → Install → **Only select repositories** →
   pick `one-brain-vault` → Install.
10. The install URL ends with the installation id
    (`.../installations/<id>`) → `GITHUB_APP_INSTALLATION_ID`.
11. Restart. PWA **Vault → Sync now** should commit; editing a file in the
    repo should trigger a push webhook and re-index. Every sync flush
    re-verifies the repo is still private before writing (no cache by
    default). Node deployments may set `ONE_BRAIN_SYNC_INTERVAL_SEC`
    (e.g. `300`) to auto-flush the outbox on a timer; without it sync is
    manual (**Sync now** / `POST /v1/vault/sync`). CLI and MCP-stdio saves
    queue in `<vault>/.onebrain-outbox.jsonl` and are drained by the next
    sync, manual or timed. On the Worker, the scheduled cron drains the
    same shared outbox the fetch handler enqueues into.

## 4. Supabase (search index)

1. supabase.com → **New project** → name `one-brain`, region closest to
   users, strong database password (store it in your password manager).
2. Wait for provisioning → **SQL Editor → New query** → paste
   `supabase/migrations/20261228000001_one_brain.sql` → **Run**.
3. Repeat with `supabase/migrations/20261229000002_search_and_ops.sql`.
   (Or with the Supabase CLI: `supabase link` then `supabase db push`.)
4. **Project Settings → API**: copy Project URL → `SUPABASE_URL`,
   `anon` key → `SUPABASE_ANON_KEY`, `service_role` key →
   `SUPABASE_SERVICE_ROLE_KEY` (server only — it bypasses RLS; the API
   filters by `vault_id` on every query).
5. Create your vault row (SQL editor), replacing the placeholders:
   ```sql
   insert into public.vaults(user_id, repo_full_name)
   values ('<your auth.users id>', 'your-login/one-brain-vault')
   returning id;
   ```
   The returned id → `ONE_BRAIN_VAULT_ID`.
   (Sign in once via Supabase Auth GitHub provider, or insert a user in
   **Authentication → Users**, to get a `user_id`.)

## 5. Cloudflare Worker + Queues + R2

1. dash.cloudflare.com → sign up / log in. Note your `workers.dev`
   subdomain (Workers & Pages → overview).
2. Locally: `npx wrangler login` (opens browser, approve).
3. Create resources:
   ```bash
   npx wrangler queues create one-brain-ingestion
   npx wrangler queues create one-brain-ingestion-dlq
   npx wrangler r2 bucket create one-brain-uploads
   ```
4. Edit `wrangler.toml`: set `PUBLIC_BASE_URL` to
   `https://one-brain-api.<your-subdomain>.workers.dev`, uncomment
   `ONE_BRAIN_VAULT_REPO`, `ONE_BRAIN_VAULT_ID`, `STAFF_GITHUB_LOGINS`.
5. Set every secret (one command each; paste value when prompted):
   ```bash
   npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
   npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
   npx wrangler secret put SESSION_SECRET
   npx wrangler secret put GITHUB_APP_ID
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY
   npx wrangler secret put GITHUB_APP_INSTALLATION_ID
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_ANON_KEY
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   ```
   (Provider/billing/Telegram secrets in steps 6–8.)
6. Deploy: `npx wrangler deploy`. Open
   `https://one-brain-api.<subdomain>.workers.dev/health`.
7. Update the GitHub OAuth callback URL and GitHub App webhook URL to the
   workers.dev origin (steps 1 and 3), then test sign-in end to end.
8. Serve the PWA: Cloudflare **Workers & Pages → Create → Pages → Upload
   assets** → upload the `apps/web` folder, or keep using the Node API for
   the web UI. (The Worker serves the API; it does not bundle the PWA yet.)

Honest limit: the Worker store is **non-durable even with Supabase env
set** — in-memory per-isolate reads, Supabase write-through only (and
only when `ONE_BRAIN_VAULT_ID` is a UUID) until Supabase-backed reads
are wired. Fine for health/webhook checks; not durable storage. Also:
the Worker refuses `/v1/*` + `/mcp` with `503 auth_not_configured`
unless auth env is fully configured (step 1, including
`ONE_BRAIN_OWNER_GITHUB_LOGINS` as a Worker var) — do not work around
this with `ALLOW_LOCAL_MODE=1` in production (open API).

## 6. Gemini (extraction + embeddings) — paid key

1. aistudio.google.com → **Get API key** → create key in a Google Cloud
   project **with billing enabled**. The free tier may train on inputs —
   do not use it for user content.
2. `GEMINI_API_KEY` → `.env` / `wrangler secret put GEMINI_API_KEY`.
3. Optional `GEMINI_MODEL` to pin a model. Without this key, extraction
   uses the labelled local fallback and YouTube ingestion fails honestly.

## 7. Groq (audio transcription)

1. console.groq.com → **API Keys → Create API Key**.
2. `GROQ_API_KEY` → env/secret. Without it, audio uploads return
   `provider_not_configured` instead of a fake transcript.

## 8. Billing — Dodo Payments (or Paddle)

Dodo (default, `BILLING_PROVIDER=dodo`):

1. dodopayments.com → create account, complete business/KYC verification
   (Merchant of Record: they handle GST/VAT and invoices).
2. **Products → Create**: `One Brain Plus` $4/month subscription →
   product id → `BILLING_PRODUCT_PLUS`. Repeat `One Brain Pro` $9/month →
   `BILLING_PRODUCT_PRO`.
3. **Developer → API Keys** → create key → `DODO_API_KEY`.
4. **Developer → Webhooks → Add endpoint**:
   `https://<your-domain>/v1/webhooks/billing`, subscribe to subscription
   and payment events → copy the signing secret → `BILLING_WEBHOOK_SECRET`.
5. Test with Dodo test mode first: upgrade in PWA **Usage**, pay with a
   test card, confirm the webhook flips the plan and a duplicate delivery
   is idempotent.

Paddle instead: `BILLING_PROVIDER=paddle`, `PADDLE_API_KEY`, price ids in
`BILLING_PRODUCT_PLUS/PRO`, webhook to the same URL, secret in
`BILLING_WEBHOOK_SECRET`.

## 9. Telegram capture bot

1. In Telegram, message **@BotFather** → `/newbot` → name + username →
   copy the token → `TELEGRAM_BOT_TOKEN`.
2. Choose a webhook secret: `openssl rand -hex 32` →
   `TELEGRAM_WEBHOOK_SECRET`.
3. Register the webhook (replace placeholders):
   ```bash
   curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<your-domain>/v1/capture/telegram" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
   ```
4. Message your bot once, get your chat id (e.g. via @userinfobot), set
   `TELEGRAM_ALLOWED_CHAT_IDS=<id>` so only you can capture. This is
   **required**: with a webhook secret but no allowlist the endpoint
   returns `503 telegram_not_configured` and captures nothing.
5. Send the bot a link or note; it should land in Inbox (social links as
   link cards — never scraped). Telegram captures count against the
   owner's quota/entitlement bucket: by default the first login in
   `ONE_BRAIN_OWNER_GITHUB_LOGINS`; set `TELEGRAM_OWNER_USER_ID` only to
   match a different billing `user_id`. A failed capture is **not**
   dedupe-marked, so Telegram redelivery reprocesses it.

## 10. Domain + DNS (when ready)

1. Buy/transfer a domain into Cloudflare (or add the zone).
2. Workers & Pages → `one-brain-api` → **Settings → Domains & Routes →
   Add custom domain** → `api.<domain>` (and the Pages project for
   `app.<domain>` / apex).
3. Update `PUBLIC_BASE_URL`, `MCP_AUDIENCE`, GitHub OAuth callback, GitHub
   App webhook, billing webhook, Telegram webhook to the new origin.
4. Set `COOKIE_SECURE=1`.

## 11. Smoke checklist (after each activation step)

- [ ] `GET /health` returns `{"ok":true}`; `GET /v1/health/detail`
      (staff/local) mode + configured flags match what you just set.
- [ ] A non-owner GitHub account gets `403 not_owner` at sign-in.
- [ ] Sign in with GitHub; `/v1/me` shows your login.
- [ ] Create a read token; `POST /mcp` tools/list works; save is refused.
- [ ] Create a capture token; connect Cursor/Claude Code; save + search.
- [ ] Vault verify: private ok; a public test repo is refused.
- [ ] Sync now commits to the vault repo; edit in GitHub → re-index.
- [ ] Instagram link → link card, never scraped. Article link → summary.
- [ ] Export downloads a .tar with your items.
- [ ] Billing test-mode upgrade flips plan; duplicate webhook is a no-op.
- [ ] Telegram note lands in Inbox; wrong secret is rejected.
- [ ] `ONE_BRAIN_PAUSE_INGESTION=1` pauses capture, reads still work.
- [ ] CI green (docs/ci/README.md to activate the workflow).

## 12. Cost notes (verify current pricing before committing)

- **GitHub**: free for private repos + Apps at this scale.
- **Supabase**: free tier to start; Pro (~$25/mo) when you outgrow it.
- **Cloudflare Workers/Queues/R2**: free tier covers early alpha; paid
  Workers plan (~$5/mo) raises limits. Queues/R2 are usage-priced, small
  at this volume.
- **Gemini**: paid per token; extraction is short prompts — set a budget
  alert in Google Cloud. This is the main variable cost; quotas in
  `PLANS` (20/120/400 items) bound it per user.
- **Groq**: per audio minute; media-minute quotas bound it.
- **Dodo/Paddle**: Merchant-of-Record percentage per transaction, no
  monthly fee. At $4/$9, check the effective take after fees + taxes.
- Rule from the blueprint: limits gate new processing only — a lapsed or
  over-quota user never loses read/export access to their own brain.

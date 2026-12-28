# Activation — go live on free tiers

Launch needs exactly three accounts: **Cloudflare Workers free**,
**Supabase free** (Google login + database), and a **GitHub App**.
Queues, R2, billing, Telegram, a custom domain and AI providers are
**optional adapters** — add them later; the code paths stay, disabled
until their env is set. Nothing here is live until you do these steps;
unconfigured features return `503 not_configured`, never a fake success.

User flow once live: **Sign in with Google → Connect GitHub → Vault
ready.** Connect GitHub auto-creates a private `one-brain-vault` repo in
the user's account; if creation is not permitted, the app shows the
manual fallback box (create it private, tick "Add a README file", Connect,
select only that repo, Connect again).

## Warnings first (free-tier realities)

- **Supabase free projects pause** after inactivity and the free plan
  allows **2 projects** per organization. A paused project means the API
  is down until you unpause it in the dashboard. Plan for a paid tier or a
  keep-alive before real users depend on it; never promise uptime on free.
- **Cloudflare Workers free** has a **10ms CPU** limit per request.
  Normal API/MCP/search requests fit; heavy extraction/transcription does
  not — that is what the optional Queue + paid plan are for.
- **Google verification/domain:** Google OAuth consent screens in
  "Testing" mode only allow listed test users. Public launch needs Google
  verification, which generally requires a **domain you own** with privacy
  policy/terms pages — a `workers.dev` subdomain may not pass. Budget time
  for verification; test users work immediately.
- **never Gemini free tier for user content.** Free-tier Gemini may use
  inputs for training. If you enable extraction/embeddings, use a **paid**
  Gemini key (or another provider with a no-training commitment). The app
  works without any AI provider: notes, search (labelled hash-embedding
  fallback), MCP and sync need none.
- The Supabase **service role key bypasses RLS**. It lives only in Worker
  secrets, never in the browser. Tenant isolation is enforced in the API
  (every query is `user_id`-scoped) and covered by isolation tests.

## 1. Supabase (free): database + Google login

1. Create a project at supabase.com (free tier; note the pause/2-project
   warning above). Save the project URL, `anon` key and `service_role` key
   (Settings → API).
2. Apply migrations in order (SQL editor or Supabase CLI):
   `supabase/migrations/20261228000001_one_brain.sql`,
   `20261229000002_search_and_ops.sql`,
   `20261229000003_multi_tenant_durable.sql`,
   `20261229000004_vault_mapping_full_name_lower.sql` (normalizes
   `vault_mappings.full_name` to lowercase; the app stores/queries it
   lowercase only, matching GitHub's case-insensitive repo names),
   `20261229000005_account_tombstone_generation.sql` (adds
   `app_users.deleted_at` + `app_users.generation`: account deletion
   retains the `app_users` row as a tombstone — PII cleared — and
   re-registration increments generation, so pre-deletion queue jobs and
   late writes from other isolates cannot resurrect the account;
   auth/production writes with no generation stamp or no `app_users`
   row fail closed — sign in again if a pre-generation session is
   refused for writes).
   Migration 3 creates the tenant tables (`app_users`, `vault_mappings`,
   `tenant_items`, `tenant_projects`, `ingestion_jobs`, `billing_events`,
   `entitlements`, `webhook_dedupe`), adds tenant columns to existing
   tables, converts `user_id` to text, drops/recreates RLS policies
   text-safe (`user_id = auth.uid()::text`) on every tenant table, and
   adds NON-partial unique `(user_id, record_id)` indexes matching
   PostgREST `on_conflict=user_id,record_id`.
   **Not yet verified against real Postgres** (no psql/docker in the
   build environment): covered by a static SQL test + enforcing fake
   PostgREST only. Before first production apply, run migrations 1–5 on
   a throwaway Supabase/Postgres and exercise an upsert per tenant table.
   If duplicate non-null `(user_id,record_id)` pairs already exist,
   index creation fails loudly — dedupe first.
3. Authentication → Providers → **Google**: enable it. Create a Google
   Cloud OAuth client (Web) and paste its client id/secret into Supabase.
   In Google Cloud, add the Supabase callback
   `https://<project>.supabase.co/auth/v1/callback` as an authorized
   redirect URI.
4. Authentication → URL Configuration: Site URL = your Worker URL;
   Redirect URLs include `https://<your-worker>/auth/google/callback`.

## 2. GitHub App (vault connect + sync)

1. GitHub → Settings → Developer settings → **GitHub Apps → New**.
   - Homepage URL: your Worker URL.
   - Callback URL: `https://<your-worker>/auth/github/connect/callback`
     (add `https://<your-worker>/auth/github/callback` too if you want
     GitHub sign-in as an alternative to Google).
   - Webhook URL: `https://<your-worker>/v1/webhooks/github`; set a webhook
     secret and keep it for `GITHUB_WEBHOOK_SECRET`.
   - Permissions: Repository **Contents read/write**, **Metadata read**,
     and **Administration** (repository creation) so Connect can
     auto-create the private `one-brain-vault`. Account: **Email read**.
   - Subscribe to events: Push, Repository, Installation,
     Installation repositories.
   - "Where can this GitHub App be installed?" → **Any account**.
2. Generate a private key (.pem) and note App ID, Client ID, Client secret.
3. Optional alternative sign-in: a separate GitHub **OAuth App** with
   callback `https://<your-worker>/auth/github/callback`.

## 3. Cloudflare Workers (free): API + web app

1. `npx wrangler login`, set `PUBLIC_BASE_URL` in `wrangler.toml` to your
   Worker URL, then `npx wrangler deploy`. The web app in `apps/web` is
   served from the Worker via the `[assets]` binding.
2. Set secrets (never commit them):
   ```bash
   npx wrangler secret put SUPABASE_URL
   npx wrangler secret put SUPABASE_ANON_KEY
   npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   npx wrangler secret put SESSION_SECRET          # openssl rand -hex 32
   npx wrangler secret put GITHUB_APP_ID
   npx wrangler secret put GITHUB_APP_CLIENT_ID
   npx wrangler secret put GITHUB_APP_CLIENT_SECRET
   npx wrangler secret put GITHUB_APP_PRIVATE_KEY  # PEM, \n-escaped ok
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   # optional GitHub sign-in alternative:
   npx wrangler secret put GITHUB_OAUTH_CLIENT_ID
   npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET
   ```
   Production — and any auth-configured deployment, Node API included —
   fails closed (`503 supabase_not_configured`, Node refuses to start)
   until Supabase env is set. `ALLOW_LOCAL_MODE=1` is the only explicit
   local-dev escape hatch; never set it in production.
   Per-user vault sync uses each user's stored mapping (repo +
   installation from Connect GitHub) and mints that installation's
   token. `ONE_BRAIN_VAULT_REPO`/`GITHUB_APP_INSTALLATION_ID` are legacy
   LOCAL-tenant only and are never used for another tenant; do not set
   them for a multi-tenant deployment. GitHub sign-in tenant ids are
   `gh:<github-id>` (bare-id tenants from earlier builds are orphaned —
   re-connect/re-import if you had one; `STAFF_USER_IDS` must use the
   `gh:` form). Staff-by-email requires a verified email.
3. Staff (metadata-only admin) is optional: set var
   `STAFF_GITHUB_LOGINS` or `STAFF_EMAILS`/`STAFF_USER_IDS` in wrangler.toml.

## 4. Smoke checklist (real accounts)

- [ ] Open the Worker URL: web app loads; Sign in with Google works.
- [ ] Connect GitHub: private `one-brain-vault` created (or fallback box
      shown and manual path completes); Vault shows verified private.
- [ ] Save a note; search finds it; a second Google/GitHub account cannot
      see it (search, graph, export, MCP).
- [ ] Create a PAT; remote MCP `tools/list` + `search_knowledge` work;
      PAT cannot export or manage tokens.
- [ ] Download graph SVG + JSON export; contents are only your items.
- [ ] Restart/cold isolate: data still there (Supabase durable).
- [ ] Push a Markdown edit to the vault repo: webhook re-indexes it.
- [ ] Make the vault repo public (test account): sync pauses, no writes.

## 5. Optional adapters (later, each independent)

- **Queues** (ingestion off the request path) and **R2** (uploads):
  uncomment the bindings in `wrangler.toml`, create queue/bucket, redeploy.
- **Crons** (weekly digest, nightly reconcile): uncomment `[triggers]`.
- **Billing** (Dodo/Paddle): `BILLING_PROVIDER`, API key, product ids,
  `BILLING_WEBHOOK_SECRET`; webhook to `/v1/webhooks/billing`.
- **Telegram capture**: bot token + webhook secret + allowed chat ids +
  `TELEGRAM_USER_ID` (the tenant captures belong to). All four are
  required — without `TELEGRAM_USER_ID` capture fails closed (503).
- **AI providers**: paid Gemini key and/or Groq key. Never Gemini free
  tier for user content (see warnings).
- **Custom domain**: add in Cloudflare; update `PUBLIC_BASE_URL`, Supabase
  redirect URLs, GitHub App callbacks, Google consent screen.

## Local development (no accounts)

`npm start` with no auth env = local-dev mode on loopback: file vault,
labelled `x-one-brain-mode: local`. Multiple dev users for isolation
testing: send header `x-one-brain-dev-user: alice` (or cookie
`one_brain_dev_user`). Dev users are never honoured when auth is
configured or in production. Local-dev limit: without Supabase there is
no durable deletion tombstone/generation — account deletion is an
in-process tombstone only (a deleted dev user stays blocked until the
process restarts) with no cross-process resurrection guarantee. The
durable guarantees require the Supabase backend + migrations 1–5.

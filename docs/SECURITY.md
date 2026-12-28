# Security

- **Private vault, user-owned.** Production vault = private GitHub repo.
  Refuse to write to a public repo; pause sync if it becomes public (Phase 2).
- **No secrets in the brain.** Redaction (API keys, GitHub/AWS/Google/Slack
  tokens, JWTs, private keys, password assignments, bearer tokens) runs
  before every vault write, in core, API, MCP and CLI paths. Tested.
- **No raw session logs.** The Entire collector reads checkpoint metadata
  only. Full history stays in each project repository.
- **No scraping.** Instagram/Facebook (and other social) links become link
  cards asking for a user-supplied file or note. No automated collection,
  no social passwords or cookies, ever.
- **SSRF-safe.** User URLs are validated (http/https only, no embedded
  credentials, private/local/metadata addresses refused) and **never fetched**
  server-side in Phase 0+1.
- **Auth boundary (Phase 0+1).** No user auth yet. API binds `127.0.0.1`
  by default; MCP/CLI are local-process trust. Do not expose beyond
  loopback until Phase 2 auth. HTTP Entire collection is disabled unless
  `ONE_BRAIN_ENTIRE_REPOS` allowlists exact repo paths.
- **Prompt injection.** Retrieved memory is labelled untrusted data in
  context packs. Agent `save_knowledge` lands in Inbox for review;
  `record_decision` is `ready` immediately (it is an explicit decision,
  and superseding is explicit) — review decisions in the project view. Extraction (Phase 2) must use a
  fixed workflow with schema validation and no tools for the reading model.
- **Tenant isolation (Phase 2).** Supabase RLS is vault-scoped on every
  table. A service-role key bypasses RLS, so the API data layer must always
  filter by `vault_id` and isolation must be tested per endpoint.
- **Tokens (Phase 2).** Personal access tokens shown once, stored hashed,
  scoped, revocable. GitHub App with Contents RW + Metadata R on the single
  selected vault repo only.
- A private repo is not end-to-end encrypted; say so plainly to users.
- `.env` is gitignored; only `.env.example` placeholders are committed.

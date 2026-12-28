# Roadmap

## Phase 0+1 — done locally
Core vault format, redaction, hybrid ranking (hash-vector fallback),
context packs, Entire collector adapter, MCP stdio tools, HTTP API,
PWA, CLI, Supabase migration SQL, tests + smoke.

## Phases 2–5 + multi-tenant durable — code complete, activation pending (2026-12-29)
Multi-tenancy (no owner gate), durable Supabase backend, Google login via
Supabase Auth, GitHub connect with auto-created private vault + fallback,
graph/SVG/Mermaid/JSON export, Worker-served web app. Launch = Cloudflare
Workers free + Supabase free + GitHub App; queues/R2/billing/Telegram/
domain optional.
All of the following is implemented and tested with mocked providers.
**None of it is live** until the operator accounts in
[ACTIVATION.md](ACTIVATION.md) exist; activation is env-only.

- **Phase 2 capture + sync:** GitHub OAuth (PKCE) + signed sessions, scoped
  PATs (shown once, hashed), remote MCP `POST /mcp` + protected-resource
  metadata, vault verify (public refused) / outbox sync / rebuild,
  webhook re-index + pause-on-public/deleted/revoked, Supabase client +
  hybrid-search RPC migration, ingestion engine (classify → link-card /
  extract / transcribe, schema-validated, quotas, pause switch).
- **Phase 3 alpha surface:** full PWA (19 hash routes incl. onboarding,
  pricing, legal, status, admin), weekly digest, Telegram + iOS Shortcut
  capture, admin overview (metadata only), metrics + audit endpoints,
  structured request logs, Cloudflare Worker (fetch/queue/cron) +
  `wrangler.toml` bindings.
- **Phase 4 paid launch surface:** plans $0/$4/$9, usage metering,
  Merchant-of-Record checkout adapter (Dodo/Paddle), signed + idempotent
  billing webhooks, grace period, export (.tar) and account deletion with
  honest remains list, DPDP/privacy/terms/refunds pages (grievance officer
  placeholder must be filled before public launch).
- **Phase 5 ops:** CI workflow template (`docs/ci/`, manual upload),
  activation guide with smoke checklist + cost notes.

## Still open (needs Saba / real accounts / real users)
1. Entire two-laptop test: 2 projects, Antigravity → Cursor, checkpoints
   pushed/fetched, collector reads them cleanly on the second laptop.
2. Activation end to end per ACTIVATION.md, then the smoke checklist
   against real GitHub/Supabase/Cloudflare/billing/Telegram.
3. Alpha: 20–30 testers, retrieval quality bar (top-5 hit rate), error
   states from real use, monitoring alerts.
4. Gemini on 20 public YouTube videos; Groq on real voice notes;
   embedding bake-off on a 50-question retrieval set.
5. Android PWA share target on real phones; MCP clients (Claude Code,
   Cursor, Codex, Antigravity) against the deployed remote MCP.
6. Backups + restore drill, security pass, grievance officer details,
   domain/DNS, legal review before charging anyone.

Stop/pivot check (blueprint): after 8 weeks of alpha, if fewer than 3 in 10
active testers retrieve something in week 4, reconsider.

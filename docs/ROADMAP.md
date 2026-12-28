# Roadmap

## Phase 0+1 — done locally (this repo)
Core vault format, redaction, hybrid ranking (hash-vector fallback),
context packs, Entire collector adapter, MCP stdio tools, HTTP API,
PWA, CLI, Supabase migration SQL, tests + smoke.

## Phase 0 spikes still open (from blueprint/handoff)
1. Entire two-laptop test: 2 projects, Antigravity → Cursor, checkpoints
   pushed/fetched, collector reads them cleanly on the second laptop.
2. GitHub App: create private vault repo on a personal account with
   selected-repositories access; refuse public repos.
3. Supabase GitHub sign-in returning email; MCP clients (Claude Code,
   Cursor, Codex) connecting to remote MCP.
4. Gemini on 20 public YouTube videos; Groq on real voice notes.
5. Android PWA share target on real phones; embedding model bake-off on a
   50-question retrieval set.

## Phase 2 — capture + sync
GitHub vault sync (outbox, one writer per vault, batch commits, webhook
re-index, rebuild), Supabase index, YouTube/article/upload ingestion with
schema-validated extraction, quotas, remote MCP + tokens.

## Phase 3 — alpha
20–30 testers, retrieval quality bar (top-5 hit rate), error states,
monitoring, weekly digest, Telegram/iOS Shortcut capture.

## Phase 4 — paid launch
Merchant-of-Record billing, plans/limits, legal pages (DPDP), backups and
restore drill, security pass, account deletion/export end to end.

Stop/pivot check (blueprint): after 8 weeks of alpha, if fewer than 3 in 10
active testers retrieve something in week 4, reconsider.

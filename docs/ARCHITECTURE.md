# Architecture

Latest direction wins over the blueprint where they conflict:
**Entire unchanged + thin One Brain layer.** One memory across
projects/devices/tools is primary; notes/links secondary.

## Monorepo
- `apps/web` — installable PWA (manifest, service worker, share target),
  capture/inbox/search/projects/connect-agents/vault status. Served by the API.
  Offline shows a clearly labelled demo seed.
- `apps/api` — Node HTTP API, structured errors, SSRF-safe URL validation.
  User URLs are **never fetched** in Phase 0+1.
- `apps/mcp` — MCP stdio JSON-RPC server, 7 tools, persists to the vault.
- `apps/cli` — `doctor`, `connect` (dry-run unless `--write`), `search`,
  `save`, `pull/context`, `collect-entire`.
- `packages/core` — vault Markdown/frontmatter, models, secret redaction,
  hybrid ranking, context-pack compiler, Entire collector, URL classifier,
  local vault store. Zero dependencies, Node 20+ ESM.
- `supabase/migrations` — Phase 2 schema (not applied).
- `wrangler.toml` — placeholder only (not deployed).

## Data
Markdown files in the vault are the source of truth
(`knowledge/YYYY/MM/`, `notes/`, `projects/<slug>/decisions/`, `sessions/`).
Production target: that same folder in a private user-owned GitHub repo,
with Supabase Postgres as a rebuildable search index. Decisions carry
`supersedes`/`superseded_by`; superseded items stay for history but are
excluded from search and context packs.

## Retrieval
Keyword score + vector similarity, project boost, "why this result" on every
hit. The vector side is a deterministic hashed bag-of-words embedding
**fallback**, labelled as such in code, API and UI — swap in a real
embedding model behind `embed()` in Phase 2. Context packs are compiled
under a token budget, current decisions first.

## Entire collector
Reads `refs/entire/checkpoints/*` ref names, SHAs and commit subjects from a
local Git repo via `git for-each-ref`. Normalizes each into a short
`session-note`. Never reads raw transcripts/prompts. Graceful when Entire
or the repo is absent. Entire itself is not modified or vendored.

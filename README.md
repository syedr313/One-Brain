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

## Run it (Phase 0+1, local)

Requires Node 20+. No dependencies to install.

```bash
npm test                                   # 14 tests
ONE_BRAIN_VAULT=./vault-data npm start     # API + web/PWA on http://127.0.0.1:8787 (loopback, no auth yet)
node apps/cli/src/cli.mjs doctor
node apps/cli/src/cli.mjs save --title "Use Supabase auth" --body "Why: free tier" --project shop-app
node apps/cli/src/cli.mjs search supabase auth
node apps/cli/src/cli.mjs pull --project shop-app   # prints context pack; --write-agents writes AGENTS.one-brain.md for review
node apps/cli/src/cli.mjs connect          # dry run; --write <config> to write MCP config
node apps/cli/src/cli.mjs collect-entire --repo /path/to/project
```

MCP server (stdio): `node apps/mcp/src/server.mjs` with `ONE_BRAIN_VAULT` set.
Tools: `search_knowledge`, `get_project_context`, `get_source`,
`save_knowledge`, `record_decision`, `link_to_project`, `report_feedback`.

## API

`GET /health` · `POST /v1/notes` · `POST /v1/knowledge` ·
`POST /v1/knowledge/search` · `GET /v1/sources/:id` ·
`POST /v1/knowledge/:id/links` · `GET|POST /v1/projects` ·
`POST /v1/projects/:slug/context` · `POST /v1/ingestions` (link card / note) ·
`POST /v1/collect/entire` · `GET /v1/vault/status`

Errors are structured: `{error:{code,message,cause,fix,docs}}`.

## Honest limits

- Local Markdown vault only. GitHub sign-up/vault sync, Supabase, Cloudflare,
  remote MCP/OAuth, AI extraction and transcription are **prepared, not live**.
- Search vector side is a deterministic local hash embedding fallback,
  clearly labelled — not a trained semantic model.
- Instagram/Facebook links are never scraped: link card + your note/file only.
- Entire collector reads checkpoint ref metadata only; raw transcripts and
  secrets never enter the brain vault. Unpushed work does not reach a new laptop.

Docs: [ARCHITECTURE](docs/ARCHITECTURE.md) · [SECURITY](docs/SECURITY.md) ·
[SETUP](docs/SETUP.md) · [ROADMAP](docs/ROADMAP.md) ·
[BLUEPRINT](docs/BLUEPRINT.md) · [HANDOFF](docs/HANDOFF.md)
(The original .docx blueprint is a binary and is excluded from the GitHub snapshot.)

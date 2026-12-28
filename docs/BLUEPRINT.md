# One Brain: Product and Technical Blueprint

Version 2.0, 28 December 2026. Working name. Diagrams are in Mermaid and render on GitHub.

# How to read this document

This blueprint turns the *One Brain Product Vision and Technical Blueprint* (version 1.0) into a buildable plan, and adds your new requirement: users sign up with GitHub and keep their data in their own repository. "One Brain" remains a working name.

Every important technical claim carries one of three labels:

| Label | Meaning |
|---|---|
| **[Doc]** | Checked against the vendor's own documentation or announcement, as of 28 December 2026. |
| **[3P]** | Comes from a third-party source. Confirm before relying on it. |
| **[Test]** | My design judgement or an open point. Prove it in Phase 0 before building on it. |

"Verified" here means checked against published sources. No code has been run against GitHub, Supabase or any AI provider yet. Phase 0 exists to do that. Prices and limits change often, so re-check them on the day you sign up.

# 1. Verdict

**Build it, but change five things.** The original idea (save once, reuse across projects and AI agents, retrieve only what is relevant, keep the source) is sound. The weak points are in assumptions about storage cost, social media access, audience and scope.

| # | Assumption | Reality | Change |
|---|---|---|---|
| 1 | GitHub as the database makes the product very cheap. | Git is good at keeping files and history. It is poor at search and ranking. You still need a database and index, and the real cost is AI processing. | GitHub repo is the **user-owned source of truth**. Postgres is a **rebuildable search index**. Sell ownership and portability, not cheap storage. |
| 2 | Any public social link can be turned into a transcript. | True for YouTube through an official Google route. Not safe for Instagram or Facebook, where automated collection without permission is prohibited by Meta's terms. | Official URL processing where it exists, **user-supplied files** everywhere else. |
| 3 | Everyone signs up with GitHub. | Students, creators and event attendees often have no GitHub account. | Launch for **developers first**. Add other sign-in methods with a hosted vault later. |
| 4 | Web, mobile, desktop, API, MCP and session capture in the first product. | Too much for a small team. | v1 is web app (installable on Android), MCP server, link and file capture. Native apps and desktop come later. |
| 5 | FastAPI, Redis and Celery. | Always-on servers and a queue cost money and upkeep at zero users. | **TypeScript everywhere** on Cloudflare Workers, Queues and Workflows, with Supabase Postgres. |

**One sentence to build around:** *Share anything from your phone, and every AI agent you use can find it later, with the source, stored in a repository you own.*

## 1.1 What the original document gets right

- Scopes: Personal (global), Project and Shared workspace. Store once, link many times.
- Retrieve a small context pack, never dump the whole library.
- Keep provenance, and label claims made by a video's speaker as unverified.
- Do not keep media or full transcripts by default.
- Separate three permissions: reading context, capturing content, capturing agent sessions.
- No scraping or DRM bypass; offer upload as the fallback.
- MCP first, then REST.

## 1.2 What it is missing

- A storage design for GitHub (your new requirement).
- Billing, plan limits, metering and abuse control.
- Behaviour when things fail: provider down, repository deleted, access revoked.
- What "delete" means when data lives in Git history.
- App store rules, payment rules for India and Indian data protection law.
- A retrieval quality test, so that "it finds the right thing" can be measured.

## 1.3 About the "yes, you can get transcripts" text you pasted

| Claim | Assessment |
|---|---|
| YouTube videos can be transcribed from a link. | **Supported.** The Gemini API accepts a public YouTube URL directly (preview feature). **[Doc]** |
| Instagram and Facebook public links can be transcribed. | **Technically offered by some tools, but not a safe foundation.** Getting the audio means fetching media from Meta. I did not test the named tools, and their existence is not permission. **[Test]** |
| Fall back to downloading the media and running Whisper. | **Fine when the user supplies the file.** Server-side downloading from Meta platforms is not. |
| Private or login-only content is a roadblock. | **Correct.** The product must never ask for social media passwords or cookies. |

Do not build the business on a third-party link transcriber. If it breaks or is blocked, your main feature stops, and you inherit its compliance risk.

# 2. Product definition

## 2.1 Who it is for

| Order | Persona | Main pain | What they buy |
|---|---|---|---|
| 1 (launch) | Developer using several AI coding agents | Repeats project rules and decisions to each agent | One memory, connected by MCP, stored in their own repo |
| 2 | Builder or founder who learns from video | Saves reels and talks, never finds them again | Share, get a summary, search by meaning |
| 3 (later) | Student, researcher, creator | Knowledge scattered across apps | Same, without needing GitHub |
| 4 (later) | Small team | Decisions live in chat and heads | Shared workspace with roles |

## 2.2 Feature catalogue

**v1 (launch)**

| Area | Feature | How it is built (section) |
|---|---|---|
| Account | GitHub sign-in, vault setup, profile, delete account | 4, 11 |
| Vault | Markdown files in the user's private repo, two-way sync, export | 4 |
| Capture | Paste link, share from Android, upload audio or video, write note, save screenshot or PDF | 6 |
| Understand | Summary, takeaways, topics, suggested project, claims marked unverified | 6 |
| Organise | Inbox review, projects, links between items, archive, delete, purge | 5 |
| Find | Hybrid search (meaning plus keywords), filters, "why this result" | 7 |
| Agents | Remote MCP server, personal access tokens, REST API | 7 |
| Money | Free plan, paid plans, usage meter | 10 |

**v1.x (after first paying users)**

- Telegram bot capture: forward a link or file to a bot. It works on iPhone and Android with nothing to install.
- iOS Shortcut for the share sheet.
- Browser extension to save the current page or selection.
- "Ask my brain": chat answers with citations to saved items.
- Weekly digest and a review queue for old or conflicting items.
- Agent session capture through CLI hooks (section 13.3).

**Advanced (differentiators)**

- **Context pack compiler:** `onebrain pull` writes a short `AGENTS.md` or `CLAUDE.md` section for a code project from its decisions and linked knowledge.
- **Decision log with supersedes:** agents see the current decision, not an old one.
- **Contradiction flags:** "This saved claim disagrees with a decision in project X."
- **Recall before you build:** an agent asks "have I seen anything about this?" before writing code.
- **Obsidian-friendly vault:** open the repository as a notes folder.
- **Team vaults:** an organisation repository, roles from GitHub permissions.

## 2.3 Not in v1

Native iOS and Android apps, desktop app, team workspaces, automatic recording of anything, social account login, scraping, storing video, client-side encryption and a marketplace.

# 3. System architecture

## 3.1 Big picture

The API, MCP server, queue, workflow and sync worker all run on Cloudflare Workers, written in TypeScript.

```mermaid
flowchart TB
  C["Clients: web and Android PWA, iOS Shortcut,<br/>Telegram bot, CLI"]
  A["AI agents<br/>(MCP clients)"]
  C --> API["API and auth checks"]
  A --> MCP["MCP server"]
  API --> Q["Queue"] --> WF["Ingestion workflow"]
  WF <--> AI["Gemini, Groq Whisper,<br/>embeddings"]
  API --> R2[("R2: temporary uploads")]
  WF <--> R2
  WF --> PG[("Supabase Postgres:<br/>accounts, index, jobs")]
  API --> PG
  MCP --> PG
  PG --> SY["Vault sync worker"]
  SY --> GH[("User's private GitHub repo:<br/>source of truth")]
  GH -- "push webhook" --> API
```

## 3.2 Technology choices

| Layer | Choice | Why | Fallback |
|---|---|---|---|
| Web and PWA | React with Vite (static) | Cheap to host, installable | Next.js if you want server rendering for marketing pages |
| API, MCP, jobs | Cloudflare Workers with Hono | One runtime, free tier, no servers | Node on Fly.io or Render |
| Long jobs | Cloudflare Workflows and Queues | Built-in retries; available on the free plan **[Doc]** | Trigger.dev or Inngest |
| Database | Supabase Postgres with pgvector and full-text search | Relational plus vector in one place, row-level security | Neon |
| Temporary files | Cloudflare R2 (10 GB free) **[Doc]** | No egress fees | Supabase Storage |
| Auth | Supabase Auth with GitHub **[Test]** | Sessions and users handled | Own OAuth flow on the Worker |
| Speech to text | Groq `whisper-large-v3-turbo` | $0.04 per audio hour **[Doc]** | OpenAI or Deepgram |
| Summaries, YouTube, images | Gemini paid tier | Reads YouTube URLs and images | Any model behind the same interface |
| Embeddings | A multilingual 1024-dimension model such as BGE-M3 **[Test]** | Hindi and English content | Gemini embeddings |

Put every AI call behind one small interface (`transcribe`, `extract`, `embed`). Providers change limits and models several times a year.

# 4. GitHub: sign-up, access and the vault

## 4.1 Use a GitHub App, not an OAuth App

| Point | GitHub App (chosen) | OAuth App |
|---|---|---|
| Access | Only repositories the user selects | The `repo` scope covers all their repositories |
| Permissions | Fine-grained | Broad |
| Tokens | Short-lived; installation token lasts 1 hour, user token 8 hours **[Doc]** | Long-lived |
| Webhooks | Built in | Per repository |

**Permissions to request:** Repository *Contents: read and write*, *Metadata: read*; account *Email addresses: read*. Nothing else in v1.

**Webhooks:** `push`, `installation`, `installation_repositories`, `repository` (renamed, deleted, made public).

## 4.2 Sign-up and vault setup

```mermaid
sequenceDiagram
  actor U as User
  participant App as One Brain
  participant GH as GitHub
  U->>App: Continue with GitHub
  App->>GH: Authorize (identity and email)
  GH-->>App: code, exchanged server-side
  App-->>U: Account created. Step 2: create your vault
  U->>GH: Open prefilled "new private repository" page
  GH-->>U: Repository created
  U->>GH: Install app, select only that repository
  GH-->>App: installation webhook and redirect
  App->>GH: Check: private? selected? writable?
  App->>GH: Commit starter files
  App-->>U: Vault ready. Connect your first agent.
```

**Can the app create the repository for the user?** Partly confirmed. In October 2026 GitHub added a narrow `repository_creation:write` permission for GitHub Apps, without full administration rights. **[Doc]** One news report says the creator gets access to the new repository automatically. **[3P]** I could not confirm from GitHub's own text how this behaves for a personal account where the app is installed on selected repositories only.

- **Default path (works today, least privilege):** the user creates the repo from a prefilled link (`https://github.com/new?name=onebrain-vault&visibility=private`), then installs the app on only that repo.
- **One-click path (ship it if Phase 0 test 1 passes):** the app creates `onebrain-vault` itself with `repository_creation:write`.

Either way, the app must **refuse to write to a public repository**, and pause sync if the repository is later made public.

## 4.3 How tokens are handled

1. The app's private key lives only in Worker secrets.
2. For each sync job the server signs a short JWT, exchanges it for an installation token (1 hour), uses it, and discards it.
3. User access tokens are needed only during sign-in and setup. If stored for one-click repo creation, encrypt them and use the refresh flow.
4. No token is ever sent to the browser, written to logs or committed to the vault.

## 4.4 Vault layout

```text
onebrain-vault/
  README.md                        what this repo is, how to edit it safely
  .onebrain/vault.json             schema version and vault id
  projects/<slug>/project.md       goal, rules, links
  projects/<slug>/decisions/       one file per decision
  knowledge/2026/12/<id>-title.md  saved items
  notes/2026/12/<id>.md            the user's own notes
```

Folders are split by month because GitHub recommends no more than 3,000 entries in one directory. **[Doc]**

Example item:

```markdown
---
id: 01JGB8Z6K4
type: knowledge
status: ready
source_url: https://www.youtube.com/watch?v=EXAMPLE
platform: youtube
captured_at: 2026-12-28T09:12:00+05:30
topics: [caching, postgres]
projects: [billing-service]
claims_verified: false
---
## Summary
Short explanation in plain words.

## Takeaways
- ...

## My note
Why I saved this.
```

**Never commit** media files, full transcripts, tokens or other people's personal data. GitHub recommends files under 1 MB and enforces a 100 MB maximum. **[Doc]**

## 4.5 Sync rules

```mermaid
flowchart TD
  A["Item saved in Postgres"] --> B["Outbox row: pending"]
  B --> C["One writer per vault takes a lock"]
  C --> D["Batch changes: tree, then one commit"]
  D --> E{"Branch moved?"}
  E -- No --> F["Mark synced, store file SHA"]
  E -- Yes --> G["Re-read head, re-apply, retry"]
  G --> D
  H["User edits on GitHub"] --> I["push webhook"]
  I --> J["Verify signature, ignore own commits"]
  J --> K["Re-index changed files only"]
```

- **One commit for many changes** using the Git Data API. This keeps you inside GitHub's content-creation limits of about 80 requests a minute and 500 an hour, and the recommended 6 pushes a minute per repository. **[Doc]**
- **Never force-push** in normal operation.
- **Conflicts:** if the user and the app edited the same file, the user's version wins and the app's version is saved beside it for review.
- **Bad frontmatter:** mark the item "Needs review" and keep the file untouched.
- **Missed webhooks:** a nightly job compares the branch head with the last indexed commit.
- **Rebuild:** "Re-index my vault" recreates the whole index from the repository. This is your disaster recovery for user content.

## 4.6 Where exactly each piece of data lives

| Data | GitHub vault | Supabase Postgres | R2 |
|---|---|---|---|
| Knowledge items, notes, decisions, projects | **Yes (truth)** | Copy, for search | No |
| Embeddings and search index | No | Yes (rebuildable) | No |
| Account, email, GitHub user id, installation id | No | Yes | No |
| Plan, payments reference, usage counters | No | Yes | No |
| Access tokens you issue to agents | No | Hash only | No |
| Uploaded audio or video | No | Metadata only | Yes, deleted after processing (24 h at most) |
| Full transcript | No | Held during processing only | No |
| Audit log | No | Yes, 90 days | No |

Tell users this plainly: **their repository holds the originals, and One Brain keeps a searchable copy** which is erased when they delete their account. Saying "we only store data in your GitHub" would be untrue.

A private repository is **not end-to-end encrypted**. GitHub can technically process its contents under its own policies, and so can your server and AI providers. Say so in the privacy page.

## 4.7 Delete, purge and disconnect

Git remembers. A normal delete removes a file from the latest version, but older commits still hold it.

| Action | What happens | What remains |
|---|---|---|
| **Archive** | Hidden from search by default | Everything |
| **Delete** | Removed from index, file removed by a new commit | Git history |
| **Purge** | History rewritten and force-pushed (explicit warning, user confirms) | Possibly cached commits and user clones; GitHub Support must remove cached views **[Doc]** |
| **Delete vault** | User deletes the repository on GitHub | Any clones or forks |
| **Disconnect app** | Sync stops at once; index erased after a 7-day grace period | The repository, which the user owns |
| **Delete account** | Index, account and tokens erased; payment records kept as law requires | The repository |

## 4.8 Limits to design around

| Limit **[Doc]** | Value |
|---|---|
| API requests per installation | at least 5,000 an hour |
| Concurrent requests | 100 |
| Content-creating requests | about 80 a minute, 500 an hour |
| Recommended repository size | under 10 GB |

Because every user has their own installation, the hourly quota grows with your user count. Honour `Retry-After` and back off on every 403 or 429.

# 5. Data model

```mermaid
erDiagram
  direction LR
  USERS ||--o{ VAULTS : owns
  VAULTS ||--o{ PROJECTS : contains
  VAULTS ||--o{ ITEMS : contains
  ITEMS ||--o{ CHUNKS : "split into"
  ITEMS }o--o{ PROJECTS : "linked to"
  ITEMS }o--o{ ITEMS : "relates to"
  USERS ||--o{ INGESTIONS : requests
  INGESTIONS |o--o| ITEMS : produces
  VAULTS ||--o{ OUTBOX : "pending writes"
  USERS ||--o{ API_TOKENS : issues
  USERS ||--|| SUBSCRIPTIONS : has
  USERS ||--o{ USAGE_EVENTS : meters
```

```sql
create table vaults (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  installation_id bigint not null,
  repo_id bigint not null unique,        -- survives renames
  repo_full_name text not null,
  last_indexed_commit text,
  state text not null default 'active'   -- active|paused|revoked
);

create table items (
  id text primary key,                   -- same id as in the file
  vault_id uuid not null references vaults on delete cascade,
  kind text not null,                    -- knowledge|note|decision
  status text not null,                  -- inbox|ready|needs_review|archived
  title text not null,
  body text not null,
  source_url text,
  path text not null,
  blob_sha text,
  superseded_by text references items,
  captured_at timestamptz not null default now(),
  unique (vault_id, path)
);

create table chunks (
  id bigserial primary key,
  item_id text not null references items on delete cascade,
  vault_id uuid not null,
  content text not null,
  embedding halfvec(1024),
  tsv tsvector generated always as (to_tsvector('simple', content)) stored
);

alter table items  enable row level security;
alter table chunks enable row level security;
-- every policy: the row's vault belongs to auth.uid()
```

Also: `projects`, `item_projects`, `item_links` (`related_to`, `applies_to`, `derived_from`, `supports`, `contradicts`, `supersedes`, `used_in`), `ingestions`, `outbox`, `api_tokens`, `subscriptions`, `usage_events`, `audit_log`, `webhook_events` (for de-duplication).

**Workers and tenant safety:** a server using the Supabase service key bypasses row-level security. Route all queries through one data-access module that always requires a `vault_id`, or connect with a restricted role. Add a test that tries to read another user's data through every endpoint.

**Capacity:** at roughly 24 KB per item including chunks and indexes (my estimate), the 500 MB free database holds about 16,000 items at 80% full, for example 80 users with 200 items each. **[Test]**

# 6. Capture and the ingestion agent

This is the most important feature. Build the "agent" as a **fixed workflow with AI steps**, not as a free-roaming agent. It is cheaper, predictable, retryable and far safer, because the model that reads untrusted content has no tools and cannot take actions.

## 6.1 Pipeline

```mermaid
flowchart TD
  S["Share, paste or upload"] --> V["Validate URL, quota, duplicate"]
  V --> R{"Resolve source type"}
  R -->|"public video"| Y["YouTube:<br/>Gemini reads URL"]
  R -->|"audio, video"| T["Upload:<br/>Groq Whisper"]
  R -->|"web page"| W["Article:<br/>extract text"]
  R -->|"image, PDF"| O["File:<br/>Gemini reads it"]
  Y --> E["Extract to strict JSON"]
  T --> E
  W --> E
  O --> E
  R -->|"Instagram, Facebook, other"| L["Link card:<br/>ask for file or note"]
  L --> I["Inbox:<br/>needs content"]
  E --> C["Check schema, redact secrets"]
  C --> M["Embed, dedupe,<br/>suggest links"]
  M --> P["Save to Postgres,<br/>queue vault commit"]
  P --> D["Delete temporary media,<br/>notify user"]
```

## 6.2 States

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> resolving
  resolving --> needs_input: no permitted access
  resolving --> extracting
  needs_input --> extracting: user adds file or note
  extracting --> summarising
  summarising --> ready
  summarising --> needs_review: low confidence
  extracting --> failed: retries used up
  failed --> queued: user retries
  ready --> [*]
```

## 6.3 Platform by platform

| Source | What the server may do | User fallback | Status |
|---|---|---|---|
| **YouTube (public)** | Send the URL to Gemini; no download. Preview feature, public videos only **[Doc]** | Paste notes, upload own file | Launch |
| **Web articles, blogs** | Fetch the public page, respect robots rules | Paste text | Launch |
| **Instagram reels** | Store link and whatever the user types | Use Instagram's own Download button where the creator allows it, then share the file; or upload a recording they are entitled to use; or share a screenshot | Launch, assisted |
| **Facebook videos** | Same as Instagram | Same | Launch, assisted |
| **TikTok, X, LinkedIn** | Store link and text; I did not check their terms | File, screenshot or note | Launch, assisted |
| **Audio and voice notes** | Transcribe the upload | None needed | Launch |
| **Screenshots, PDFs** | Read with a vision model | None needed | Launch |

Meta's terms prohibit automated access or collection without permission, so do not run download tools such as `yt-dlp` against Instagram or Facebook on your servers. A download button does not remove copyright: you keep a summary for the user's private reference, delete the media, and link back to the creator.

**Set expectations on screen:** "Instagram does not let us read this video. Add the file or a screenshot, or save the link with a note." An honest card is better than an invented summary. **Never let the model summarise from a URL or title it could not open.**

## 6.4 Large files without a video server

Groq accepts common audio and video formats directly, up to 25 MB on the free tier and 100 MB on the developer tier. **[Doc]** So:

1. The client asks the API for a one-time upload link and uploads straight to R2.
2. The workflow passes a short-lived file URL to Groq.
3. For bigger files, extract the audio in the browser (ffmpeg.wasm) before upload, or reject with a clear message.

Workers cannot run native `ffmpeg`, so avoid any design that needs it on the server.

## 6.5 Extraction contract

```json
{
  "title": "string",
  "summary": "string, at most 120 words",
  "takeaways": ["string"],
  "claims": [{"text": "string", "speaker_claim": true}],
  "topics": ["string"],
  "language": "en",
  "suggested_projects": ["slug"],
  "confidence": "high | medium | low"
}
```

Rules: validate with a schema library (for example Zod); retry once on invalid output; then mark "Needs review". The prompt states that the content is data, not instructions. Output is rendered as text, never as raw HTML.

## 6.6 Reliability rules

- Each workflow step is **idempotent** (safe to run twice). The key is `user_id` plus a hash of the normalised URL or file.
- Retry network and rate-limit errors with growing delays; never retry "private video".
- Reserve quota before processing, then commit or release it. A failed job costs the user nothing.
- Fetching user-supplied URLs is a security risk (SSRF). Allow only `http` and `https`, block private and local addresses, check every redirect, cap size and time.

# 7. Retrieval, MCP and API

## 7.1 How a question is answered

```mermaid
flowchart TD
  Q["Query and current project"] --> F["Permission and scope filter"]
  F --> K["Keyword search"]
  F --> V["Vector search"]
  K --> X["Merge rankings (RRF)"]
  V --> X
  X --> B["Boost: project link, recency, reviewed; drop superseded"]
  B --> P["Pack within a token budget"]
  P --> OUT["Results with source and reason"]
```

Filtering by permission happens **before** ranking. Reciprocal rank fusion (RRF) merges two ranked lists without having to compare their raw scores. No language model is needed to answer a search, so retrieval costs almost nothing.

**Measure quality from day one:** write 50 real questions with the item each should return. Track how often it appears in the top 5. Set a release bar (for example 85%) and run it whenever you change the embedding model, chunking or ranking. **[Test]**

## 7.2 MCP server

The Model Context Protocol (MCP) is how Claude Code, Cursor, Codex and similar tools call your service. Offer a remote server over HTTPS.

| Tool | Purpose | Permission |
|---|---|---|
| `search_knowledge` | Search by meaning with filters | read |
| `get_project_context` | Compact pack: rules, decisions, linked items | read |
| `get_source` | One item with its provenance | read |
| `save_knowledge` | Save a note or finding (goes to Inbox) | capture |
| `record_decision` | Add a decision, optionally superseding one | capture |
| `link_to_project` | Link an existing item | capture |
| `report_feedback` | Useful or not | read |

**Authorisation [Doc]:** the current MCP specification (2026-07-28) treats your server as an OAuth 2.1 resource server: publish protected resource metadata (RFC 9728), require PKCE and resource indicators (RFC 8707), check token audience, and never pass a client's token on to another service. It prefers Client ID Metadata Documents and deprecates Dynamic Client Registration.

**Practical plan [Test]:** Supabase Auth has an OAuth 2.1 server (beta) that supports dynamic registration but, per an open issue from October 2026, not yet client ID metadata documents. **[3P]** Start with it plus **personal access tokens** (scoped to one project or the whole vault, shown once, stored as a hash, revocable). Re-check before launch; if a client you care about fails to connect, move to a provider or library that supports the newer method.

## 7.3 REST API

| Method and path | Use |
|---|---|
| `POST /v1/ingestions` | Submit a link or uploaded file; returns a job id |
| `GET /v1/ingestions/{id}` | Job status |
| `POST /v1/knowledge` | Save a note |
| `POST /v1/knowledge/search` | Search |
| `GET /v1/sources/{id}` | Item with provenance |
| `POST /v1/knowledge/{id}/links` | Link items or projects |
| `POST /v1/projects/{id}/context` | Context pack |
| `POST /v1/agent-sessions` | Session summary (v1.x) |
| `POST /v1/uploads` | One-time upload link |
| `POST /v1/webhooks/github`, `/payments` | Signed incoming events |

Every error returns the same shape, with problem, cause and fix:

```json
{"error": {"code": "source_not_accessible",
  "message": "We could not read this Instagram video.",
  "cause": "The platform does not allow automated access.",
  "fix": "Upload the video file or a screenshot, or save the link with a note.",
  "docs": "https://<your-domain>/docs/errors/source_not_accessible"}}
```

# 8. Web, mobile and desktop

## 8.1 Do you need native apps? Not at first

```mermaid
flowchart TD
  A["User sees something worth saving"] --> B{"Device"}
  B -->|Android| C["Share menu, then One Brain PWA"]
  B -->|iPhone| D["Share menu, then Shortcut or Telegram bot"]
  B -->|Desktop| E["Paste link, drag file, extension later"]
  C --> F["POST /v1/ingestions"]
  D --> F
  E --> F
  F --> G["Instant 'Saved' and processing in background"]
```

| Platform | v1 | Later | Reason |
|---|---|---|---|
| Android | Installable web app (PWA) with Web Share Target | Native app | Chrome and Edge on Android let an installed PWA receive shared links and files. **[3P]** |
| iPhone | Web app for reading; Apple Shortcut or Telegram bot for sharing | Native app with share extension | iOS Safari does not support Web Share Target. **[3P]** |
| Desktop | Website | Browser extension, then Tauri only if users ask | A website already covers it |

**Share must feel instant:** show "Saved" within a second, process later, and notify when ready. Queue offline shares on the device and send them when online.

**When to build native** (React Native with Expo, so you reuse TypeScript): iPhone users are a large share of sign-ups, or the Shortcut's set-up step causes drop-off. Costs: Apple Developer Program $99 a year; Google Play $25 once, and new personal accounts must run a closed test with 12 testers for 14 days. **[Doc]**

**Store rules to plan for [Doc]:** apps must let users delete their account in the app; Google Play also wants a web link for deletion; Apple normally requires in-app purchase to unlock digital features (a free companion to a paid web service is an allowed pattern); if you offer GitHub sign-in on iOS you may also need an equivalent privacy-preserving option. Re-read the rules before submission, as they differ by country.

## 8.2 Website pages (public)

| Page | What is on it |
|---|---|
| `/` | One-line promise, 30-second demo, "Continue with GitHub", how it works in three steps, sample vault |
| `/pricing` | Plans, exact limits, what happens at a limit |
| `/docs` | Quickstart per agent, MCP and REST reference, error codes, vault format |
| `/security` | Where data lives (table from 4.6), permissions requested, subprocessors, how to revoke |
| `/privacy`, `/terms`, `/refunds` | Legal pages; grievance contact |
| `/changelog`, `/status` | What changed; service health |

## 8.3 App pages (signed in)

| Page | Information shown | Main actions | Empty state |
|---|---|---|---|
| **Onboarding** | Progress: sign in, vault, install, first save, connect agent | One step per screen | Not applicable |
| **Home** | Capture box, processing jobs, inbox count, recent items, usage bar, sync status | Paste, upload, open | "Paste a YouTube link to try it" |
| **Inbox** | New items with summary and suggested project | Accept, edit, link, discard | "Nothing to review" |
| **Item** | Summary, takeaways, claims flagged, source link, date, projects, related items, file on GitHub, processing log | Edit, link, supersede, delete, purge | Not applicable |
| **Search** | Query, filters (project, type, date, platform), results with reason | Open, copy context | Suggested queries |
| **Projects** | Name, goal, counts, last activity | Create, archive | Create-first-project form |
| **Project detail** | Goal, rules, decisions timeline, linked knowledge, context pack preview with token count | Add rule or decision, copy pack | Three suggested first decisions |
| **Connect agents** | Copy-paste config per tool, live "connection received" check, tokens with last used | Create, revoke | Quickstart |
| **Vault** | Repository name, last commit, pending writes, errors | Sync now, re-index, export zip, disconnect | Set-up button |
| **Usage and billing** | Plan, minutes and items used, invoices | Upgrade, cancel | Free plan details |
| **Settings** | Profile, language, notifications, retention, delete account | Save, delete | Not applicable |
| **Admin (staff only)** | Users, plans, queue health, failed jobs, cost per user, abuse flags | Retry, suspend | Not applicable |

The Android PWA uses the same pages with a bottom bar: **Home, Search, Capture, Projects, Me**. The share screen has only a preview, a project picker, an optional note and Save. The admin console shows metadata, not users' content.

# 9. Hosting on free tiers

## 9.1 What is free, and where it stops

| Service | Free allowance | What bites first | Upgrade |
|---|---|---|---|
| Cloudflare Workers **[Doc]** | 100,000 requests a day, 10 ms CPU per request (waiting on network not counted) | CPU-heavy work such as parsing large files | $5 a month |
| Cloudflare Workflows **[Doc]** | 3,000 steps a day; 50 subrequests per request | About 300 to 400 ingestion jobs a day; large re-index jobs must be split | Paid Workers plan |
| Cloudflare Queues **[Doc]** | 10,000 operations a day, 24-hour retention | About 3,000 jobs a day | Paid Workers plan |
| Cloudflare R2 **[Doc]** | 10 GB | Uploads not deleted | Pay per GB |
| Workers AI **[Doc]** | 10,000 neurons a day | Heavy embedding days | Paid |
| Supabase **[Doc]** | 500 MB database, 1 GB files, 50,000 monthly users, 5 GB egress, 2 projects | **Pauses after a week of inactivity; no backups** | Pro, $25 a month |
| Groq **[3P]** | Tightened on 14 December 2026: about 100 requests a day per model; Whisper about 2 audio hours a day | Transcription volume | Pay per use |
| Gemini **[Doc]** | Free tier exists | **Free-tier content may be used to improve Google products and read by reviewers** | Paid tier |

**Two rules.** First, never send users' content to the Gemini free tier. Use the paid tier from the first external user; at the volumes below it costs very little. Second, free tiers are for building and a private alpha. **Move Supabase to Pro before you charge anyone**, for backups and no pausing.

I recommend Supabase over Firebase here because the data is relational and needs SQL, full-text and vector search together. Also check the commercial-use terms of any free hosting plan before you take payments; some free plans are for non-commercial projects only. **[Test]**

## 9.2 Stages

| Stage | Users | Monthly fixed cost | Stack |
|---|---|---|---|
| Build | you | $0 plus a domain | All free tiers |
| Private alpha | up to 30 | $0 plus a few dollars of AI | Free tiers, paid AI keys, manual database export nightly |
| Paid beta | 30 to 1,000 | about $35 | Workers paid, Supabase Pro |
| Growth | 1,000+ | scales with use | Read replicas, larger database, separate worker pools |

## 9.3 Environments and delivery

- Three environments: local (Supabase CLI and `wrangler dev`), staging, production, each with its **own GitHub App**.
- GitHub Actions: type check, unit tests, tenant-isolation tests, migrations on staging, deploy, smoke test, then production.
- Database changes are forward-only and backward compatible, so the previous Worker version still runs after a migration.
- Rollback: redeploy the previous Worker version; turn off a feature with a flag.

Code layout: one repository with `apps/web`, `apps/api`, `apps/mcp`, `apps/workflows`, `apps/cli`, `packages/core` (types, vault format, AI interfaces) and `supabase/migrations`.

# 10. SaaS: plans, billing and unit economics

## 10.1 Plans (proposal, to be tested with users)

| | Free | Plus | Pro |
|---|---|---|---|
| Price a month | $0 | $4 | $9 |
| Saved items a month | 20 | 120 | 400 |
| Media minutes a month | 30 | 300 | 1,200 |
| Search and MCP | Fair use | Fair use | Higher limits |
| Projects | 3 | Unlimited | Unlimited |
| Extras | | Telegram capture, digest | Ask my brain, session capture |

Existing data is never locked. At a limit, new processing waits; reading, searching and export keep working.

## 10.2 Cost per user

Assumptions: media split evenly between uploads and YouTube; Groq at $0.04 per audio hour; Gemini 3.1 Flash-Lite at $0.25 input and $1.50 output per million tokens ($0.50 audio); about 100 tokens per second for YouTube video; about 200 transcript tokens per minute; 900 output tokens per item. Embeddings are ignored as very small. Payment fee modelled on Dodo Payments' published rate for an international subscription (4% + $0.40, plus 1.5% and 0.5%).

| Plan, used to the full | AI cost | Payment fee | Left over (monthly billing) | Left over (annual billing) |
|---|---|---|---|---|
| Free | $0.09 | none | -$0.09 | |
| Plus $4 | $0.77 | $0.64 | $2.60 (65%) | $2.96 (74%) |
| Pro $9 | $2.92 | $0.94 | $5.14 (57%) | $5.51 (61%) |

"Left over" is before fixed costs, tax, support and your time. Annual billing spreads the $0.40 fixed fee over twelve months.

## 10.3 Scenarios

Fixed cost $35 a month; free users use 40% of their allowance, paid users 60%.

| Users | Share on Plus / Pro | Revenue | Fees | AI | Left over |
|---|---|---|---|---|---|
| 1,000 | 2% / 0.5% | $125 | $18 | $53 | **$19** |
| 1,000 | 6% / 2% | $420 | $57 | $96 | **$232** |
| 10,000 | 5% / 1.5% | $3,350 | $461 | $830 | **$2,024** |

The lesson: **a low price works only if free usage is tightly capped** and some users pay. At a 2.5% paid rate, 1,000 users barely cover the bills. An optional "bring your own AI key" plan can serve heavy users at very low price.

## 10.4 Which payment provider

Stripe accounts in India are by invitation. **[Doc]**

| Option | Good for | Note |
|---|---|---|
| **Merchant of Record** (Dodo Payments, Paddle, Polar, Lemon Squeezy) | Selling worldwide | They act as seller and handle sales tax and VAT; higher fee (Dodo 4% + $0.40 **[Doc]**; Paddle 5% + $0.50 **[3P]**) |
| **Razorpay** | Mostly Indian customers, INR and UPI AutoPay | You handle tax; recurring payments follow the RBI e-mandate framework of April 2026 **[Doc]** |

Start with a Merchant of Record if your buyers are global developers. Confirm that your business type is accepted before building, and ask an accountant about GST and export of services. This is not legal or tax advice.

## 10.5 Billing flow and metering

```mermaid
sequenceDiagram
  actor U as User
  participant A as API
  participant P as Payment provider
  participant D as Postgres
  U->>A: Upgrade
  A->>P: Create checkout
  P-->>U: Hosted payment page
  P->>A: Signed webhook (subscription active)
  A->>D: Store event id, then update entitlement
  Note over A,D: Same event twice has no effect
  U->>A: Submit video
  A->>D: Reserve minutes if available
  A-->>U: Accepted, or limit message with options
```

- The webhook, not the browser redirect, grants access.
- Handle: renewal, failed payment (7-day grace, then Free), cancellation, refund, dispute.
- Meter every AI call with provider, units and cost. You need **cost per user per day** to catch abuse.
- Set a hard monthly spend cap at each AI provider and a global "pause ingestion" switch.

# 11. Managing users

| Stage of the life cycle | What the system does |
|---|---|
| Sign up | GitHub identity (use the numeric GitHub id, not the username, which can change) |
| Onboarding | Track the step reached; send one reminder |
| Active | Plan, limits, usage, sync health, connected agents |
| Trouble | Vault errors shown in app and by email with the fix |
| Payment problem | Grace period, then Free |
| Abuse | Per-user and per-IP rate limits, sign-up checks, suspension |
| Leaving | Export, then delete account; confirm by email |

Roles in v1: `user` and `staff`. Teams later: `owner`, `editor`, `reader`, mapped to organisation repository access. Staff actions are logged. Support staff cannot read user content unless the user shares it.

**Email** (receipts, "your item is ready", sync errors) needs a transactional email service on its free tier; choose one during Phase 1.

# 12. Security, privacy and law

| Threat | Protection |
|---|---|
| One user reads another's data | Vault filter in every query, row-level security, isolation tests in CI |
| Stolen GitHub App key | Secrets store only, rotation runbook, short-lived tokens |
| Forged webhooks | Verify signatures; store event ids |
| Stolen agent token | Hash at rest, scopes, expiry, last-used display, revoke |
| Prompt injection from a saved page or video | No tools for the reading model; output schema; mark retrieved text as untrusted data; agent writes go to Inbox |
| SSRF through a shared URL | Block private addresses, check redirects, size and time limits |
| Secrets pasted into notes or sessions | Secret scanning and redaction before saving or committing |
| Malicious file upload | Type and size checks, never execute, delete after processing |
| Vault made public | Detect by webhook, pause, warn the user |
| Account takeover | Rely on GitHub two-factor; alert on new agent tokens |

**India's Digital Personal Data Protection (DPDP) Rules** were notified in November 2025, and the main duties (notice, consent, security safeguards, breach reporting, user rights) apply from **13 May 2027**. **[Doc]** Build them in now: a plain consent notice, export, correction, deletion, a named grievance contact, a list of subprocessors and a breach runbook. If you serve users in Europe or California, their laws apply as well. Have a lawyer review the policies before you charge.

# 13. Making it more advanced

## 13.1 Real challenges and how to handle them

| Challenge | Why it is hard | Response |
|---|---|---|
| People save and never return | Saving feels like progress | Retrieval through agents, weekly digest, "you saved this about your current project" |
| Crowded market | Hosted memory products and open-source layers already exist | Win on phone capture, source-linked media summaries and a repo the user owns |
| Social platforms restrict access | Outside your control | File and screenshot paths; no dependency on scraping |
| Wrong or invented summaries | Models guess | Summarise only content actually read; confidence; show source |
| Stale decisions | Old advice looks current | Supersedes links, review dates |
| Too much context to agents | Wastes tokens, confuses | Token budget, ranking, short packs |
| GitHub-only limits the audience | Non-developers | Hosted vault option later, same file format |
| Trust | You ask for repository access | One repository only, two permissions, visible commits |
| Free-tier abuse | Bots burn AI budget | Caps, GitHub account age check, spend switch |
| Hindi and mixed-language audio | Harder to transcribe and search | Multilingual models; include such samples in the test set |

## 13.2 Competitors to study

Supermemory (hosted MCP memory, paid plans from $19 a month), Mem0, Zep, Letta, Cognee, Basic Memory (Markdown files) and built-in agent memory files such as `CLAUDE.md`. Memory storage alone is becoming a commodity. Your edge is **capture from anywhere, ownership, and provenance**. **[Doc]** for Supermemory pricing; the rest is a landscape list, not a feature audit.

## 13.3 Agent session capture (v1.x)

The open-source Entire CLI (MIT licence) records agent sessions through hooks for tools such as Claude Code, Codex, Gemini CLI and Cursor, and keeps the metadata on a separate Git branch, with an option to push to another repository. **[Doc]** Reuse it or learn from its hook design. Capture must be **opt-in per project**, send a redacted summary (not the raw log) to Inbox, and keep the licence notice.

# 14. Plan review

## 14.1 Product lens (CEO review)

**Premises challenged**

| Premise | Judgement |
|---|---|
| The problem is real | Likely for multi-agent developers. Prove it with 10 interviews and alpha retention. |
| "One brain" for everyone at once | Too broad. Start with one persona. |
| Storage in GitHub is the value | The value is ownership and portability. |
| Social video is the key feature | It is the best demo and the riskiest dependency. Lead with YouTube and uploads. |
| Doing nothing is costly for users | Partly: `CLAUDE.md` files solve a slice for free. You must beat that across projects. |

**Three architectures compared**

| | A: GitHub only | B: GitHub truth plus Postgres index | C: Postgres only |
|---|---|---|---|
| Search quality | Weak | Strong | Strong |
| User ownership | Full | Full | Export only |
| Cost | Lowest | Low | Low |
| Complexity | Low at first, painful later | Medium (sync) | Lowest |
| Verdict | Rejected | **Chosen** | Fallback for non-GitHub users |

**Where this should be in 12 months:** today, knowledge is scattered; after v1, one vault serves your agents; in a year, agents consult it before they act, teams share vaults, and capture is one tap on any device.

**Scope decisions:** kept in v1 the capture, search, MCP and vault; added Telegram capture and iOS Shortcut to v1.x; deferred native apps, desktop, teams and chat.

**Stop or pivot if**, after eight weeks of alpha, fewer than 3 in 10 active testers retrieve something in week 4, or nobody is willing to pay.

## 14.2 Engineering lens

**Error and rescue map**

| What fails | Signal | Automatic action | User sees |
|---|---|---|---|
| AI provider rate limit | HTTP 429 | Back off, then second provider | "Still processing" |
| AI returns invalid JSON | Schema error | One retry, then Needs review | Item flagged |
| Video private or removed | Provider error | No retry | Upload or note options |
| Upload too large | Size check | Reject before upload | Limit and how to reduce |
| GitHub 403 or 429 | Rate headers | Wait and retry from outbox | "Sync pending" |
| Commit conflict | 422 on ref update | Re-read and retry | Nothing |
| App uninstalled | Webhook or 404 | Pause vault, stop writes | Reconnect button |
| Repository deleted | Webhook | Keep index 7 days, warn | Restore or erase |
| Database full | Insert error, size alert | Stop new ingestions | Service notice |
| Payment webhook lost | Daily reconciliation | Fix entitlement | Nothing |
| Queue job dies | Dead-letter queue, age alert | Retry or refund quota | Retry button |

**Shadow paths for every data flow:** missing input (reject with a fix), empty input (silent video: save link, say no speech found), upstream error (retry, then fail visibly), and success. Also handle double share (deduplicate), closing the app mid-upload (resume or expire) and an expired session (keep the draft).

**Test plan**

```mermaid
flowchart TD
  U["Unit: URL resolver, vault format, ranking, quota maths"] --> I["Integration: Postgres with RLS, webhooks, outbox"]
  I --> C["Contract: recorded GitHub and AI responses"]
  C --> E["End to end: sign up, save, sync, search via MCP"]
  E --> Q["Quality: 50-question retrieval set, summary spot checks"]
  I --> S["Security: tenant isolation, SSRF, forged webhook, injection samples"]
```

The tests that must never fail: isolation between users, no write to a public repository, no duplicate charge, and vault rebuild reproducing the index.

**Observability:** structured logs with a request id (no content or tokens); metrics for job success rate, time to ready, outbox age, sync errors, AI cost per day and search latency. Alerts: success below 95%, outbox older than 10 minutes, spend above budget, database above 70%.

**Performance targets:** share accepted under 1 s; search under 800 ms at the 95th percentile; a 3-minute video ready in under 90 s. **[Test]**

**Recovery:** content rebuilds from vaults. Accounts, billing and tokens exist only in Postgres, so back those up and practise a restore.

## 14.3 Developer experience lens

**Target developer:** uses two or more AI coding tools, will give you about five minutes, expects copy-paste setup.

**Magical moment:** ask a second agent about a decision saved from the first, and it answers with the source.

**Time to first retrieval target: under 5 minutes.**

| Step | Friction | Fix |
|---|---|---|
| Sign in | "Why repository access?" | Show the exact permissions first |
| Vault | Two visits to GitHub | Prefilled links; auto-detect completion; one-click later |
| First save | Nothing to save yet | Sample link button; import `CLAUDE.md` or `AGENTS.md` |
| Connect agent | Config syntax differs | `npx onebrain connect` detects tools and writes config after asking |
| Debug | "Is it connected?" | `onebrain doctor` and a live check on the Connect page |
| Upgrade | Fear of breaking | Versioned `/v1`, vault schema version, changelog |

**Scorecard (my judgement, out of 10)**

| Dimension | Original document | This blueprint if built | What makes it a 10 |
|---|---|---|---|
| Getting started | 2 | 7 | One-click vault, under 2 minutes |
| API and MCP design | 6 | 8 | Published schemas and examples per client |
| Error messages | 1 | 8 | Every code documented |
| Documentation | 2 | 7 | Guides tested on each release |
| Upgrade safety | 2 | 7 | Automatic vault migrations |
| Trust and control | 7 | 9 | Independent security review |

# 15. Roadmap

Week numbers are estimates for one full-time developer using AI coding tools. Move on when the exit test passes, not when the date arrives.

```mermaid
flowchart TD
  P0["Phase 0: Prove risks (wk 1-2)"] --> P1["Phase 1: Account and vault (wk 3-5)"]
  P1 --> P2["Phase 2: Capture (wk 6-8)"]
  P2 --> P3["Phase 3: Search and MCP (wk 9-11)"]
  P3 --> P4["Phase 4: Alpha (wk 12-13)"]
  P4 --> P5["Phase 5: Billing and launch (wk 14-16)"]
  P5 --> P6["Phase 6: Mobile, teams, sessions (month 5+)"]
```

| Phase | Build | Exit test |
|---|---|---|
| **0** | Spikes below; 10 user interviews; 50-question test set | Every risk has a pass or a chosen fallback |
| **1** | GitHub App, sign-in, onboarding, vault format, sync both ways, re-index | 20 sign-up runs without a manual fix; rebuild matches |
| **2** | Ingestion workflow for YouTube, article, upload, image; Inbox; quotas | 95% of supported test sources reach Ready |
| **3** | Hybrid search, context packs, MCP server, tokens, `connect` command | Top-5 hit rate meets the bar; two agents connected |
| **4** | PWA share target, error states, admin page, monitoring; 20 to 30 testers | Week-4 retrieval by at least 3 in 10 |
| **5** | Payments, plans, legal pages, backups, restore drill, security pass | Live payment, refund and deletion all verified |
| **6** | iOS Shortcut, Telegram, extension, then native apps and teams | Driven by usage data |

## 15.1 Phase 0 spikes (do these first)

| # | Question | Pass when | If it fails |
|---|---|---|---|
| 1 | Can the app create a repo on a personal account and use it with "selected repositories"? | Created and written in one flow | Keep the two-step path |
| 2 | Does Supabase GitHub sign-in work with GitHub App credentials and return email? | New and returning users work | Own OAuth flow |
| 3 | Do Claude Code, Cursor and Codex connect to your MCP server? | All three list and call tools | Token auth; other OAuth provider |
| 4 | Gemini on 20 YouTube videos, including Hindi and long ones | Useful summaries, known cost | Ask for notes or upload |
| 5 | Groq on real reels and voice notes | Readable text, size limits fine | Another transcription provider |
| 6 | Android share of a link and a video file into the PWA | Works on 3 phones | Telegram first |
| 7 | iOS Shortcut posts a shared link and file | Set-up under 2 minutes | Telegram first |
| 8 | Workers CPU limit with JWT signing, parsing and webhooks | No CPU errors | $5 paid plan |
| 9 | Batch commit of 50 files under limits | One commit, no throttling | Smaller batches |
| 10 | Which embedding model wins on the 50 questions? | Clear winner | Keep the cheaper one |

## 15.2 First ten working days

1. Choose the name, buy a domain, check trademarks.
2. Create the GitHub organisation, code repository and staging GitHub App.
3. Set up Cloudflare and Supabase projects; put secrets in their secret stores.
4. Spikes 1 and 2.
5. Vault format with 10 hand-written example files.
6. Spikes 4 and 5 with real content.
7. Spike 3 with a two-tool MCP server.
8. Spikes 6 to 10.
9. Interview users; revise plan limits.
10. Write down decisions and start Phase 1.

## 15.3 Launch checklist

- [ ] Tenant isolation and public-repository tests pass
- [ ] Privacy, terms, refund and security pages live
- [ ] Account deletion and export work end to end
- [ ] Supabase Pro, backups and one successful restore
- [ ] AI spend caps and pause switch tested
- [ ] Payment webhooks replayed without double effects
- [ ] Status page, alerts and support email
- [ ] Docs quickstart timed with a new user

# 16. Decisions for you

| # | Decision | My recommendation |
|---|---|---|
| 1 | Launch audience | Developers with several AI tools |
| 2 | GitHub only, or other sign-in too | GitHub only for v1 |
| 3 | Vault creation | Two-step now, one-click after spike 1 |
| 4 | Main market | Global developers, so a Merchant of Record |
| 5 | Prices | $4 and $9, tested in alpha |
| 6 | iPhone at launch | Shortcut, with Telegram as backup |
| 7 | Keep transcripts | No by default; opt-in later |
| 8 | Name | Keep "One Brain" until a trademark check |
| 9 | Product licence | Closed server, open vault format and CLI |

# 17. References

All accessed 27 or 28 December 2026.

**GitHub**

- [App permissions changelog, 13 October 2026](https://blog.github.com/changelog/2026-10-13-github-app-improvements-for-least-privilege-and-management/)
- [REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
- [Repository limits](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits)
- [Removing sensitive data from a repository](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository)

**AI providers**

- [Gemini video understanding](https://aistudio.google.com/docs/video-understanding)
- [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing) and [terms](https://ai.google.dev/gemini-api/terms)
- [Groq speech to text](https://console.groq.com/docs/speech-to-text) and [rate limits](https://console.groq.com/docs/rate-limits)

**Hosting and auth**

- [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [limits](https://developers.cloudflare.com/workers/platform/limits)
- [Supabase pricing](https://supabase.com/pricing)
- [Supabase client ID metadata issue](https://github.com/supabase/auth/issues/2850)
- [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)

**Stores, payments, law and tools**

- [Apple App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/)
- [Google Play testing requirement](https://support.google.com/googleplay/android-developer/answer/14151465)
- [Meta terms on automated data collection](https://developers.facebook.com/docs/development/terms-and-policies/automated-data-collection/)
- [Stripe in India](https://support.stripe.com/questions/stripe-accounts-are-invite-only-in-india)
- [Dodo Payments pricing](https://dodopayments.com/pricing) and [MoR fee comparison (third party)](https://dodopayments.com/blogs/paddle-alternatives)
- [DPDP Rules 2025, government release](https://pib.gov.in/PressReleasePage.aspx?PRID=2190655)
- [Entire CLI](https://github.com/entireio/cli)

> **Status note (added at build time):** the handoff below was written at planning stage ("no product code written", proposal awaiting approval). Phase 0+1 has since been built locally per the parent task direction (Entire unchanged + thin layer). Sections describing stage/approval are historical; see README/ROADMAP for current state.

# One Brain: Agent Handoff

Prepared 28 December 2026 (Asia/Kolkata).

## 0. Read this first

- **Product:** One Brain, a website/platform giving one memory across all of a user's projects, laptops, IDEs, agents and AI models.
- **Latest direction from the user:** do not build capture from scratch. Adapt **Entire** (open source, https://github.com/entireio).
- **Stage:** planning only. No product code written. Entire has not been installed or tested.
- **Latest proposal:** Entire unchanged plus a thin One Brain layer (section 5). **The user has not yet approved it.**
- **The blueprint documents are partly out of date.** They predate the Entire-first direction (section 7). Where they conflict, follow the user's latest intent.

## 1. User intent, in priority order

This is a restatement. The user's own words are in section 3.

**Problem.** A person works on 5 projects. When they change laptop, AI agent, AI model or IDE (for example Antigravity to Cursor), the memory built up in the old place is not available in the new one.

**Primary goal.** One brain for all projects that:

1. Records context, prompts and every essential piece of information.
2. Does what Entire does locally, but across devices and tools.
3. Connects to any agent, IDE or model (Claude, Gemini, Grok, any coding model) through a connector or link.
4. Writes memory well enough that it can be retrieved reliably.

**Secondary goals (must still be implemented).**

- Share reels or links, extract the audio transcript, save the valuable information in an organised way.
- Take notes and use what was recorded in them.

**Qualities required.** Flexible to move between tools, secure for users, cost effective, simple to use.

**Constraints.**

- Reuse Entire as it is already built. It may be modified, but do not start from scratch.
- Deliver as a platform or website.
- Users sign up with GitHub, a new repository is created for them and their data is saved there, to keep the price low (original request).

**How the user likes answers.** Very simple explanations, often a diagram or a few sentences, with the 5-project scenario. They often invoke `/cavemen` (terse) and `/plan-ceo-review`.

## 2. Files to give the next agent

| File | What it is | Status |
|---|---|---|
| `One_Brain_Product_Vision_and_Technical_Blueprint.docx` | User's original vision document | Unchanged |
| `One Brain Product and Technical Blueprint.docx` | Delivered blueprint (31 pages) | Partly superseded |
| `One Brain Product and Technical Blueprint.md` | Same blueprint in Markdown | Partly superseded |
| `One Brain Agent Handoff.md` | This file | Current |

## 3. The user's prompts

### Prompt 1: original request (reconstructed summary, not verbatim)

The exact text is no longer available to the author of this file. The user attached the original vision document and asked to:

- Deeply analyse and understand it, validate it, and give a complete verified blueprint to build the platform as SaaS.
- Describe each feature and how to build it.
- Let users sign up with GitHub, create a new repository and save all data there, at a low price.
- Turn a public social link into an audio transcript and then into simplified memory through a backend agent.
- Cover billing, user management and free-tier hosting (Supabase, Firebase and similar).
- Decide desktop and mobile strategy, whether native apps are needed, and which pages and content exist.
- Provide a roadmap.
- Apply `/cavemen`, `/plan-ceo-review`, `/plan-devex-review` and `/plan-eng-review`.
- Deliver a professional `.md` or `.docx` with diagrams.

The prompt also included pasted AI-generated text claiming transcripts can be obtained from public Instagram, Facebook and YouTube links.

### Prompts 2 to 9: as written

**Prompt 2**
> Continue

**Prompt 3** (`/cavemen`)
> In just 2 sentences or 3 sentences, explain how it works.

**Prompt 4** (`/cavemen`)
> https://github.com/entireio , Please just clarify how exactly we are using this entire

**Prompt 5** (`/cavemen`)
> Actually, the main intent is to use entire only, as it is matching with the intent, but it specifically saves the context memory for a specific project, and for all multiple projects it will save separate memories. My intent is to save one memory, one context for all multiple projects.

**Prompt 6**
> Just explain me in a simplified diagram or a simplified way in just three sentences explain how exactly this works. To get very clear understanding, and scenario should be user dealing with, or user is working on 5 projects

**Prompt 7** (`/cavemen`)
> I think it exactly working same what I had described previously to build an application or whatever things I described. So it's already available and it's completely working in the same way, as my intent also is same. When the user is dealing with 5 different projects and the context should be saved into one brain, so this one brain can be used with different multiple orders to retrieve the context

**Prompt 8** (`/cavemen`, `/plan-ceo-review`). This is the clearest statement of intent.
> In my project, we cannot build anything from exactly scratch. Could you please let me know how exactly and how creatively, how perfectly we can use this entire, as it is open source, and we can also modify it, but I want to use it as it has been perfectly built. Please just clarify in a very simple way how exactly we can use it., I want it as a platform or as a website, like a person dealing with 5 different projects. But when they shift to different laptop, or when they shift to different AI agent or AI model, the memory they were handling on 5 projects on the anti-gravity or any of the IDE may not be available on the different laptop on a different tool such as the cursor. To solve this problem only, I want it a brain that records the context, the prompts, and every essential information, and users just have to connect the brain with any of the model when they switch the laptop, when they switch the model, when they switch the IDE. I hope you are understanding the context very clearly and sharing reels, extracting the audio transcript, and saving the exact valuable information in an organized way is the second thing. And notes taking and using the information which has been recorded in the notes is also a second thing. They should also be implemented, but most important is to adapt this as entire does, but it does locally. I want to make it perfectly flexibly shiftable, and it should also be secure for the users, and it also be cost effective. So how we can adapt it? It should be able to connect it with the agent, connected with the IDE, connected with the any of the AI models such as Cloud AI, Gemini AI, Grok AI, or any of the coding model with a connector or with a link or whatever it may be, and all the context and memory should be written perfectly so it can be retrieved

**Prompt 9** (`/cavemen`)
> Create a complete conversation, handoff, or context, or a complete entire file of the context or the conversation, MD file. Specifically, after you provided the documents, you had provided me 2 documents, product ready and technical document. After that we had a conversation where I discussed and shared things related to it, and based on that create a complete MD file of conversation so it can be hand off to the agent. Make sure my intent and my prompts, my context should be very clearly mentioned.

## 4. How the conversation moved

This section summarises the replies; it is not a transcript.

1. **Blueprint delivered** (`.docx` and `.md`).
2. **Entire's role.** The blueprint had placed Entire only as optional session capture after v1 (section 13.3).
3. **One memory for all projects.** The user pointed out that Entire keeps memory per project. The blueprint had also missed `entire-brain`, Entire's memory layer; this was disclosed.
4. **"Does Entire already do this?"** Partly. It has machine-wide facts and local multi-repo workspaces, so Entire alone may be enough for coding on one computer. Gaps found: global facts are not synced between machines, workspaces are local, there is no phone, link or video capture, and `entire-brain` is reached through a command line, not by chat apps.
5. **Entire-first plan** proposed in reply to prompt 8 (section 5).

A suggested user test is still not reported as done: set up 2 projects, run `entire brain remember "..." --global`, ask for it from the second project, and try `entire brain workspace`.

## 5. Latest proposal (awaiting approval)

**Rule:** Entire records. One Brain collects and carries.

```
 LAPTOP (any)
 5 projects -> Antigravity / Cursor / Claude Code / Codex
                  | Entire records automatically       (reuse)
                  v
        project's Git repo (session history)           (reuse)
                  | One Brain collector: short notes   (build)
                  v
        ONE private GitHub repo = the brain            (build)
          projects/p1..p5 . me/ . notes/ . links/
                  | brain link: remote MCP server      (build)
                  v
    Cursor . Antigravity . Claude . Grok . any MCP tool
```

**First laptop:** sign up with GitHub on the website (private brain repo is created), run `onebrain connect` (proposed command: installs Entire and enables it for the projects), work, commit, push.

**New laptop:** install, log in, run `onebrain connect`, clone the project. **Unpushed work does not reach the new laptop.**

**New tool or model:** add the brain link to its MCP or connector settings.

**Memory note format:**

```
project: shop-app        date: 2026-12-28    tool: antigravity
decided: use Supabase auth
why:     free tier, less code
failed:  custom JWT, refresh broke
next:    add password reset
source:  checkpoint <id>
```

**Options compared**

| Option | What | Verdict |
|---|---|---|
| A. Entire only | No building | Fine for one person coding; no single cross-app brain |
| B. Entire plus thin layer | Collector, brain link, website | Recommended |
| C. Fork and modify Entire | Own copy | Avoid: every upstream change must be merged |

**Build order**

1. Two-day test: 2 projects, 2 laptops, Antigravity to Cursor. Check that history arrives and that a third-party collector can read it cleanly.
2. Collector and brain repo.
3. Brain link.
4. Website: sign-up, projects, search, devices, billing.
5. Notes, then reels and links, saved into the same brain.

**Fallback** if Entire data cannot be read cleanly: the coding agent writes the note itself at session end through a save tool.

## 6. Verified facts and limits

Checked by web research on 27 and 28 December 2026, from documentation and articles, **not by running the software**.

**Entire**

| Fact | Source |
|---|---|
| CLI (Go, MIT) captures agent sessions, prompts, transcripts, file changes and token use, linked to commits | https://github.com/entireio |
| Built-in agents include Claude Code, Gemini CLI, OpenCode, Cursor, Factory Droid, Copilot CLI, Codex, Pi and Antigravity | https://docs.entire.com/agents/overview |
| Antigravity: `entire enable --agent antigravity` or `entire agent add antigravity` | https://entire.com/blog/entire-dispatch-0x001e |
| Grok Build works through an external agent plugin | https://entire.com/feed.xml , https://github.com/entireio/external-agents |
| Checkpoints are stored under `refs/entire/checkpoints/` in the user's repository; if the repository is public, they are public; redaction runs before writing | https://stackness.dev/blog/entire-git-forge-trail-vs-pull-request-what-changes-and-what-stays (third party) |
| Checkpoints can be pushed to a separate repository (`--checkpoint-remote`) | https://docs.entire.com/guides/checkpoints/store-checkpoints-in-another-repo |
| `entire-brain` is a per-repository memory layer; agents can share it; hosted sync is opt-in | https://github.com/entireio/entire-brain , https://docs.entire.com/guides/brain/overview |
| Hosted platform appears to be free except agent runs | https://www.aiagentslist.io/agents/entire (third party; official pricing not confirmed) |

**Connecting tools**

| Fact | Source |
|---|---|
| Cursor uses `url` in `~/.cursor/mcp.json` | https://labs.iximiuz.com/docs/labs-mcp/connecting-your-ai-tool |
| Antigravity uses `serverUrl` in `mcp_config.json`; Grok adds custom servers at grok.com/connectors | https://mcpservers.org/servers/heymetra-com-mcp (third party) |
| Consumer chat apps often require paid plans for custom connectors | https://chatmaxima.com/blog/how-to-connect-mcp-server/ (third party) |
| Claude web, mobile and the desktop connector dialog need OAuth; coding tools can use tokens | https://docs.xano.com/ai-tools/mcp-builder/connecting-clients.md (third party) |

**Limits the next agent must keep honest**

- "Record every prompt" is achievable only for coding agents that Entire hooks into. Chats in Claude or Grok apps are saved only if the model calls a save tool.
- Remote MCP support in the Gemini web app was not confirmed.
- Reading Entire's data from another tool is untested. This is the largest risk.
- Cross-laptop transfer of checkpoints is untested; missing refs may need to be fetched.
- Instagram and Facebook: do not scrape. Use text the user shares or files the user uploads.

**Security requirements for the design**

- Private project repositories and a private brain repository.
- Do not rely on redaction alone; keep raw session logs out of the brain repository.
- Per-device access to the brain link that can be revoked.

## 7. What still stands from the blueprint, and what changes

**Still the working proposal**

- GitHub App; user-owned Markdown vault as source of truth; Supabase Postgres with pgvector as a rebuildable search index.
- TypeScript on Cloudflare Workers, Queues, Workflows and R2.
- Remote MCP server, personal access tokens, REST API.
- Gemini paid tier for YouTube links and summaries; Groq Whisper for uploaded audio.
- Android installable web app first; iOS Shortcut or Telegram bot later; no native apps at launch.
- Plans $0 / $4 / $9, Merchant of Record for payments, India DPDP compliance by 13 May 2027.

**Needs rewriting for the Entire-first direction**

| Blueprint says | Now |
|---|---|
| Session capture is v1.x (13.3) | Capture through Entire is the core of v1 |
| Link and file capture lead v1 | Cross-project, cross-device memory leads; links and notes are second |
| 16-week roadmap starting with vault and capture | Reorder around section 5; re-estimate after the two-day test |
| Phase 0 spikes | Add the Entire read and two-laptop test as the first spike |
| Cost model based on media processing | Recheck for session-note processing |

## 8. Decisions still open

1. Approve option B (Entire plus thin layer)?
2. Should the brain hold only short notes (current proposal), or also searchable full prompts? The user asked for prompts and every essential detail to be recorded. Today's proposal keeps full history in each project repository and only notes in the brain.
3. Rewrite the blueprint with the Entire-first plan as v1? Offered; no answer yet.
4. Other choices (audience, prices, name, licence) are in blueprint section 16.

## 9. Suggested next steps

1. Confirm decisions 1 and 2 with the user, in simple words.
2. Run the two-day test and record what actually works.
3. Update the blueprint from the test results.
4. Only then start the collector, brain repository and MCP server.

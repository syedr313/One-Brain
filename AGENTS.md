# one-brain
One memory across projects, laptops, IDEs and AI agents: Entire unchanged + a thin One Brain layer (collector, private Markdown vault, MCP brain link, API, PWA, CLI).

## Product
For developers using several AI agents across several projects. Must retrieve the right decision with its source, exclude superseded decisions, and keep the vault private and user-owned. Won't scrape Instagram/Facebook, store raw session transcripts or secrets in the vault, or claim Phase 2 features (GitHub sync, Supabase, remote MCP, AI extraction) are live before they are verified.

## Design
Polished dark PWA, plain language, honest limits on screen (link cards for unsupported social, labelled demo seed offline, labelled hash-embedding fallback). Short, clear reporting; .md docs.

## Security
Protect: vault contents (private, user-owned), secrets (redacted before every write), tenant isolation (vault-scoped RLS + vault_id filtering), SSRF (validate, never fetch user URLs in Phase 0+1). See docs/SECURITY.md.

## Commands
- `npm test`: runs the tests

## Check your work
`npm test` runs the tests. After every change, also start the real program, use what you changed, and see it work.
`npm test` (regression-inclusive tests: core, Entire collector fixtures, API, MCP stdio, CLI) plus a live smoke: start `ONE_BRAIN_VAULT=/tmp/ob-smoke npm start`, check /health, save/search a note, fetch /. Rules held: superseded excluded, secrets never persisted, Instagram link-card only, SSRF refused, MCP tools persist to vault.

## How we work
- **One agent leads:** the one the person talks to. It cuts the work into tasks, hands them on where that helps, follows each to the end and
  answers for the result.
- **The roles are kept apart.** No agent holds two of them for the same change.
- **One task, one fresh session,** on its own branch in its own worktree. The parts of one feature join its branch at once. The review and
  the full check run once, before that branch goes to main.
- **Fix the cause.** A bug fix comes with a test that failed before it. When the same kind of problem shows up twice, change the design
  instead of patching it again. Never skip, delete or loosen a test to make it pass.
- **A second agent, in a fresh session that didn't write the change, reviews it before it merges,** a small fix included. It looks for what
  breaks, not for style. A change to what "Security" protects gets two reviewers.
- **After you open a pull request,** read failed checks and comments, fix the cause, and go on until it is through.
- **The agent merges by itself** once the check is green and the review has nothing open. A person decides the merge when the change touches
  something under "Ask first", and as long as no check uses the real program.
- **What the person agreed stays agreed.** Don't ask twice, and don't narrow or delay it without saying so.
- The last message about every change ends with one of these lines: `Reviewed by: <which agent, and what it found>` or `Not reviewed`.
- When a person corrects you, a review finds a real problem, or a check fails for a reason you should have known, add the missing fact to
  the file it belongs in, in the same pull request.

## The factory
`factory/` says how this team is set up. Read your role's page, and follow the page of the work that fits. Give what you hand on the result
wanted, what is left out and how to check it.
- `factory/roles/`: one page for each role, with what it does and never does
- `factory/workflows/`: one page for each kind of work, with its steps, who does each, and where a person comes in

It can be changed: another role, another order, another place where a person decides. To do that:
1. Read `npx --yes github:AgentlyLabs/openfactory#v1.22.0 guide factory`: it says what a page can hold.
2. Change the page, or add one.
3. Run `npx --yes github:AgentlyLabs/openfactory#v1.22.0 setup`, which adds the agent files a new role needs.
4. Run `npx --yes github:AgentlyLabs/openfactory#v1.22.0` and repair what it finds about `factory/`. Only when that is nothing is the change done.

## Ask first
Reading, tests, builds, edits in this project, branches and the merges above go without asking. Ask before you delete data, send a message,
spend money, change who has access, or do something in production that can't be undone.

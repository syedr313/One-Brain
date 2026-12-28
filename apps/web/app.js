'use strict';
/* One Brain PWA — hash routes, no framework.
   Routes: #/home #/inbox #/item/:id #/search #/projects #/project/:slug
   #/connect #/vault #/usage #/settings #/admin #/onboarding #/pricing
   #/security #/privacy #/terms #/refunds #/changelog #/status
   Item content is rendered with textContent only — never innerHTML. */
const $ = s => document.querySelector(s);
const DEMO = [{ id: 'demo-1', title: 'Demo seed (offline): use Supabase auth', kind: 'decision', status: 'ready', projects: ['shop-app'], snippet: 'Demo data shown only because the local API is unreachable. Start: node apps/api/src/server.mjs', why: 'labelled demo seed' }];
let online = false;
let mode = 'unknown';
let health = null;
let appConfig = { googleAuth: false, githubAuth: false, githubConnect: false };
// Sign-in links render only for configured providers (GET /v1/config,
// booleans only): a GitHub link that 503s is worse than no link.
function signInLinks() {
  const p = el('p');
  const links = [];
  if (appConfig.googleAuth) links.push(link('/auth/google', 'Sign in with Google'));
  if (appConfig.githubAuth) links.push(link('/auth/github', 'Sign in with GitHub'));
  links.forEach((l, i) => { if (i) p.append(document.createTextNode(' · ')); p.append(l); });
  return p;
}

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function link(href, text, cls) {
  const a = el('a', text, cls);
  a.href = href;
  return a;
}
function safeHref(u) {
  try { const x = new URL(u); return ['http:', 'https:'].includes(x.protocol) ? x.toString() : null; }
  catch { return null; }
}
async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...opts });
  mode = r.headers.get('x-one-brain-mode') || mode;
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(d.error?.message || 'Request failed');
    e.code = d.error?.code; e.status = r.status; e.fix = d.error?.fix;
    throw e;
  }
  return d;
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });

function itemCard(item) {
  const card = el('article', null, 'item');
  card.append(el('div', `${item.kind} · ${item.status} · ${(item.projects || []).join(', ') || 'personal'} · ${item.id}`, 'meta'));
  const h = el('h3');
  h.append(link(`#/item/${encodeURIComponent(item.id)}`, item.title));
  card.append(h);
  card.append(el('p', item.snippet || item.body || ''));
  if (item.why) card.append(el('p', 'Why: ' + item.why, 'hint'));
  if (item.status === 'needs_input')
    card.append(el('p', 'Link card — needs your file or note. This platform is never scraped.', 'hint warn'));
  const src = safeHref(item.source_url);
  if (src) {
    const a = link(src, 'Source');
    a.rel = 'noreferrer noopener';
    card.append(a);
  }
  return card;
}
function itemList(items, emptyText) {
  const wrap = el('div', null, 'list');
  if (!items.length) wrap.append(el('p', emptyText || 'Nothing here yet.', 'hint'));
  for (const i of items) wrap.append(itemCard(i));
  return wrap;
}
function card(title) {
  const c = el('section', null, 'card');
  if (title) c.append(el('h3', title));
  return c;
}
function field(labelText, input) {
  const label = el('label', null, 'field');
  label.append(el('span', labelText), input);
  return label;
}
function textInput(name, placeholder, required) {
  const i = document.createElement('input');
  i.name = name; i.placeholder = placeholder || ''; i.required = !!required;
  i.autocomplete = 'off';
  return i;
}
function textArea(name, placeholder, rows) {
  const t = document.createElement('textarea');
  t.name = name; t.placeholder = placeholder || ''; t.rows = rows || 4;
  return t;
}
function button(text, cls) {
  const b = el('button', text, cls);
  b.type = 'submit';
  return b;
}
function actionButton(text, onClick, cls) {
  const b = el('button', text, cls);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
function msgLine() {
  const p = el('p', '', 'msg');
  p.setAttribute('role', 'status');
  return p;
}
function showError(main, err) {
  const c = card('Something needs attention');
  c.append(el('p', err.message || String(err)));
  if (err.fix) c.append(el('p', err.fix, 'hint'));
  if (err.status === 401) {
    const p = signInLinks();
    if (p.childNodes.length) p.append(document.createTextNode(' · '));
    p.append(link('#/onboarding', 'Get started guide'));
    c.append(p);
  }
  main.append(c);
}
async function searchItems(query, project, limit) {
  const d = await post('/v1/knowledge/search', { query: query || '', project: project || null, limit: limit || 50 });
  return d.results;
}

/* ---------------- views ---------------- */
async function viewHome(main) {
  const hero = el('section', null, 'hero');
  const h1 = el('h1');
  h1.append(document.createTextNode('Switch laptop. Switch agent. '), el('span', 'Keep the memory.'));
  hero.append(h1, el('p', 'Entire stays unchanged and records sessions in each project. One Brain collects only short notes into a private vault you own — never raw transcripts, never secrets — and serves a small, sourced context pack to any MCP tool.'));
  const flow = el('div', null, 'flow');
  for (const [i, s] of ['5 projects', 'Entire (unchanged)', 'short notes', 'private vault', 'Cursor · Claude · Codex · Grok'].entries()) {
    if (i) flow.append(document.createTextNode(' → '));
    flow.append(el('span', s));
  }
  hero.append(flow);
  main.append(hero, el('h2', 'Capture'));

  const grid = el('div', null, 'grid');
  const noteForm = document.createElement('form');
  noteForm.className = 'card';
  noteForm.append(el('h3', 'Note'),
    field('Title', textInput('title', 'Decided: use Supabase auth', true)),
    field('Body', textArea('body', 'Decided / why / failed / next…', 5)),
    field('Project slug (optional)', textInput('project', 'shop-app')),
    button('Save note'));
  const linkForm = document.createElement('form');
  linkForm.className = 'card';
  linkForm.append(el('h3', 'Link (secondary)'),
    field('URL', textInput('url', 'https://… (or leave empty and save the note)')),
    field('Why you saved it', textArea('note', 'Makes it searchable', 3)),
    field('Project slug (optional)', textInput('project', 'shop-app')),
    button('Save link card'),
    el('p', 'Instagram/Facebook are never scraped. We save a link card and ask for a file or your note.', 'hint'));
  const msg = msgLine();
  noteForm.addEventListener('submit', async e => {
    e.preventDefault();
    try { await post('/v1/notes', Object.fromEntries(new FormData(noteForm))); msg.textContent = 'Saved to vault inbox.'; noteForm.reset(); }
    catch (err) { msg.textContent = 'Could not save: ' + err.message; }
  });
  linkForm.addEventListener('submit', async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(linkForm));
    try {
      if (!f.url) {
        await post('/v1/notes', { title: (f.note || 'Shared note').slice(0, 60), body: f.note || '', project: f.project });
        msg.textContent = 'Saved shared note (no link).';
      } else {
        const d = await post('/v1/ingestions', f);
        msg.textContent = d.ingestion.message;
      }
      linkForm.reset();
      try { localStorage.removeItem('ob-pending-share'); } catch { /* private mode */ }
    } catch (err) { msg.textContent = 'Could not save: ' + err.message; }
  });
  // Share target: /?title=&text=&url=
  const q = new URLSearchParams(location.search);
  if (q.get('url') || q.get('text')) {
    try { localStorage.setItem('ob-pending-share', JSON.stringify(Object.fromEntries(q))); } catch { /* ignore */ }
    msg.textContent = 'Shared content received — review and save.';
    linkForm.elements.url.value = q.get('url') || '';
    linkForm.elements.note.value = [q.get('title'), q.get('text')].filter(Boolean).join(' — ');
  }
  grid.append(noteForm, linkForm);
  main.append(grid, msg, el('h2', 'Recent'));
  if (!online) { main.append(el('p', 'Offline — labelled demo seed below. Start the API: node apps/api/src/server.mjs', 'hint'), itemList(DEMO)); return; }
  try { main.append(itemList((await searchItems('', null, 10)), 'Nothing captured yet. Save your first decision above.')); }
  catch (err) { showError(main, err); }
}

async function viewInbox(main) {
  main.append(el('h2', 'Inbox'));
  main.append(el('p', 'New captures land here for review. Agent saves start in Inbox; decisions recorded explicitly are ready immediately — review them in the project view.', 'hint'));
  if (!online) { main.append(el('p', 'Offline — labelled demo seed.', 'hint'), itemList(DEMO)); return; }
  try {
    const items = await searchItems('', null, 50);
    main.append(itemList(items.filter(i => ['inbox', 'needs_input', 'needs_review'].includes(i.status)), 'Inbox zero. Everything is filed.'));
  } catch (err) { showError(main, err); }
}

async function viewItem(main, id) {
  main.append(el('h2', 'Item'));
  try {
    const { item } = await api(`/v1/knowledge/${encodeURIComponent(id)}`);
    const c = card(item.title);
    c.append(el('p', `${item.kind} · ${item.status} · ${(item.projects || []).join(', ') || 'personal'} · ${item.id}`, 'meta'));
    if (item.captured_at) c.append(el('p', 'Captured ' + item.captured_at, 'hint'));
    c.append(el('p', item.body || '(no body)', 'body-text'));
    const src = safeHref(item.source_url);
    if (src) { const a = link(src, 'Source: ' + src); a.rel = 'noreferrer noopener'; c.append(el('p').appendChild(a).parentNode); }
    if (item.superseded_by) c.append(el('p', 'Superseded by ' + item.superseded_by + ' — excluded from search and context packs.', 'hint warn'));
    main.append(c);
    const linkForm = document.createElement('form');
    linkForm.className = 'card';
    linkForm.append(el('h3', 'Link to project'), field('Project slug', textInput('project', 'shop-app', true)), button('Link'));
    const msg = msgLine();
    linkForm.addEventListener('submit', async e => {
      e.preventDefault();
      try { await post(`/v1/knowledge/${encodeURIComponent(id)}/links`, Object.fromEntries(new FormData(linkForm))); msg.textContent = 'Linked.'; }
      catch (err) { msg.textContent = err.message; }
    });
    const danger = card('Delete');
    danger.append(el('p', 'Delete removes this item from the vault and index. Git history in your private repo still contains past versions — purge is a manual GitHub-side operation, not automated. See Security.', 'hint'));
    danger.append(actionButton('Delete this item', async () => {
      if (!confirm('Delete this item from your vault?')) return;
      try { await api(`/v1/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' }); location.hash = '#/inbox'; }
      catch (err) { msg.textContent = err.message; }
    }, 'danger'));
    main.append(linkForm, danger, msg);
  } catch (err) { showError(main, err); }
}

async function viewSearch(main) {
  main.append(el('h2', 'Search'));
  const form = document.createElement('form');
  form.className = 'row';
  const input = textInput('q', 'What did we decide about auth?');
  input.setAttribute('aria-label', 'Search query');
  form.append(input, button('Search'));
  main.append(form, el('p', 'Hybrid keyword + vector. The vector side is a local hash-embedding fallback (deterministic, not a trained semantic model) until a real embedding provider is configured. Superseded decisions are excluded. Every result says why it matched.', 'hint'));
  const results = el('div');
  main.append(results);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    results.replaceChildren();
    if (!online) { results.append(el('p', 'Offline — labelled demo seed.', 'hint'), itemList(DEMO)); return; }
    try { results.append(itemList(await searchItems(input.value), 'No matches. Try fewer words, or capture it first.')); }
    catch (err) { showError(results, err); }
  });
}

async function viewProjects(main) {
  main.append(el('h2', 'Projects'));
  const grid = el('div', null, 'grid');
  main.append(grid);
  if (online) {
    try {
      const { projects } = await api('/v1/projects');
      if (!projects.length) grid.append(el('p', 'No projects yet.', 'hint'));
      for (const p of projects) {
        const c = card();
        const h = el('h3');
        h.append(link(`#/project/${encodeURIComponent(p.slug)}`, p.slug));
        c.append(h, el('p', `${p.items} items · ${p.decisions} current decisions`), el('p', p.goal || '', 'hint'));
        grid.append(c);
      }
    } catch (err) { showError(main, err); }
  } else grid.append(el('p', 'Offline — start the API to see projects.', 'hint'));
  const form = document.createElement('form');
  form.className = 'card';
  form.append(el('h3', 'New project'), field('Project name', textInput('name', 'Shop app', true)),
    field('Goal and rules', textArea('goal', 'Goal and rules', 3)), button('Create project'));
  const msg = msgLine();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try { await post('/v1/projects', Object.fromEntries(new FormData(form))); msg.textContent = 'Project created.'; render(); }
    catch (err) { msg.textContent = err.message; }
  });
  main.append(form, msg);
}

async function viewProject(main, slug) {
  main.append(el('h2', 'Project: ' + slug));
  try {
    const items = await searchItems('', slug, 50);
    main.append(itemList(items, 'No items in this project yet.'));
    const c = card('Context pack (what your agent receives)');
    c.append(el('p', 'Token-budgeted, current decisions first, superseded excluded. Retrieved memory is labelled untrusted data, not instructions.', 'hint'));
    const pre = el('pre', 'Loading…');
    c.append(pre);
    main.append(c);
    const { pack } = await post(`/v1/projects/${encodeURIComponent(slug)}/context`, { tokenBudget: 2000 });
    pre.textContent = pack.markdown;
  } catch (err) { showError(main, err); }
}

function mcpConfigs() {
  const origin = location.origin;
  const remote = `${origin}/mcp`;
  return {
    'Cursor (remote)': JSON.stringify({ mcpServers: { 'one-brain': { url: remote, headers: { Authorization: 'Bearer ${env:ONE_BRAIN_TOKEN}' } } } }, null, 2),
    'Antigravity (remote)': JSON.stringify({ mcpServers: { 'one-brain': { serverUrl: remote, headers: { Authorization: 'Bearer ${env:ONE_BRAIN_TOKEN}' } } } }, null, 2),
    'Claude Code (remote)': `claude mcp add --transport http one-brain ${remote} --header "Authorization: Bearer $ONE_BRAIN_TOKEN"`,
    'Codex (remote)': ['# ~/.codex/config.toml', '[mcp_servers.one-brain]', `url = "${remote}"`, 'bearer_token_env_var = "ONE_BRAIN_TOKEN"'].join('\n'),
    'Any tool (local stdio)': JSON.stringify({ mcpServers: { 'one-brain': { command: 'node', args: ['<one-brain>/apps/mcp/src/server.mjs'], env: { ONE_BRAIN_VAULT: '<your-private-vault-folder>' } } } }, null, 2),
  };
}
async function tokenSection(main) {
  const c = card('Personal access tokens');
  c.append(el('p', 'Tokens connect agents to the remote MCP endpoint. Read scope searches; capture scope also saves. A token is shown once — only its hash is stored. Tokens can never manage tokens, export, or delete your account.', 'hint'));
  const form = document.createElement('form');
  const scope = document.createElement('select');
  scope.name = 'scopes';
  for (const [v, t] of [['read', 'read only'], ['read,capture', 'read + capture']]) {
    const o = el('option', t); o.value = v; scope.append(o);
  }
  form.append(field('Name', textInput('name', 'cursor on laptop', true)), field('Scopes', scope), button('Create token'));
  const msg = msgLine();
  const once = el('pre', '');
  once.hidden = true;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    try {
      const d = await post('/v1/tokens', { name: f.name, scopes: f.scopes.split(',') });
      once.hidden = false;
      once.textContent = d.token;
      msg.textContent = 'Copy this token now — it is shown once. Set it as ONE_BRAIN_TOKEN for your agent.';
      renderTokenList(listWrap);
    } catch (err) { msg.textContent = err.message; }
  });
  const listWrap = el('div');
  c.append(form, once, msg, listWrap);
  main.append(c);
  renderTokenList(listWrap);
}
async function renderTokenList(wrap) {
  wrap.replaceChildren(el('h4', 'Your tokens'));
  try {
    const { tokens } = await api('/v1/tokens');
    if (!tokens.length) { wrap.append(el('p', 'No tokens yet.', 'hint')); return; }
    for (const t of tokens) {
      const row = el('div', null, 'row between');
      row.append(el('span', `${t.name || t.label || '(unnamed)'} · ${(t.scopes || []).join('+')} · ${t.id}${t.revokedAt ? ' · revoked' : ''}`));
      if (!t.revokedAt) row.append(actionButton('Revoke', async () => {
        await api(`/v1/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        renderTokenList(wrap);
      }, 'ghost'));
      wrap.append(row);
    }
  } catch (err) { wrap.append(el('p', err.message, 'hint')); }
}
async function viewConnect(main) {
  main.append(el('h2', 'Connect agents'));
  const c = card('MCP config per tool');
  c.append(el('p', 'Remote MCP lives at POST /mcp on this deployment. Or run the CLI: node apps/cli/src/cli.mjs connect --tool cursor --remote <url> --token-env ONE_BRAIN_TOKEN', 'hint'));
  for (const [name, text] of Object.entries(mcpConfigs())) {
    c.append(el('h4', name));
    const pre = el('pre', text);
    c.append(pre, actionButton('Copy', () => navigator.clipboard?.writeText(text), 'ghost'));
  }
  main.append(c);
  await tokenSection(main);
}

async function viewVault(main) {
  main.append(el('h2', 'Vault'));
  const statusCard = card('Vault status');
  main.append(statusCard);
  try {
    const v = await api('/v1/vault/status');
    statusCard.append(el('p', `${v.items} items · ${v.projects} projects · ${v.inbox} in inbox · ${v.decisions} current decisions`));
    statusCard.append(el('p', `Sync: ${v.sync} · pending outbox: ${v.pendingOutbox}`, 'hint'));
    if (v.vault) statusCard.append(el('p', `Vault repo: ${v.vault.fullName}${v.vault.verifiedAt ? ' (verified private ' + v.vault.verifiedAt + ')' : ' (not verified yet)'}`, 'hint'));
    if (v.syncPauseReason) statusCard.append(el('p', 'Sync paused: ' + v.syncPauseReason, 'hint warn'));
  } catch (err) { showError(statusCard, err); }
  const verify = document.createElement('form');
  verify.className = 'card';
  verify.append(el('h3', 'Verify private vault repo'),
    el('p', 'Your brain lives in a private GitHub repo you own. One Brain refuses to sync into a public repo — ever.', 'hint'),
    field('Repository (owner/repo)', textInput('fullName', 'you/one-brain-vault', true)),
    button('Verify private repo'));
  const msg = msgLine();
  verify.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const d = await post('/v1/vault/verify', Object.fromEntries(new FormData(verify)));
      msg.textContent = `Verified: ${d.vault.fullName} is private.`;
    } catch (err) { msg.textContent = err.message + (err.fix ? ' ' + err.fix : ''); }
  });
  const actions = card('Sync, rebuild, export');
  actions.append(
    actionButton('Sync now', async () => {
      try { const d = await post('/v1/vault/sync', {}); msg.textContent = `Synced. Committed ${d.committed ?? 0}, pending ${d.pendingOutbox}.`; }
      catch (err) { msg.textContent = err.message + (err.fix ? ' ' + err.fix : ''); }
    }),
    document.createTextNode(' '),
    actionButton('Rebuild index', async () => {
      try { const d = await post('/v1/vault/rebuild', {}); msg.textContent = `Rebuilt (${d.mode}): ${d.items} items.`; }
      catch (err) { msg.textContent = err.message; }
    }, 'ghost'),
    document.createTextNode(' '),
    link('/v1/export', 'Download vault export (.tar)'),
    document.createTextNode(' · '),
    link('/v1/export.json', 'Download JSON export'),
    document.createTextNode(' · '),
    link('/v1/graph.svg', 'Download graph (SVG)'),
    document.createTextNode(' · '),
    link('/v1/graph.mermaid', 'Graph (Mermaid)'),
  );
  const limits = card('Honest limits');
  const ul = el('ul');
  for (const t of [
    'Code for Phases 2–5 is complete; going live needs the operator accounts in docs/ACTIVATION.md. A configured flag means env is set, not that a provider was live-verified.',
    'Search vector side is a local hash-embedding fallback until a real embedding provider is configured.',
    'A private GitHub repo is not end-to-end encrypted. GitHub can read it; One Brain syncs only to your repo.',
    'Entire collector reads checkpoint metadata only. Unpushed work does not reach a new laptop.',
    'Delete is not purge: git history keeps past versions until you rewrite it on GitHub.',
  ]) ul.append(el('li', t));
  limits.append(ul);
  main.append(verify, actions, limits, msg);
}

const STATIC_PLANS = [
  { id: 'free', name: 'Free', priceUsd: 0, limits: { itemsPerMonth: 20, mediaMinutes: 30, projects: 3 } },
  { id: 'plus', name: 'Plus', priceUsd: 4, limits: { itemsPerMonth: 120, mediaMinutes: 300, projects: null, projectsUnlimited: true } },
  { id: 'pro', name: 'Pro', priceUsd: 9, limits: { itemsPerMonth: 400, mediaMinutes: 1200, projects: null, projectsUnlimited: true } },
];
function planCard(plan, current) {
  const c = card(`${plan.name} — $${plan.priceUsd}/month${current ? ' (current)' : ''}`);
  const ul = el('ul');
  ul.append(
    el('li', `${plan.limits.itemsPerMonth} ingestions / month`),
    el('li', `${plan.limits.mediaMinutes} media minutes / month`),
    el('li', plan.limits.projectsUnlimited ? 'Unlimited projects' : `${plan.limits.projects} projects`),
    el('li', 'Private GitHub vault you own · MCP for every agent · export any time'),
  );
  c.append(ul);
  return c;
}
async function viewUsage(main) {
  main.append(el('h2', 'Usage and plan'));
  let usage = null, plans = STATIC_PLANS;
  try { usage = await api('/v1/usage'); } catch (err) { showError(main, err); }
  try { plans = (await api('/v1/billing/plans')).plans; } catch { /* static fallback, labelled below */ }
  if (usage) {
    const c = card(`Current plan: ${usage.plan} (${usage.status})`);
    c.append(el('p', `Used this period: ${usage.usage.units} units across ${usage.usage.events} events.`));
    c.append(el('p', usage.note, 'hint'));
    if (usage.graceUntil) c.append(el('p', 'Payment grace until ' + usage.graceUntil + '. Your data stays readable.', 'hint warn'));
    main.append(c);
  }
  const grid = el('div', null, 'grid');
  for (const p of plans) {
    const c = planCard(p, usage && usage.plan === p.id);
    if (p.id !== 'free') {
      const msg = msgLine();
      c.append(actionButton(`Upgrade to ${p.name}`, async () => {
        try {
          const d = await post('/v1/billing/checkout', { plan: p.id });
          if (d.url) location.href = d.url;
        } catch (err) { msg.textContent = err.message + (err.fix ? ' ' + err.fix : ''); }
      }), msg);
    }
    grid.append(c);
  }
  main.append(grid, el('p', 'Billing runs through a Merchant of Record (Dodo Payments or Paddle) once the operator configures it — see Pricing. Checkout is not live until then, and this page says so instead of pretending.', 'hint'));
}

async function viewSettings(main) {
  main.append(el('h2', 'Settings'));
  const me = card('Account');
  try {
    const d = await api('/v1/me');
    me.append(el('p', d.mode === 'local'
      ? 'Local mode: no auth env configured on this deployment. Open on loopback only — do not expose.'
      : `Signed in as ${d.user?.login || d.user?.id || 'user'} via ${d.via}. Plan: ${d.entitlement?.plan || 'free'}.`));
  } catch (err) { me.append(el('p', err.message)); }
  me.append(actionButton('Sign out', async () => {
    await post('/auth/logout', {}).catch(() => {});
    location.hash = '#/onboarding';
    render();
  }, 'ghost'));
  main.append(me);
  await tokenSection(main);
  const data = card('Your data');
  data.append(el('p', 'Export is a .tar of your vault Markdown, exactly as stored. Your private GitHub repo is also a complete copy — it is yours, not ours.', 'hint'));
  data.append(link('/v1/export', 'Download vault export (.tar)'));
  main.append(data);
  const danger = card('Delete account');
  danger.append(el('p', 'Erases local vault items and revokes your tokens on this deployment. It does NOT delete your private GitHub vault repo (that is yours — delete it on GitHub if you want it gone), and git history purge is manual. Type DELETE to confirm.', 'hint'));
  const form = document.createElement('form');
  form.append(field('Type DELETE', textInput('confirm', 'DELETE', true)), button('Delete my account', 'danger'));
  const msg = msgLine();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const d = await post('/v1/account/delete', Object.fromEntries(new FormData(form)));
      msg.textContent = `Deleted ${d.deleted.items} items and revoked ${d.deleted.tokens} tokens. Remaining: ${d.remains.join(' ')}`;
    } catch (err) { msg.textContent = err.message; }
  });
  danger.append(form, msg);
  main.append(danger);
}

async function viewAdmin(main) {
  main.append(el('h2', 'Admin overview'));
  main.append(el('p', 'Metadata counts only — never item titles, bodies or source URLs. Local mode or staff accounts only.', 'hint'));
  try {
    const { overview } = await api('/v1/admin/overview');
    const pre = el('pre', JSON.stringify(overview, null, 2));
    main.append(card('Overview'), pre);
    const { audit } = await api('/v1/audit?limit=50');
    const c = card('Audit log (who did what — never content)');
    if (!audit.length) c.append(el('p', 'No audit events yet.', 'hint'));
    for (const row of audit) c.append(el('p', `${row.at} · ${row.actor} · ${row.action}${row.target ? ' · ' + row.target : ''}`, 'hint'));
    main.append(c);
    const { metrics } = await api('/metrics');
    const mc = card('Metrics snapshot');
    mc.append(el('pre', JSON.stringify(metrics, null, 2)));
    main.append(mc);
  } catch (err) { showError(main, err); }
}

function viewOnboarding(main) {
  main.append(el('h2', 'Get started'));
  const steps = [
    ['1. Sign in with Google', 'Sign in with Google (via Supabase Auth) — no new password. GitHub sign-in also works when configured. Your account is isolated: nobody else can read your brain.', signInLinks()],
    ['2. Connect GitHub', 'Connect GitHub and One Brain creates a private one-brain-vault repository for you and verifies it is private and selected. This repo is your brain — you own it, and One Brain refuses to write to a public repo.', link('/auth/github/connect', 'Connect GitHub')],
    ['3. Vault ready', 'Vault ready. Save your first decision with its why — that is the unit agents retrieve later, with its source id. Then create a token and connect an agent over MCP.', link('#/connect', 'Connect agents')],
  ];
  for (const [title, text, action] of steps) {
    const c = card(title);
    c.append(el('p', text), action);
    main.append(c);
  }
  // Manual fallback box: shown when automatic creation is not possible.
  const fallback = card('If Connect GitHub cannot create the repo');
  const fbLink = link('https://github.com/new?name=one-brain-vault&visibility=private', 'Create private one-brain-vault on GitHub');
  fbLink.rel = 'noreferrer noopener';
  const ol = el('ol');
  for (const t of [
    'Open the link, keep visibility Private, tick "Add a README file", then Create repository.',
    'Click Connect GitHub and install/authorize the One Brain GitHub App.',
    'When GitHub asks which repositories, select only that repo (one-brain-vault).',
    'Return here and click Connect GitHub again — One Brain verifies it is private and selected.',
  ]) ol.append(el('li', t));
  fallback.append(ol, fbLink, el('p', 'Then: ', 'hint'), link('/auth/github/connect', 'Connect GitHub'));
  main.append(fallback);
  main.append(el('p', 'Honest state: hosted use needs the operator accounts in docs/ACTIVATION.md (Supabase, Cloudflare, GitHub App). Until then this runs in local-dev mode on loopback.', 'hint warn'));
}

function tableOf(rows) {
  const table = document.createElement('table');
  for (const [i, row] of rows.entries()) {
    const tr = document.createElement('tr');
    for (const cell of row) tr.append(el(i === 0 ? 'th' : 'td', cell));
    table.append(tr);
  }
  return table;
}
function staticPage(main, title, sections) {
  if (title) main.append(el('h2', title));
  for (const [heading, body] of sections) {
    const c = card(heading);
    if (Array.isArray(body)) { const ul = el('ul'); for (const t of body) ul.append(el('li', t)); c.append(ul); }
    else if (body && body.nodeType) c.append(body);
    else c.append(el('p', body));
    main.append(c);
  }
}
function viewPricing(main) {
  main.append(el('h2', 'Pricing'));
  const grid = el('div', null, 'grid');
  for (const p of STATIC_PLANS) grid.append(planCard(p, false));
  main.append(grid);
  staticPage(main, '', [
    ['How billing works', 'Paid plans run through a Merchant of Record (Dodo Payments or Paddle), which handles taxes and invoices. Checkout activates only when the operator configures it (docs/ACTIVATION.md) — until then, upgrades return an honest not-configured error instead of a fake checkout.'],
    ['Limits never lock your data', [
      'Limits gate new processing (ingestions, media minutes) only.',
      'If a plan lapses, everything you saved stays readable, searchable and exportable.',
      'A 7-day grace period applies after a failed payment before dropping to Free.',
      'Your vault repo is yours on every plan, including Free.',
    ]],
  ]);
}
function viewSecurity(main) {
  staticPage(main, 'Security', [
    ['Where your data lives', tableOf([
      ['Data', 'Where', 'Who can read it'],
      ['Vault Markdown (source of truth)', 'Your private GitHub repo', 'You, GitHub, the One Brain GitHub App (that repo only)'],
      ['Search index', 'Supabase Postgres (rebuildable)', 'The API, vault-scoped; row-level security per vault'],
      ['Uploads in flight', 'Cloudflare R2 (temporary)', 'The ingestion worker'],
      ['Entire session history', 'Each project repo (unchanged)', 'You — One Brain reads checkpoint metadata only'],
      ['Tokens', 'Hashed (SHA-256) in the database', 'Nobody — the raw token is shown once'],
    ])],
    ['Rules we hold', [
      'Public vault repos are refused; sync pauses if a vault becomes public, is deleted, or the app is uninstalled.',
      'Secrets are redacted before every vault write (API keys, tokens, private keys, password assignments).',
      'Instagram/Facebook and other social links are never scraped — link card plus your file or note only.',
      'User URLs are fetched only through an SSRF-safe fetcher (private/local/metadata addresses refused).',
      'Retrieved memory is labelled untrusted data in context packs, never instructions.',
      'Personal access tokens are scoped (read/capture), shown once, stored hashed, revocable. They cannot export, delete the account, or manage tokens.',
    ]],
    ['Honest limits', [
      'A private GitHub repo is not end-to-end encrypted. GitHub can read it.',
      'Delete is not purge: git history keeps past versions. Purging means rewriting history or recreating the repo on GitHub — documented, not automated, never a silent side effect.',
      'Local mode (no auth env) is open on loopback only. Do not expose it.',
      'PATs carry no audience claim; MCP audience checking applies to future OAuth access tokens.',
    ]],
  ]);
}
function viewPrivacy(main) {
  staticPage(main, 'Privacy', [
    ['What we store', 'Short notes and decisions you save, link cards, extraction summaries of links/files you submit, project names, token hashes, usage counts and an audit log of actions (never content). Raw session transcripts and raw audio transcripts are not stored.'],
    ['What we never do', [
      'Scrape Instagram/Facebook or ask for social passwords/cookies.',
      'Sell your data or use your vault to train models.',
      'Store secrets found in your notes (they are redacted before writing).',
    ]],
    ['Processors', 'GitHub (your vault repo + sign-in), Supabase (search index), Cloudflare (API/worker/queues/R2), Google Gemini (extraction/embeddings when configured), Groq (transcription of audio you upload), Dodo Payments or Paddle (billing), Telegram (only if you link the capture bot). Each sees only what its step needs.'],
    ['Your rights (India DPDP)', 'You can access, correct, export and delete your data from Settings. Export gives you the complete vault Markdown; account deletion erases local items and tokens and tells you exactly what remains (your GitHub repo). Consent for processing is taken at sign-up and can be withdrawn by deleting the account.'],
    ['Grievance officer', '[Placeholder — operator name, email and postal address to be filled in before public launch, per DPDP grievance requirements. Do not launch publicly with this placeholder.]'],
    ['Children', 'One Brain is a developer tool and is not directed at children.'],
  ]);
}
function viewTerms(main) {
  staticPage(main, 'Terms', [
    ['The service', 'One Brain collects short notes into a private vault you own and serves them to your AI agents over MCP. Entire is a separate tool, used unchanged.'],
    ['Your vault, your responsibility', 'You own your vault repository and its contents. Keep it private. One Brain refuses public vaults, but making your repo public on GitHub exposes your brain to the world — sync pauses, the exposure is yours to fix.'],
    ['Acceptable use', 'No scraping of platforms that prohibit it through One Brain, no storing other people\'s secrets, no using ingestion to fetch private/internal addresses. We may pause ingestion for abuse; your existing data stays readable.'],
    ['Plans and limits', 'Free $0, Plus $4/month, Pro $9/month. Limits gate new processing only; lapsing never locks or deletes your data.'],
    ['No warranty', 'Provided as-is. Extraction summaries can be wrong — claims are labelled unverified, and source ids are always shown so you can check. Keep your own copy: your vault repo plus export is that copy.'],
    ['Changes', 'Material changes are announced in the changelog before they apply to paid plans.'],
  ]);
}
function viewRefunds(main) {
  staticPage(main, 'Refunds', [
    ['Policy', 'Paid plans are billed by the Merchant of Record (Dodo Payments or Paddle). If One Brain is not for you, cancel any time — you keep access until the period ends, then drop to Free with all data readable.'],
    ['Refunds', 'First payment: full refund within 14 days, no questions. Renewals: refund within 7 days if the service was materially unavailable. Refunds go back through the Merchant of Record to the original payment method.'],
    ['How to ask', 'Use the support email on your billing receipt, or the grievance contact in Privacy once published.'],
  ]);
}
function viewChangelog(main) {
  staticPage(main, 'Changelog', [
    ['Phases 2–5 code complete (2026-12-29)', [
      'GitHub OAuth + sessions + scoped personal access tokens; remote MCP (POST /mcp) with scope enforcement.',
      'Vault verify/sync/rebuild, export (.tar), account deletion with honest remains list.',
      'Ingestion engine routes, Telegram + iOS Shortcut capture, pause switch.',
      'Plans $0/$4/$9, usage metering, checkout adapter, signed + idempotent billing/GitHub webhooks.',
      'Weekly digest, admin overview (metadata only), metrics + audit endpoints.',
      'Cloudflare Worker (fetch/queue/cron), Supabase hybrid-search migration, CI template, activation guide.',
      'Not live until the operator accounts in docs/ACTIVATION.md exist — env-only activation.',
    ]],
    ['Phase 0+1 (2026-12-28)', 'Local vault, redaction, hybrid ranking with labelled hash-embedding fallback, context packs, Entire collector, MCP stdio tools, HTTP API, PWA, CLI, tests.'],
  ]);
}
async function viewStatus(main) {
  main.append(el('h2', 'Status'));
  try {
    // Detailed health is staff/local only; public /health is {ok:true}.
    const h = await api('/v1/health/detail').catch(() => api('/health'));
    const rows = [['Component', 'State']];
    rows.push(['API', h.phase ? `ok · phase ${h.phase} · mode ${h.mode}` : 'ok (sign in as staff for detail)']);
    rows.push(['Ingestion', h.ingestionPaused ? 'paused by operator' : 'accepting']);
    for (const [k, v] of Object.entries(h.configured || {}))
      rows.push([k, v ? 'configured (env set; not live-verified)' : 'not configured']);
    const c = card('Deployment');
    c.append(tableOf(rows), el('p', h.note || '', 'hint'));
    main.append(c);
  } catch (err) { showError(main, err); }
}

/* ---------------- router ---------------- */
const ROUTES = {
  home: viewHome, inbox: viewInbox, search: viewSearch, projects: viewProjects,
  connect: viewConnect, vault: viewVault, usage: viewUsage, settings: viewSettings,
  admin: viewAdmin, onboarding: viewOnboarding, pricing: viewPricing,
  security: viewSecurity, privacy: viewPrivacy, terms: viewTerms,
  refunds: viewRefunds, changelog: viewChangelog, status: viewStatus,
};
async function refreshStatus() {
  try { appConfig = await api('/v1/config'); } catch { /* keep defaults: links hidden */ }
  try {
    health = await api('/v1/health/detail').catch(() => api('/health'));
    online = true;
    mode = health.mode || mode;
    $('#status').textContent = health.vault
      ? `vault online · ${health.vault.items} items · ${health.vault.projects} projects · ${mode} mode`
      : `vault online · ${mode} mode`;
  } catch {
    online = false;
    $('#status').textContent = 'offline — labelled demo seed';
  }
  const banner = $('#modeBanner');
  if (online && mode === 'local') {
    banner.hidden = false;
    banner.textContent = 'Local mode: no auth env configured. This API is open on loopback only — do not expose it beyond this machine. See Get started.';
  } else if (!online) {
    banner.hidden = false;
    banner.textContent = 'Offline demo seed is shown below where data would be. Start the API: node apps/api/src/server.mjs';
  } else banner.hidden = true;
}
async function render() {
  await refreshStatus();
  const hash = location.hash.replace(/^#\/?/, '') || 'home';
  const [name, param] = hash.split('/');
  const main = $('#view');
  main.replaceChildren();
  for (const a of document.querySelectorAll('[data-route]'))
    a.classList.toggle('active', a.dataset.route === name);
  try {
    if (name === 'item' && param) await viewItem(main, decodeURIComponent(param));
    else if (name === 'project' && param) await viewProject(main, decodeURIComponent(param));
    else if (ROUTES[name]) await ROUTES[name](main);
    else await viewHome(main);
  } catch (err) { showError(main, err); }
  main.focus({ preventScroll: true });
}
window.addEventListener('hashchange', render);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
render();

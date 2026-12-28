// Phases 2-5 apps tests: API auth/PAT/vault/ingestion/billing/webhooks/
// digest/admin/remote-MCP, CLI connect/doctor, Worker, web static markers.
// Everything mocked: fetchFn fakes, in-memory stores, temp vaults. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createApp, assertBindAllowed, startSyncInterval } from '../apps/api/src/server.mjs';
import { createHandler, normaliseBillingEvent } from '../apps/api/src/handler.mjs';
import { buildTar, sanitizeTarName } from '../apps/api/src/tar.mjs';
import worker, { WorkerStore, supabaseItemRow, makeWorkerVaultSync, sharedOutbox, sharedUsageMeter, _resetWorkerSharedForTests } from '../apps/worker/src/worker.mjs';

const AUTH_ENV = {
  GITHUB_OAUTH_CLIENT_ID: 'test-client-id',
  GITHUB_OAUTH_CLIENT_SECRET: 'test-client-secret',
  SESSION_SECRET: 'test-session-secret',
  ONE_BRAIN_OWNER_GITHUB_LOGINS: 'saba',
  STAFF_GITHUB_LOGINS: 'saba',
  PUBLIC_BASE_URL: 'http://127.0.0.1:8787',
  // Auth without Supabase now fails closed; these tests explicitly opt
  // into local-dev storage (updated spec).
  ALLOW_LOCAL_MODE: '1',
};
function fakeGitHubFetch(calls = []) {
  return async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    const u = String(url);
    if (u.includes('github.com/login/oauth/access_token')) return json({ access_token: 'gho_test_token', token_type: 'bearer' });
    if (u.endsWith('api.github.com/user')) return json({ id: 42, login: 'saba', email: 'saba@example.com', name: 'Saba' });
    if (u.includes('api.github.com/repos/')) {
      const isPublic = u.includes('public-vault');
      return json({ full_name: u.split('/repos/')[1], private: !isPublic, default_branch: 'main', permissions: { push: true } });
    }
    return json({ message: 'not mocked: ' + u }, 404);
  };
}
async function withServer(options, fn) {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-apps-')));
  const server = createApp(store, options);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base, store); } finally { server.close(); }
}
// Dodo standard-webhooks signing (provider-specific verify in core).
function dodoHeaders(payload, secret = 'billing-secret', id = 'msg_test') {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', secret).update(`${id}.${ts}.${payload}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
}
const post = (base, p, b, headers = {}) => fetch(base + p, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers },
  body: typeof b === 'string' ? b : JSON.stringify(b), redirect: 'manual',
});
async function login(base) {
  const start = await fetch(base + '/auth/github', { redirect: 'manual' });
  const cookies = start.headers.getSetCookie();
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const cookieHeader = cookies.map(c => c.split(';')[0]).join('; ');
  const cb = await fetch(`${base}/auth/github/callback?code=test-code&state=${state}`,
    { headers: { cookie: cookieHeader }, redirect: 'manual' });
  const session = cb.headers.getSetCookie().find(c => c.startsWith('one_brain_session='));
  return { start, cb, sessionCookie: session.split(';')[0], sessionHeader: session };
}

test('local mode: header, public health ok-only + detail phase/flags, open API, structured log without body', async () => {
  const logs = [];
  await withServer({ env: {}, logger: { info: (e, f) => logs.push({ e, f }), error: (e, f) => logs.push({ e, f }) } }, async (base) => {
    const health = await fetch(base + '/health');
    assert.equal(health.headers.get('x-one-brain-mode'), 'local');
    assert.ok(health.headers.get('x-request-id'));
    const h = await health.json();
    assert.deepEqual(h, { ok: true }, 'public /health is liveness only (M11)');
    const detail = await (await fetch(base + '/v1/health/detail')).json();
    assert.equal(detail.phase, '2-5');
    assert.equal(detail.mode, 'local');
    assert.equal(detail.configured.githubOAuth, false);
    assert.equal(typeof detail.configured.supabase, 'boolean');
    const created = await post(base, '/v1/notes', { title: 'Secret body title', body: 'do not log this body' });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('x-one-brain-mode'), 'local');
    const metrics = await (await fetch(base + '/metrics')).json();
    assert.ok(metrics.metrics.counters);
    const audit = await (await fetch(base + '/v1/audit')).json();
    assert.ok(Array.isArray(audit.audit));
    assert.ok(!JSON.stringify(logs).includes('do not log this body'), 'logs must not contain request bodies');
    assert.ok(logs.some(l => l.e === 'http_request' && l.f.path === '/v1/notes'));
  });
});

test('auth: redirect + state cookie, callback session flags, /v1/me, 401 unauthenticated', async () => {
  const calls = [];
  await withServer({ env: AUTH_ENV, fetchFn: fakeGitHubFetch(calls) }, async (base) => {
    const unauth = await fetch(base + '/v1/projects');
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).error.code, 'unauthenticated');

    const { start, cb, sessionCookie, sessionHeader } = await login(base);
    assert.equal(start.status, 302);
    const loc = new URL(start.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(loc.searchParams.get('client_id'), 'test-client-id');
    assert.ok(loc.searchParams.get('code_challenge'));
    assert.equal(loc.searchParams.get('code_challenge_method'), 'S256');
    const stateCookie = start.headers.getSetCookie().find(c => c.startsWith('one_brain_oauth_state='));
    assert.match(stateCookie, /HttpOnly/);
    assert.match(stateCookie, /SameSite=Lax/);

    assert.equal(cb.status, 302);
    assert.match(sessionHeader, /HttpOnly/);
    assert.match(sessionHeader, /SameSite=Lax/);
    assert.match(sessionHeader, /Path=\//);
    assert.ok(calls.some(c => c.url.includes('access_token')));
    assert.ok(calls.some(c => c.url.endsWith('api.github.com/user')));

    const me = await (await fetch(base + '/v1/me', { headers: { cookie: sessionCookie } })).json();
    assert.equal(me.authenticated, true);
    assert.equal(me.user.login, 'saba');
    assert.equal(me.user.staff, true);

    const badState = await fetch(base + '/auth/github/callback?code=x&state=wrong', { redirect: 'manual' });
    assert.equal(badState.status, 400);
    assert.equal((await badState.json()).error.code, 'oauth_state_mismatch');

    const logout = await post(base, '/auth/logout', {}, { cookie: sessionCookie });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.getSetCookie().join(' '), /one_brain_session=;|one_brain_session=%20|Max-Age=0/);
  });
});

test('PAT: create-once, list without hash, scope 403, revoke', async () => {
  await withServer({ env: AUTH_ENV, fetchFn: fakeGitHubFetch() }, async (base) => {
    const { sessionCookie } = await login(base);
    const created = await (await post(base, '/v1/tokens', { name: 'reader', scopes: ['read'] }, { cookie: sessionCookie })).json();
    assert.ok(created.token.startsWith('ob_'));
    const list = await (await fetch(base + '/v1/tokens', { headers: { cookie: sessionCookie } })).json();
    assert.equal(list.tokens.length, 1);
    assert.ok(!JSON.stringify(list).includes('hash'), 'list must not expose token hash');
    assert.ok(!JSON.stringify(list).includes(created.token));

    const bearer = { authorization: `Bearer ${created.token}` };
    assert.equal((await fetch(base + '/v1/projects', { headers: bearer })).status, 200);
    const write = await post(base, '/v1/notes', { title: 'nope', body: 'read token cannot write' }, bearer);
    assert.equal(write.status, 403);
    assert.equal((await write.json()).error.code, 'forbidden_scope');
    // PAT can never manage tokens
    assert.equal((await post(base, '/v1/tokens', { name: 'x', scopes: ['read'] }, bearer)).status, 403);
    assert.equal((await fetch(base + '/v1/export', { headers: bearer })).status, 403);

    const capture = await (await post(base, '/v1/tokens', { name: 'writer', scopes: ['read', 'capture'] }, { cookie: sessionCookie })).json();
    const ok = await post(base, '/v1/notes', { title: 'via pat', body: 'capture works' }, { authorization: `Bearer ${capture.token}` });
    assert.equal(ok.status, 201);

    const id = list.tokens[0].id;
    const revoked = await fetch(`${base}/v1/tokens/${id}`, { method: 'DELETE', headers: { cookie: sessionCookie } });
    assert.equal(revoked.status, 200);
    assert.equal((await fetch(base + '/v1/projects', { headers: bearer })).status, 401);
  });
});

test('vault verify refuses public, sync not-configured 503, status extended', async () => {
  await withServer({ env: {}, fetchFn: fakeGitHubFetch() }, async (base) => {
    const pub = await post(base, '/v1/vault/verify', { fullName: 'saba/public-vault' });
    assert.equal(pub.status, 422);
    assert.equal((await pub.json()).error.code, 'vault_public');
    // Private but not connected/owned by caller: refused (updated spec —
    // verify must prove ownership like the connect flow).
    const priv = await post(base, '/v1/vault/verify', { owner: 'saba', repo: 'one-brain-vault' });
    assert.equal(priv.status, 403);
    assert.equal((await priv.json()).error.code, 'vault_not_owned');
    const sync = await post(base, '/v1/vault/sync', {});
    assert.equal(sync.status, 503);
    assert.equal((await sync.json()).error.code, 'not_configured');
    const rebuild = await (await post(base, '/v1/vault/rebuild', {})).json();
    assert.equal(rebuild.rebuilt, true);
    assert.equal(rebuild.mode, 'local');
    const status = await (await fetch(base + '/v1/vault/status')).json();
    assert.equal(status.syncState, 'not_configured');
    assert.equal(typeof status.pendingOutbox, 'number');
  });
});

test('export tar contains item; delete item; account delete confirm gate', async () => {
  await withServer({ env: {} }, async (base, store) => {
    const created = await (await post(base, '/v1/notes', { title: 'Exportable decision', body: 'tar me' })).json();
    const tarRes = await fetch(base + '/v1/export');
    assert.equal(tarRes.status, 200);
    assert.match(tarRes.headers.get('content-type'), /tar/);
    const tar = Buffer.from(await tarRes.arrayBuffer());
    assert.ok(tar.includes(Buffer.from('Exportable decision')), 'tar contains item markdown');
    assert.ok(tar.includes(Buffer.from('ustar')), 'ustar format');
    assert.ok(tar.includes(Buffer.from('README-export.md')));

    const noConfirm = await post(base, '/v1/account/delete', {});
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).error.code, 'confirm_required');

    const del = await fetch(`${base}/v1/knowledge/${created.item.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.match((await del.json()).purge, /purge/i);
    assert.equal(store.get(created.item.id), null);

    await post(base, '/v1/notes', { title: 'To erase', body: 'bye' });
    const gone = await (await post(base, '/v1/account/delete', { confirm: 'DELETE' })).json();
    assert.equal(gone.deleted.items, 1);
    assert.ok(gone.remains.some(r => /GitHub vault/i.test(r)));
    assert.equal(store.list().length, 0);
  });
});

test('ingestion: link-card, note job get + retry, pause switch 503', async () => {
  await withServer({ env: {} }, async (base) => {
    const ig = await (await post(base, '/v1/ingestions', { url: 'https://www.instagram.com/reel/x/', note: 'pricing idea' })).json();
    assert.equal(ig.ingestion.unsupportedSocial, true);
    assert.equal(ig.ingestion.status, 'needs_input');
    assert.match(ig.ingestion.message, /never scrape/i);
    const job = await (await fetch(`${base}/v1/ingestions/${ig.ingestion.id}`)).json();
    assert.equal(job.ingestion.status, 'needs_input');
    assert.ok(!('_input' in job.ingestion), 'job internals not exposed');

    const note = await (await post(base, '/v1/ingestions', { note: 'Decided to use queues. Because retries matter.', project: 'shop-app' })).json();
    assert.ok(note.ingestion.id);
    assert.ok(['ready', 'inbox'].includes(note.ingestion.status));
    const retry = await post(base, `/v1/ingestions/${note.ingestion.id}/retry`, {});
    assert.equal(retry.status, 200);
    assert.equal((await fetch(base + '/v1/ingestions/nope-123')).status, 404);
  });
  await withServer({ env: { ONE_BRAIN_PAUSE_INGESTION: '1' } }, async (base) => {
    const res = await post(base, '/v1/ingestions', { note: 'paused' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'ingestion_paused');
    // reads still work while paused
    assert.equal((await fetch(base + '/health')).status, 200);
  });
});

test('telegram secret check + capture; shortcut PAT capture scope', async () => {
  const env = { ...AUTH_ENV, TELEGRAM_WEBHOOK_SECRET: 'tg-secret', TELEGRAM_ALLOWED_CHAT_IDS: '123', TELEGRAM_USER_ID: 'local' };
  await withServer({ env, fetchFn: fakeGitHubFetch() }, async (base) => {
    const update = { message: { chat: { id: 123 }, text: 'https://www.instagram.com/reel/y/ good hook' } };
    const forged = await post(base, '/v1/capture/telegram', update, { 'x-telegram-bot-api-secret-token': 'wrong' });
    assert.equal(forged.status, 401);
    const ok = await post(base, '/v1/capture/telegram', update, { 'x-telegram-bot-api-secret-token': 'tg-secret' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).ingestion.unsupportedSocial, true);
    const otherChat = await post(base, '/v1/capture/telegram',
      { message: { chat: { id: 999 }, text: 'hello' } }, { 'x-telegram-bot-api-secret-token': 'tg-secret' });
    assert.equal((await otherChat.json()).ignored, 'chat_not_allowlisted');

    const { sessionCookie } = await login(base);
    const read = await (await post(base, '/v1/tokens', { name: 'r', scopes: ['read'] }, { cookie: sessionCookie })).json();
    const denied = await post(base, '/v1/capture/shortcut', { note: 'hi' }, { authorization: `Bearer ${read.token}` });
    assert.equal(denied.status, 403);
    const cap = await (await post(base, '/v1/tokens', { name: 'c', scopes: ['capture'] }, { cookie: sessionCookie })).json();
    const saved = await post(base, '/v1/capture/shortcut',
      { url: 'https://www.facebook.com/watch/?v=1', note: 'ad idea' }, { authorization: `Bearer ${cap.token}` });
    assert.equal(saved.status, 201);
    assert.equal((await saved.json()).ingestion.unsupportedSocial, true);
  });
});

test('billing: plans $0/$4/$9, usage, checkout not configured, webhook signature + idempotent', async () => {
  const env = { BILLING_WEBHOOK_SECRET: 'billing-secret' };
  await withServer({ env }, async (base) => {
    const plans = await (await fetch(base + '/v1/billing/plans')).json();
    assert.deepEqual(plans.plans.map(p => p.priceUsd), [0, 4, 9]);
    const usage = await (await fetch(base + '/v1/usage')).json();
    assert.equal(usage.plan, 'free');
    const checkout = await post(base, '/v1/billing/checkout', { plan: 'plus' });
    assert.equal(checkout.status, 503);
    assert.equal((await checkout.json()).error.code, 'not_configured');

    const event = JSON.stringify({ id: 'evt_1', type: 'subscription.active', data: { metadata: { user_id: 'local', plan: 'plus' } } });
    const forged = await post(base, '/v1/webhooks/billing', event, { 'x-billing-signature': 'deadbeef' });
    assert.equal(forged.status, 401);
    const applied = await (await post(base, '/v1/webhooks/billing', event, dodoHeaders(event))).json();
    assert.equal(applied.applied, true);
    const dupe = await (await post(base, '/v1/webhooks/billing', event, dodoHeaders(event))).json();
    assert.equal(dupe.duplicate, true);
    assert.equal(dupe.applied, false);
    const after = await (await fetch(base + '/v1/usage')).json();
    assert.equal(after.plan, 'plus');
  });
});

test('github webhook: forged rejected, dedupe by delivery, public repo pauses sync', async () => {
  const env = { GITHUB_WEBHOOK_SECRET: 'gh-secret', ONE_BRAIN_VAULT_REPO: 'saba/one-brain-vault' };
  await withServer({ env }, async (base) => {
    const payload = JSON.stringify({ action: 'publicized', repository: { full_name: 'saba/one-brain-vault', private: false } });
    const sig = 'sha256=' + createHmac('sha256', 'gh-secret').update(payload).digest('hex');
    const headers = { 'x-hub-signature-256': sig, 'x-github-event': 'repository', 'x-github-delivery': 'delivery-1' };
    const forged = await post(base, '/v1/webhooks/github', payload, { ...headers, 'x-hub-signature-256': 'sha256=bad' });
    assert.equal(forged.status, 401);
    const ok = await (await post(base, '/v1/webhooks/github', payload, headers)).json();
    assert.equal(ok.action, 'sync_paused');
    assert.equal(ok.syncPaused, true);
    const dupe = await (await post(base, '/v1/webhooks/github', payload, headers)).json();
    assert.equal(dupe.deduped, true);
    const status = await (await fetch(base + '/v1/vault/status')).json();
    assert.equal(status.syncState, 'paused');
    const sync = await post(base, '/v1/vault/sync', {});
    assert.equal(sync.status, 409);
  });
});

test('digest grouped by project; admin overview has counts, no content', async () => {
  await withServer({ env: {} }, async (base) => {
    await post(base, '/v1/notes', { title: 'Alpha secret title', body: 'alpha body', project: 'alpha' });
    await post(base, '/v1/notes', { title: 'Beta title', body: 'beta body', project: 'beta' });
    const { digest } = await (await fetch(base + '/v1/digest/weekly')).json();
    assert.equal(digest.count, 2);
    assert.match(digest.markdown, /## alpha/);
    assert.match(digest.markdown, /## beta/);
    const { overview } = await (await fetch(base + '/v1/admin/overview')).json();
    assert.equal(overview.items, 2);
    assert.ok(!JSON.stringify(overview).includes('Alpha secret title'), 'admin must not leak content');
    assert.ok(!JSON.stringify(overview).includes('alpha body'));
  });
});

test('remote MCP: metadata, tools/list, call, read-token capture refused', async () => {
  const env = { ...AUTH_ENV, MCP_AUDIENCE: 'http://127.0.0.1:8787/mcp' };
  await withServer({ env, fetchFn: fakeGitHubFetch() }, async (base) => {
    const meta = await (await fetch(base + '/.well-known/oauth-protected-resource')).json();
    assert.equal(meta.resource, 'http://127.0.0.1:8787/mcp');
    assert.deepEqual(meta.scopes_supported, ['read', 'capture']);
    assert.equal((await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);

    const { sessionCookie } = await login(base);
    const read = await (await post(base, '/v1/tokens', { name: 'r', scopes: ['read'] }, { cookie: sessionCookie })).json();
    const bearer = { authorization: `Bearer ${read.token}` };
    const list = await (await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, bearer)).json();
    assert.equal(list.result.tools.length, 7);
    const init = await (await post(base, '/mcp', { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }, bearer)).json();
    assert.equal(init.result.serverInfo.name, 'one-brain');
    const denied = await (await post(base, '/mcp',
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'save_knowledge', arguments: { title: 'x', body: 'y' } } }, bearer)).json();
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /forbidden_scope/);

    const cap = await (await post(base, '/v1/tokens', { name: 'c', scopes: ['read', 'capture'] }, { cookie: sessionCookie })).json();
    const capBearer = { authorization: `Bearer ${cap.token}` };
    const saved = await (await post(base, '/mcp',
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'save_knowledge', arguments: { title: 'MCP note', body: 'remote capture works', project: 'shop-app' } } }, capBearer)).json();
    assert.equal(saved.result.structuredContent.item.title, 'MCP note');
    const found = await (await post(base, '/mcp',
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_knowledge', arguments: { query: 'remote capture' } } }, bearer)).json();
    assert.equal(found.result.structuredContent.results[0].title, 'MCP note');
  });
});

test('CLI connect configs per tool + doctor reports names only, digest + export', () => {
  const vault = mkdtempSync(join(tmpdir(), 'ob-cli-apps-'));
  const cwd = new URL('..', import.meta.url).pathname;
  const env = { ...process.env, ONE_BRAIN_VAULT: vault, GEMINI_API_KEY: 'super-secret-value' };
  const run = (...a) => execFileSync('node', ['apps/cli/src/cli.mjs', ...a], { cwd, env, encoding: 'utf8' });

  assert.match(run('connect', '--tool', 'cursor', '--remote', 'https://brain.example.com', '--token-env', 'ONE_BRAIN_TOKEN'), /"url": "https:\/\/brain\.example\.com\/mcp"/);
  assert.match(run('connect', '--tool', 'antigravity', '--remote', 'https://brain.example.com', '--token-env', 'ONE_BRAIN_TOKEN'), /"serverUrl": "https:\/\/brain\.example\.com\/mcp"/);
  const claude = run('connect', '--tool', 'claude-code', '--remote', 'https://brain.example.com', '--token-env', 'ONE_BRAIN_TOKEN');
  assert.match(claude, /claude mcp add --transport http one-brain/);
  assert.match(claude, /"type": "http"/);
  const codex = run('connect', '--tool', 'codex', '--remote', 'https://brain.example.com', '--token-env', 'ONE_BRAIN_TOKEN');
  assert.match(codex, /\[mcp_servers\.one-brain\]/);
  assert.match(codex, /bearer_token_env_var = "ONE_BRAIN_TOKEN"/);
  assert.match(run('connect', '--tool', 'cursor'), /apps\/mcp\/src\/server\.mjs/);

  const doctor = run('doctor');
  assert.match(doctor, /GEMINI_API_KEY/);
  assert.ok(!doctor.includes('super-secret-value'), 'doctor must never print env values');

  run('save', '--title', 'Digest note', '--body', 'for the digest', '--project', 'alpha');
  assert.match(run('digest'), /## alpha/);
  const tarPath = join(vault, 'export.tar');
  assert.match(run('export', '--out', tarPath), /Wrote 1 item/);
  assert.ok(existsSync(tarPath));
  assert.ok(readFileSync(tarPath).includes(Buffer.from('Digest note')));
});

test('worker: fetch health + metadata, queue consumer, scheduled digest/reconcile stub', async () => {
  const env = {};
  const health = await worker.fetch(new Request('http://worker.test/health'), env, {});
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const meta = await worker.fetch(new Request('http://worker.test/.well-known/oauth-protected-resource'), env, {});
  assert.deepEqual((await meta.json()).scopes_supported, ['read', 'capture']);

  let acked = false;
  const results = await worker.queue({
    messages: [{
      body: { jobId: 'j1', userId: 'owner-1', vaultId: 'local', payload: { url: 'https://www.instagram.com/reel/z/', note: 'hook idea', userId: 'evil', vaultId: 'evil' } },
      ack() { acked = true; }, retry() { throw new Error('should not retry link card'); },
    }],
  }, {}, {});
  assert.equal(acked, true);
  assert.equal(results[0].status, 'needs_input');

  const queued = [];
  const queueEnv = { ALLOW_LOCAL_MODE: '1', INGEST_QUEUE: { send: async (m) => queued.push(m) } };
  const res = await worker.fetch(new Request('http://worker.test/v1/ingestions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'queued note' }),
  }), queueEnv, {});
  assert.equal(res.status, 202);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].userId, 'local');
  assert.equal(queued[0].vaultId, 'local');

  const digest = await worker.scheduled({ cron: '0 8 * * 1' }, {}, {});
  assert.ok(digest.digest);
  const reconcile = await worker.scheduled({ cron: '30 2 * * *' }, {}, {});
  assert.equal(reconcile.reconcile.skipped, 'not_configured');
});

test('web static: all hash routes and honest labels present, no innerHTML of item content', () => {
  const root = new URL('..', import.meta.url).pathname;
  const html = readFileSync(join(root, 'apps/web/index.html'), 'utf8');
  const js = readFileSync(join(root, 'apps/web/app.js'), 'utf8');
  for (const route of ['home', 'inbox', 'item', 'search', 'projects', 'project', 'connect', 'vault', 'usage', 'settings', 'admin', 'onboarding', 'pricing', 'security', 'privacy', 'terms', 'refunds', 'changelog', 'status'])
    assert.ok(js.includes(route) || html.includes('#/' + route), `route ${route} present`);
  for (const marker of ['Local mode', 'link card', 'hash-embedding fallback', '$0', 'demo seed', 'DPDP', 'grievance', 'Delete account', 'bottomBar', 'Sign in with GitHub', 'one-brain-vault', 'never scraped', 'not end-to-end encrypted'])
    assert.ok(js.includes(marker) || html.includes(marker), `marker: ${marker}`);
  assert.ok(!/\.innerHTML\s*=/.test(js), 'app.js must not assign innerHTML');
  assert.match(html, /id="bottomBar"/);
});

// ---- Independent-review regression tests (H1/H2/H3/H4/H6/H7/M1/M3/M6/M9/M11/L1/L3/L4/L6/M2) ----

test('multi-tenant: any GitHub user gets own tenant (was H1 owner binding, updated to new spec); PAT vault binding', async () => {
  const intruderFetch = async (url, opts) => {
    const u = String(url);
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (u.includes('access_token')) return json({ access_token: 'tok' });
    if (u.endsWith('api.github.com/user')) return json({ id: 99, login: 'intruder', email: null, name: 'Intruder' });
    return fakeGitHubFetch()(url, opts);
  };
  await withServer({ env: AUTH_ENV, fetchFn: intruderFetch }, async (base) => {
    const start = await fetch(base + '/auth/github', { redirect: 'manual' });
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookieHeader = start.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const cb = await fetch(`${base}/auth/github/callback?code=x&state=${state}`, { headers: { cookie: cookieHeader }, redirect: 'manual' });
    assert.equal(cb.status, 302, 'no not_owner gate: new user gets own isolated tenant');
    assert.ok(cb.headers.getSetCookie().some(c => c.startsWith('one_brain_session=') && !c.startsWith('one_brain_session=;')));
  });
  // No owner allowlist env needed at all.
  await withServer({ env: { ...AUTH_ENV, ONE_BRAIN_OWNER_GITHUB_LOGINS: '' }, fetchFn: fakeGitHubFetch() }, async (base) => {
    assert.equal((await fetch(base + '/v1/me')).status, 401);
    assert.equal((await fetch(base + '/auth/github', { redirect: 'manual' })).status, 302);
  });
  const tokenStore = {
    verify: (t) => t === 'good-token'
      ? { id: 't1', userId: '42', vaultId: 'local', scopes: ['read'] }
      : { id: 't2', userId: '42', vaultId: 'other-vault', scopes: ['read'] },
    list: () => [],
  };
  await withServer({ env: AUTH_ENV, fetchFn: fakeGitHubFetch(), tokenStore }, async (base) => {
    assert.equal((await fetch(base + '/v1/projects', { headers: { authorization: 'Bearer good-token' } })).status, 200);
    const wrongVault = await fetch(base + '/v1/projects', { headers: { authorization: 'Bearer wrong-token' } });
    assert.equal(wrongVault.status, 401);
    assert.equal((await wrongVault.json()).error.code, 'invalid_token');
  });
});

test('H2 partial auth fails closed; node bind guard', async () => {
  for (const env of [{ SESSION_SECRET: 'x' }, { GITHUB_OAUTH_CLIENT_ID: 'x' }, { GITHUB_OAUTH_CLIENT_ID: 'x', SESSION_SECRET: 'y' }]) {
    await withServer({ env }, async (base) => {
      const res = await fetch(base + '/v1/projects');
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error.code, 'auth_not_configured');
      assert.equal((await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 503);
      assert.deepEqual(await (await fetch(base + '/health')).json(), { ok: true });
    });
  }
  assert.throws(() => assertBindAllowed({}, '0.0.0.0'), /Refusing to bind/);
  assert.throws(() => assertBindAllowed({ SESSION_SECRET: 'x' }, '0.0.0.0'), /partial auth/);
  assert.equal(assertBindAllowed({}, '127.0.0.1'), true);
  assert.equal(assertBindAllowed({ ALLOW_LOCAL_MODE: '1' }, '0.0.0.0'), true);
  assert.equal(assertBindAllowed(AUTH_ENV, '0.0.0.0'), true);
});

test('H2/H3 worker: fail closed, fake Bearer never enqueues, stamped identity only', async () => {
  const noAuth = await worker.fetch(new Request('http://w.test/v1/notes', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'x', body: 'y' }),
  }), {}, {});
  assert.equal(noAuth.status, 503);
  assert.equal((await noAuth.json()).error.code, 'auth_not_configured');

  const queued = [];
  const { ALLOW_LOCAL_MODE: _drop, ...authOnly } = AUTH_ENV;
  const authEnv = { ...authOnly, INGEST_QUEUE: { send: async (m) => queued.push(m) } };
  const fake = await worker.fetch(new Request('http://w.test/v1/ingestions', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fake-token' },
    body: JSON.stringify({ note: 'hi', userId: 'evil', vaultId: 'evil' }),
  }), authEnv, {});
  // Production Worker without Supabase fails closed (503) before enqueue;
  assert.equal(fake.status, 503);
  assert.equal((await fake.json()).error.code, 'supabase_not_configured');
  assert.equal(queued.length, 0, 'fake Bearer must not enqueue');

  const localQueued = [];
  const localEnv = { ALLOW_LOCAL_MODE: '1', INGEST_QUEUE: { send: async (m) => localQueued.push(m) } };
  const ok = await worker.fetch(new Request('http://w.test/v1/ingestions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'hi', userId: 'evil', vaultId: 'evil' }),
  }), localEnv, {});
  assert.equal(ok.status, 202);
  assert.equal(localQueued[0].userId, 'local');
  assert.equal(localQueued[0].vaultId, 'local');
  assert.ok(!('userId' in localQueued[0].payload) && !('vaultId' in localQueued[0].payload), 'client identity stripped');

  let retried = false;
  const unstamped = await worker.queue({ messages: [{
    body: { jobId: 'u1', payload: { note: 'x', userId: 'evil' } },
    ack() { throw new Error('must not ack'); }, retry() { retried = true; },
  }] }, {}, {});
  assert.equal(retried, true);
  assert.equal(unstamped[0].error, 'unstamped_message');
});

test('M6 outbox enqueue on every save path; sync flush receives upserts', async () => {
  const rows = [];
  const outbox = { rows, enqueue: (r) => rows.push(r), pending: () => rows.slice() };
  let flushed = null;
  const vaultSync = { outbox, paused: false, flush: async () => { flushed = rows.slice(); return { committed: flushed.length }; } };
  await withServer({ env: {}, outbox, vaultSync }, async (base) => {
    const note = await (await post(base, '/v1/notes', { title: 'Outbox note', body: 'n' })).json();
    await post(base, '/v1/knowledge', { kind: 'decision', title: 'Outbox decision', body: 'd' });
    await post(base, '/v1/projects', { name: 'Outbox Project', goal: 'g' });
    await post(base, `/v1/knowledge/${note.item.id}/links`, { project: 'outbox-project' });
    await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'save_knowledge', arguments: { title: 'Outbox MCP', body: 'm' } } });
    await post(base, '/v1/ingestions', { note: 'Outbox ingestion note body for extraction.' });
    const contents = rows.map(r => r.content).join('\n');
    for (const title of ['Outbox note', 'Outbox decision', 'Outbox Project', 'Outbox MCP'])
      assert.ok(contents.includes(title), `outbox upsert for ${title}`);
    assert.ok(rows.every(r => r.action === 'upsert' && r.vaultId === 'local' && r.path.endsWith('.md')));
    const sync = await (await post(base, '/v1/vault/sync', {})).json();
    assert.equal(sync.committed, rows.length);
    assert.equal(flushed.length, rows.length);
  });
});

test('H6 quota: plan limit enforced, usage only on ready/commit', async () => {
  const plans = {
    free: { price: 0, itemsPerMonth: 2, mediaMinutes: 1, projects: 3 },
    plus: { price: 4, itemsPerMonth: 120, mediaMinutes: 300, projects: Infinity },
    pro: { price: 9, itemsPerMonth: 400, mediaMinutes: 1200, projects: Infinity },
  };
  await withServer({ env: {}, plans }, async (base) => {
    const link = await (await post(base, '/v1/ingestions', { url: 'https://www.instagram.com/reel/q/', note: 'card' })).json();
    assert.equal(link.ingestion.status, 'needs_input');
    const bad = await (await post(base, '/v1/ingestions', { file: { name: 'x.bin', mimeType: 'application/octet-stream', base64: 'AA==' } })).json();
    assert.equal(bad.ingestion.status, 'failed');
    let usage = await (await fetch(base + '/v1/usage')).json();
    assert.equal(usage.usage.byKind.item || 0, 0, 'needs_input + failed record no usage');

    const media = await post(base, '/v1/ingestions', { file: { name: 'a.mp3', mimeType: 'audio/mpeg', base64: 'AA==', durationSec: 120 } });
    assert.equal(media.status, 429, 'media minutes over plan limit');

    for (const name of ['one.txt', 'two.txt']) {
      const r = await (await post(base, '/v1/ingestions', { file: { name, mimeType: 'text/plain', text: `content of ${name} for extraction` } })).json();
      assert.equal(r.ingestion.status, 'ready');
    }
    usage = await (await fetch(base + '/v1/usage')).json();
    assert.equal(usage.usage.byKind.item, 2);
    const third = await post(base, '/v1/ingestions', { file: { name: 'three.txt', mimeType: 'text/plain', text: 'third item content' } });
    assert.equal(third.status, 429);
    assert.equal((await third.json()).error.code, 'quota_exceeded');
  });
});

test('M1 github webhook repo/installation binding + dedupe after success only', async () => {
  const env = {
    GITHUB_WEBHOOK_SECRET: 'gh-secret', ONE_BRAIN_VAULT_REPO: 'saba/one-brain-vault',
    GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'not-a-key', GITHUB_APP_INSTALLATION_ID: '99',
  };
  await withServer({ env }, async (base) => {
    const send = (payloadObj, delivery, event = 'repository') => {
      const payload = JSON.stringify(payloadObj);
      const sig = 'sha256=' + createHmac('sha256', 'gh-secret').update(payload).digest('hex');
      return post(base, '/v1/webhooks/github', payload, {
        'x-hub-signature-256': sig, 'x-github-event': event, 'x-github-delivery': delivery,
      });
    };
    const wrongRepo = await send({ action: 'publicized', repository: { full_name: 'evil/other', private: false }, installation: { id: 99 } }, 'd-wrong-repo');
    assert.equal(wrongRepo.status, 202);
    assert.equal((await wrongRepo.json()).ignored, 'repo_mismatch');
    const wrongInstall = await send({ action: 'publicized', repository: { full_name: 'saba/one-brain-vault', private: false }, installation: { id: 7 } }, 'd-wrong-install');
    assert.equal(wrongInstall.status, 202);
    assert.equal((await wrongInstall.json()).ignored, 'installation_mismatch');
    let status = await (await fetch(base + '/v1/vault/status')).json();
    assert.notEqual(status.syncState, 'paused', 'mismatched webhooks must not pause sync');

    // Failed reindex (bad App key): 502 and NOT dedupe-marked; redelivery reprocesses.
    const push = { repository: { full_name: 'saba/one-brain-vault', private: true }, installation: { id: 99 }, commits: [] };
    assert.equal((await send(push, 'd-push', 'push')).status, 502);
    const redelivered = await send(push, 'd-push', 'push');
    assert.equal(redelivered.status, 502, 'failed delivery must reprocess, not dedupe');

    const pub = { action: 'publicized', repository: { full_name: 'saba/one-brain-vault', private: false }, installation: { id: 99 } };
    assert.equal((await (await send(pub, 'd-pub')).json()).action, 'sync_paused');
    assert.equal((await (await send(pub, 'd-pub')).json()).deduped, true);
    status = await (await fetch(base + '/v1/vault/status')).json();
    assert.equal(status.syncState, 'paused');
  });
});

test('M3 telegram allowlist required + update_id dedupe', async () => {
  await withServer({ env: { TELEGRAM_WEBHOOK_SECRET: 'tg-secret' } }, async (base) => {
    const res = await post(base, '/v1/capture/telegram',
      { update_id: 1, message: { chat: { id: 123 }, text: 'hello' } },
      { 'x-telegram-bot-api-secret-token': 'tg-secret' });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, 'telegram_not_configured');
  });
  await withServer({ env: { TELEGRAM_WEBHOOK_SECRET: 'tg-secret', TELEGRAM_ALLOWED_CHAT_IDS: '123', TELEGRAM_USER_ID: 'local' } }, async (base, store) => {
    const update = { update_id: 7, message: { chat: { id: 123 }, text: 'https://www.instagram.com/reel/t/ hook' } };
    const headers = { 'x-telegram-bot-api-secret-token': 'tg-secret' };
    assert.equal((await post(base, '/v1/capture/telegram', update, headers)).status, 200);
    const dupe = await (await post(base, '/v1/capture/telegram', update, headers)).json();
    assert.equal(dupe.deduped, true);
    assert.equal(store.list().length, 1, 'redelivered update captured once');
  });
});

test('M9 origin check + 24h session TTL; M11 detail staff-only', async () => {
  await withServer({ env: AUTH_ENV, fetchFn: fakeGitHubFetch() }, async (base) => {
    const { sessionCookie, sessionHeader } = await login(base);
    assert.match(sessionHeader, /Max-Age=86400/);
    const evil = await post(base, '/v1/notes', { title: 'x', body: 'y' }, { cookie: sessionCookie, origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal((await evil.json()).error.code, 'origin_mismatch');
    const good = await post(base, '/v1/notes', { title: 'x', body: 'y' }, { cookie: sessionCookie, origin: 'http://127.0.0.1:8787' });
    assert.equal(good.status, 201);
  });
  await withServer({ env: { ...AUTH_ENV, STAFF_GITHUB_LOGINS: '', SESSION_TTL_SEC: '3600' }, fetchFn: fakeGitHubFetch() }, async (base) => {
    const { sessionCookie, sessionHeader } = await login(base);
    assert.match(sessionHeader, /Max-Age=3600/);
    assert.deepEqual(await (await fetch(base + '/health')).json(), { ok: true });
    assert.equal((await fetch(base + '/v1/health/detail', { headers: { cookie: sessionCookie } })).status, 403);
  });
});

test('L1 tar sanitize, L3 checkout successUrl, L4 MCP notification, L6 generic upstream', async () => {
  const seen = new Set();
  assert.equal(sanitizeTarName('../evil.md', seen), 'evil.md');
  assert.equal(sanitizeTarName('/abs/path.md', seen), 'abs/path.md');
  assert.equal(sanitizeTarName('a/../../b.md', seen), 'a/b.md');
  assert.equal(sanitizeTarName('dup.md', seen), 'dup.md');
  assert.equal(sanitizeTarName('dup.md', seen), 'dup-2.md');
  const tar = buildTar([{ name: '../../escape.md', content: 'x' }]);
  assert.ok(!tar.includes(Buffer.from('../escape')));

  let checkoutCalls = 0;
  const fetchFn = async () => { checkoutCalls++; return { ok: true, status: 200, json: async () => ({ payment_link: 'https://pay.example/x' }) }; };
  await withServer({ env: { PUBLIC_BASE_URL: 'http://127.0.0.1:8787', DODO_API_KEY: 'k' }, fetchFn }, async (base) => {
    const evil = await post(base, '/v1/billing/checkout', { plan: 'plus', successUrl: 'https://evil.example/steal' });
    assert.equal(evil.status, 400);
    assert.equal(checkoutCalls, 0);
    assert.equal((await post(base, '/v1/billing/checkout', { plan: 'plus', successUrl: '/#/usage' })).status, 200);
    assert.equal((await post(base, '/v1/billing/checkout', { plan: 'plus', successUrl: 'http://127.0.0.1:8787/#/usage' })).status, 200);
  });

  await withServer({ env: {} }, async (base, store) => {
    const notif = await post(base, '/mcp', { jsonrpc: '2.0', method: 'tools/call', params: { name: 'save_knowledge', arguments: { title: 'nope', body: 'must not run' } } });
    assert.equal(notif.status, 202);
    assert.equal(await notif.text(), '');
    assert.equal(store.list().length, 0, 'notification tools/call must not execute');
  });

  const logs = [];
  const upstreamFetch = async () => ({ ok: false, status: 500, json: async () => ({ message: 'upstream-detail-xyz' }) });
  await withServer({
    env: {}, fetchFn: upstreamFetch,
    logger: { info: (e, f) => logs.push(JSON.stringify(f)), error: (e, f) => logs.push(JSON.stringify(f)) },
  }, async (base) => {
    const res = await post(base, '/v1/vault/verify', { owner: 'saba', repo: 'one-brain-vault' });
    assert.equal(res.status, 502);
    assert.ok(!(await res.text()).includes('upstream-detail-xyz'), 'upstream detail must not reach client');
    assert.ok(logs.join(' ').includes('upstream-detail-xyz'), 'detail is logged server-side');
  });
});

test('M2 adjustment.created only refunds for refund/chargeback; H4 verifyRepo; H7 supabase row + migration', async () => {
  assert.equal(normaliseBillingEvent({ id: '1', type: 'adjustment.created', data: { action: 'credit' } }).type, 'adjustment.ignored');
  assert.equal(normaliseBillingEvent({ id: '2', type: 'adjustment.created', data: { action: 'refund' } }).type, 'refund');
  assert.equal(normaliseBillingEvent({ id: '3', type: 'adjustment.created', data: { action: 'chargeback' } }).type, 'refund');

  await withServer({ env: { BILLING_WEBHOOK_SECRET: 'billing-secret' } }, async (base) => {
    const send = (obj) => {
      const payload = JSON.stringify(obj);
      return post(base, '/v1/webhooks/billing', payload, dodoHeaders(payload, 'billing-secret', 'msg_' + obj.id));
    };
    await send({ id: 'evt_a', type: 'subscription.active', data: { metadata: { user_id: 'local', plan: 'plus' } } });
    await send({ id: 'evt_b', type: 'adjustment.created', data: { action: 'credit', metadata: { user_id: 'local' } } });
    assert.equal((await (await fetch(base + '/v1/usage')).json()).plan, 'plus', 'credit adjustment must not refund');
    await send({ id: 'evt_c', type: 'adjustment.created', data: { action: 'refund', metadata: { user_id: 'local' } } });
    assert.equal((await (await fetch(base + '/v1/usage')).json()).plan, 'free');
  });

  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-verify-')));
  const handle = createHandler(store, {
    env: { ONE_BRAIN_VAULT_REPO: 'saba/public-vault', GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'x', GITHUB_APP_INSTALLATION_TOKEN: 'tok' },
    fetchFn: fakeGitHubFetch(),
  });
  assert.equal(typeof handle.vaultSync.verifyRepo, 'function', 'handler VaultSync gets verifyRepo');
  await assert.rejects(() => handle.vaultSync.verifyRepo(), (e) => e.code === 'vault_public');
  const workerSync = makeWorkerVaultSync({ ONE_BRAIN_VAULT_REPO: 'saba/one-brain-vault', GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'x' }, null);
  assert.equal(typeof workerSync.verifyRepo, 'function', 'worker VaultSync gets verifyRepo');

  const item = { id: 'i1', kind: 'note', status: 'inbox', title: 'T', body: 'B', source_url: null, platform: null, path: 'notes/i1.md', projects: ['x'], type: 'note', topics: [] };
  assert.equal(supabaseItemRow('local', item), null, 'non-UUID vault never writes through');
  const row = supabaseItemRow('123e4567-e89b-12d3-a456-426614174000', item);
  assert.equal(row.vault_id, '123e4567-e89b-12d3-a456-426614174000');
  assert.ok(!('projects' in row) && !('type' in row), 'only items-table columns');
  const ws = new WorkerStore({ SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k', ONE_BRAIN_VAULT_ID: 'local' });
  assert.match(ws.status().storage, /local-dev/, 'WorkerStore is local-dev only; production is Supabase-durable (updated to new spec)');

  const migration = readFileSync(new URL('../supabase/migrations/20261229000002_search_and_ops.sql', import.meta.url), 'utf8');
  assert.match(migration, /alter table public\.api_tokens add column if not exists vault_id uuid/);
  assert.match(migration, /api_tokens_vault_active_idx/);
});

// ---- fix-round-2 regressions (H6c/M1/M3/M6/telegram owner) ------------------
test('M1 github webhook fails closed when ONE_BRAIN_VAULT_REPO unset', async () => {
  const env = { GITHUB_WEBHOOK_SECRET: 'gh-secret' }; // secret, no vault repo
  await withServer({ env }, async (base) => {
    const send = (payloadObj, event) => {
      const payload = JSON.stringify(payloadObj);
      const sig = 'sha256=' + createHmac('sha256', 'gh-secret').update(payload).digest('hex');
      return post(base, '/v1/webhooks/github', payload, {
        'x-hub-signature-256': sig, 'x-github-event': event, 'x-github-delivery': 'd-norepo-' + event,
      });
    };
    const pub = await send({ action: 'publicized', repository: { full_name: 'any/repo', private: false } }, 'repository');
    assert.equal(pub.status, 503);
    assert.equal((await pub.json()).error.code, 'webhook_not_configured');
    const push = await send({ repository: { full_name: 'any/repo', private: true }, commits: [] }, 'push');
    assert.equal(push.status, 503, 'no reindex without a configured vault repo');
    const status = await (await fetch(base + '/v1/vault/status')).json();
    assert.notEqual(status.syncState, 'paused', 'unconfigured webhook must not change sync state');
  });
});

test('M3 telegram dedupe marks after success; failure redelivery reprocesses; explicit tenant bucket (updated to multi-tenant spec)', async () => {
  const usage = [];
  let attempts = 0;
  const ingestion = {
    submit: async () => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('quota'), { code: 'quota_exceeded' });
      return { id: 'job-tg-1', status: 'ready', itemId: null, error: null };
    },
    getJob: () => null,
  };
  const usageMeter = { record: (userId, row) => usage.push({ userId, ...row }), summary: () => ({ byKind: {}, events: 0, units: 0 }) };
  const env = {
    ...AUTH_ENV, TELEGRAM_WEBHOOK_SECRET: 'tg-secret', TELEGRAM_ALLOWED_CHAT_IDS: '123',
    TELEGRAM_USER_ID: 'telegram-owner', // explicit tenant (required; updated spec)
  };
  await withServer({ env, ingestion, usageMeter, fetchFn: fakeGitHubFetch() }, async (base) => {
    const update = { update_id: 42, message: { chat: { id: 123 }, text: 'telegram note body' } };
    const headers = { 'x-telegram-bot-api-secret-token': 'tg-secret' };
    const first = await post(base, '/v1/capture/telegram', update, headers);
    assert.equal(first.status, 429, 'first delivery fails quota');
    const redelivered = await post(base, '/v1/capture/telegram', update, headers);
    assert.equal(redelivered.status, 200, 'redelivery reprocesses, not deduped');
    assert.equal(attempts, 2);
    const dupe = await (await post(base, '/v1/capture/telegram', update, headers)).json();
    assert.equal(dupe.deduped, true, 'marked after success');
    assert.equal(attempts, 2, 'duplicate does not reprocess');
    assert.deepEqual(usage.map((u) => u.userId), ['telegram-owner'], 'usage bucketed to explicit TELEGRAM_USER_ID tenant');
  });
  // TELEGRAM_OWNER_USER_ID (legacy alias) selects the tenant explicitly.
  const usage2 = [];
  await withServer({
    env: { ...env, TELEGRAM_USER_ID: undefined, TELEGRAM_OWNER_USER_ID: 'billing-user-9' },
    ingestion: { submit: async () => ({ id: 'job-tg-2', status: 'ready', itemId: null }), getJob: () => null },
    usageMeter: { record: (userId, row) => usage2.push({ userId, ...row }), summary: () => ({ byKind: {} }) },
    fetchFn: fakeGitHubFetch(),
  }, async (base) => {
    const res = await post(base, '/v1/capture/telegram',
      { update_id: 43, message: { chat: { id: 123 }, text: 'another note' } },
      { 'x-telegram-bot-api-secret-token': 'tg-secret' });
    assert.equal(res.status, 200);
    assert.deepEqual(usage2.map((u) => u.userId), ['billing-user-9']);
  });
});

test('H6c worker queue: stamped quota enforced, usage recorded on ready only', async () => {
  _resetWorkerSharedForTests();
  try {
    const run = (body) => {
      let acked = false, retried = false;
      return worker.queue({
        messages: [{ body, ack() { acked = true; }, retry() { retried = true; } }],
      }, {}, {}).then((results) => ({ results, acked, retried }));
    };
    const first = await run({
      jobId: 'q-job-1', userId: 'queue-user', vaultId: 'local',
      quotaLimit: 1, mediaMinutesLimit: 30, payload: { note: 'queue note one for extraction' },
    });
    assert.equal(first.results[0].status, 'ready');
    assert.equal(first.results[0].usageRecorded, true);
    assert.equal(first.acked, true);
    assert.equal(sharedUsageMeter.summary('queue-user').byKind.item, 1);

    const over = await run({
      jobId: 'q-job-2', userId: 'queue-user', vaultId: 'local',
      quotaLimit: 1, mediaMinutesLimit: 30, payload: { note: 'queue note two over quota' },
    });
    assert.equal(over.results[0].status, 'failed');
    assert.equal(over.results[0].error, 'quota_exceeded');
    assert.equal(over.acked, true, 'quota failure acks (terminal this month), no DLQ retry loop');
    assert.equal(over.retried, false);
    assert.equal(sharedUsageMeter.summary('queue-user').byKind.item, 1, 'no usage for quota failure');

    const zero = await run({
      jobId: 'q-job-3', userId: 'zero-user', vaultId: 'local',
      quotaLimit: 0, mediaMinutesLimit: 0, payload: { note: 'never processed' },
    });
    assert.equal(zero.results[0].error, 'quota_exceeded');
    assert.equal(sharedUsageMeter.summary('zero-user').events, 0);

    const card = await run({
      jobId: 'q-job-4', userId: 'zero-user', vaultId: 'local',
      quotaLimit: 0, payload: { url: 'https://www.instagram.com/reel/q/', note: 'card' },
    });
    assert.equal(card.results[0].status, 'needs_input');
    assert.equal(card.results[0].usageRecorded, false, 'link cards record no usage');
  } finally { _resetWorkerSharedForTests(); }
});

test('M6 worker scheduled drains the same shared outbox the handler enqueues into', async () => {
  _resetWorkerSharedForTests();
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push([method, String(url), opts.body ? JSON.parse(opts.body) : null]);
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    const u = String(url);
    if (/\/repos\/saba\/one-brain-vault$/.test(u)) return json({ private: true, permissions: { push: true } });
    if (u.includes('/git/ref/heads/')) return json({ object: { sha: 'head1' } });
    if (u.includes('/git/commits/head1')) return json({ tree: { sha: 'tree0' } });
    if (u.endsWith('/git/blobs')) return json({ sha: 'blob1' }, 201);
    if (u.endsWith('/git/trees')) return json({ sha: 'tree1' }, 201);
    if (u.endsWith('/git/commits')) return json({ sha: 'commit1' }, 201);
    if (u.includes('/git/refs/heads/')) return json({ object: { sha: 'commit1' } });
    return json({ message: 'not mocked: ' + u }, 404);
  };
  try {
    const env = {
      ALLOW_LOCAL_MODE: '1', ONE_BRAIN_VAULT_REPO: 'saba/one-brain-vault',
      GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'not-a-key',
      GITHUB_APP_INSTALLATION_ID: '99', GITHUB_APP_INSTALLATION_TOKEN: 'tok',
    };
    const saved = await worker.fetch(new Request('http://worker.test/v1/notes', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Scheduled drain note', body: 'drain me' }),
    }), env, {});
    assert.equal(saved.status, 201);
    assert.equal(sharedOutbox.pending('local').length, 1, 'handler enqueued into shared outbox');

    const out = await worker.scheduled({ cron: '30 2 * * *' }, env, {});
    assert.equal(out.sync.committed, 1, 'scheduled flush committed the handler row');
    assert.equal(sharedOutbox.pending('local').length, 0, 'shared outbox drained');
    const blob = calls.find(([m, u]) => m === 'POST' && u.endsWith('/git/blobs'));
    assert.ok(Buffer.from(blob[2].content, 'base64').toString('utf8').includes('Scheduled drain note'));
    assert.ok(calls.some(([m, u]) => m === 'GET' && /\/repos\/saba\/one-brain-vault$/.test(u)),
      'flush re-verified repo private');
  } finally {
    globalThis.fetch = realFetch;
    _resetWorkerSharedForTests();
  }
});

test('M6 file outbox drains on API sync; sync interval timer flushes when configured', async () => {
  const rows = [];
  const outbox = {
    rows,
    enqueue: (r) => rows.push(r),
    pending: (vaultId) => rows.filter((r) => !vaultId || r.vaultId === vaultId),
  };
  let flushed = null;
  const vaultSync = { outbox, paused: false, flush: async () => { flushed = rows.slice(); return { committed: flushed.length }; } };
  await withServer({ env: {}, outbox, vaultSync }, async (base, store) => {
    // Simulate a CLI/MCP-stdio save waiting in the file outbox.
    writeFileSync(join(store.root, '.onebrain-outbox.jsonl'),
      JSON.stringify({ vaultId: 'local', path: 'knowledge/cli-note.md', action: 'upsert', content: '# CLI note' }) + '\n');
    const status = await (await fetch(base + '/v1/vault/status')).json();
    assert.equal(status.pendingOutbox, 1, 'file-outbox rows count as pending');
    const sync = await (await post(base, '/v1/vault/sync', {})).json();
    assert.equal(sync.fileOutboxDrained, 1);
    assert.equal(sync.committed, 1);
    assert.equal(flushed[0].path, 'knowledge/cli-note.md');
    assert.equal(existsSync(join(store.root, '.onebrain-outbox.jsonl')), false, 'file consumed');
  });

  let flushes = 0;
  const handle = { vaultSync: {}, vaultId: 'local', flushVaultSync: async () => { flushes++; } };
  assert.equal(startSyncInterval(handle, {}), null, 'no env: manual sync only');
  assert.equal(startSyncInterval({ vaultSync: null }, { ONE_BRAIN_SYNC_INTERVAL_SEC: '5' }), null,
    'no sync configured: no timer');
  const timer = startSyncInterval(handle, { ONE_BRAIN_SYNC_INTERVAL_SEC: '0.02' });
  assert.ok(timer);
  await new Promise((r) => setTimeout(r, 90));
  clearInterval(timer);
  assert.ok(flushes >= 2, `interval flushed repeatedly (${flushes})`);
});

test('M6 CLI save + MCP stdio save append to file outbox', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'ob-cli-outbox-'));
  const cwd = new URL('..', import.meta.url).pathname;
  const env = { ...process.env, ONE_BRAIN_VAULT: vault };
  const out = execFileSync('node', ['apps/cli/src/cli.mjs', 'save', '--title', 'CLI outbox note', '--body', 'queued'],
    { cwd, env, encoding: 'utf8' });
  assert.match(out, /"syncOutbox": "queued"/);
  const file = join(vault, '.onebrain-outbox.jsonl');
  assert.ok(existsSync(file));
  assert.match(readFileSync(file, 'utf8'), /CLI outbox note/);

  const proc = spawn('node', ['apps/mcp/src/server.mjs'], { cwd, env });
  try {
    const reply = await new Promise((resolve, reject) => {
      let buf = '';
      proc.stdout.on('data', (d) => { buf += d; if (buf.includes('\n')) resolve(buf); });
      proc.on('error', reject);
      proc.stdin.write(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'save_knowledge', arguments: { title: 'MCP outbox note', body: 'queued too' } },
      }) + '\n');
    });
    assert.match(reply, /MCP outbox note/);
  } finally { proc.kill(); }
  assert.match(readFileSync(file, 'utf8'), /MCP outbox note/);
});

// Reviewer-fix regressions: per-user vault sync, durable outbox/queue,
// migration correctness, pagination, fail-closed edges, low fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createHmac } from 'node:crypto';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { connectGitHubVault } from '../packages/core/src/github-connect.mjs';
import { verifySupabaseJwt } from '../packages/core/src/supabase-auth.mjs';
import { graphToSvg, graphToMermaid } from '../packages/core/src/graph.mjs';
import { userDirName } from '../packages/core/src/tenant.mjs';
import worker from '../apps/worker/src/worker.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const A = { 'x-one-brain-dev-user': 'alice' };
const B = { 'x-one-brain-dev-user': 'bob' };
const call = (h, method, url, headers = {}, body) =>
  h({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
const json = (r) => JSON.parse(r.body);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

// Fake GitHub: installation tokens are `inst-<id>`; records every repo call.
function fakeGitHub(calls = []) {
  return async (url, opts = {}) => {
    const u = String(url); const method = opts.method || 'GET';
    calls.push({ u, method, auth: opts.headers?.authorization || null, body: opts.body });
    const j = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });
    let m = u.match(/\/app\/installations\/(\d+)\/access_tokens/);
    if (m) return j({ token: `inst-${m[1]}` }, 201);
    if (u.includes('/installation/repositories')) {
      const id = String(opts.headers?.authorization || '').replace('Bearer inst-', '');
      const owner = id === '7' ? 'alice' : id === '8' ? 'bob' : id === '99' ? 'operator' : 'nobody';
      return j({ total_count: 1, repositories: [{ id: 1, name: 'one-brain-vault', full_name: `${owner}/one-brain-vault`, private: true, owner: { login: owner } }] });
    }
    m = u.match(/api\.github\.com\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
    if (m) {
      const [, owner, repo, rest = ''] = m;
      if (!rest) return j({ full_name: `${owner}/${repo}`, private: !repo.includes('public'), default_branch: 'main', permissions: { push: true } });
      if (rest.startsWith('/git/ref/heads/')) return j({ object: { sha: 'head1' } });
      if (rest.startsWith('/git/commits/head1')) return j({ tree: { sha: 'tree0' } });
      if (rest === '/git/blobs' && method === 'POST') return j({ sha: 'blob1' }, 201);
      if (rest === '/git/trees' && method === 'POST') return j({ sha: 'tree1' }, 201);
      if (rest === '/git/commits' && method === 'POST') return j({ sha: 'commit1' }, 201);
      if (rest.startsWith('/git/refs/heads/')) return j({ object: { sha: 'commit1' } });
      if (rest.startsWith('/git/trees/')) return j({ tree: [{ type: 'blob', path: 'notes/from-repo.md', sha: 'b1', url: `https://api.github.com/repos/${owner}/${repo}/git/blobs/b1` }] });
      if (rest.startsWith('/git/blobs/')) {
        const md = `---\nid: repo-item-${owner}\nkind: note\ntitle: From ${owner} repo\nstatus: ready\n---\nrepo body ${owner}\n`;
        return j({ encoding: 'base64', content: Buffer.from(md).toString('base64') });
      }
    }
    return j({ message: 'not mocked ' + u }, 404);
  };
}
function setup({ env = {}, ghCalls = [] } = {}) {
  const fake = fakeSupabase();
  const gh = fakeGitHub(ghCalls);
  const fetchFn = async (url, opts) => String(url).includes('/rest/v1/') ? fake.fetchFn(url, opts) : gh(url, opts);
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const fullEnv = {
    GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: PEM,
    ONE_BRAIN_VAULT_REPO: 'operator/one-brain-vault', GITHUB_APP_INSTALLATION_ID: '99',
    ...env,
  };
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-rf-')));
  const handle = createHandler(store, { env: fullEnv, fetchFn, backend });
  return { fake, backend, handle, fetchFn, env: fullEnv, ghCalls };
}
async function mapBoth(backend) {
  await backend.setVaultMapping('alice', { owner: 'alice', repo: 'one-brain-vault', fullName: 'alice/one-brain-vault', installationId: 7, private: true });
  await backend.setVaultMapping('bob', { owner: 'bob', repo: 'one-brain-vault', fullName: 'bob/one-brain-vault', installationId: 8, private: true });
}

test('H1: A save+sync commits only to A repo with A installation; never B/operator', async () => {
  const ghCalls = [];
  const { backend, handle } = setup({ ghCalls });
  await mapBoth(backend);
  await call(handle, 'POST', '/v1/notes', A, { title: 'Alice note', body: 'alice body' });
  const sync = json(await call(handle, 'POST', '/v1/vault/sync', A, {}));
  assert.equal(sync.committed, 1, JSON.stringify(sync));
  const repoCalls = ghCalls.filter(c => c.u.includes('/repos/'));
  assert.ok(repoCalls.length > 0);
  assert.ok(repoCalls.every(c => c.u.includes('/repos/alice/one-brain-vault')), JSON.stringify(repoCalls));
  assert.ok(repoCalls.every(c => c.auth === 'Bearer inst-7'), JSON.stringify(repoCalls));
  assert.ok(ghCalls.some(c => c.u.includes('/app/installations/7/access_tokens')));
  assert.ok(!ghCalls.some(c => c.u.includes('operator') || c.u.includes('/repos/bob/')));
  // B sync with nothing pending commits nothing to anyone
  ghCalls.length = 0;
  const syncB = json(await call(handle, 'POST', '/v1/vault/sync', B, {}));
  assert.equal(syncB.committed || 0, 0);
  assert.ok(!ghCalls.some(c => c.method === 'POST' && c.u.includes('/git/blobs')));
});

test('H1: verify unowned repo/installation refused, mapping unchanged; own verify ok', async () => {
  const { backend, handle } = setup();
  await mapBoth(backend);
  const bad = await call(handle, 'POST', '/v1/vault/verify', A, { fullName: 'bob/one-brain-vault', installationId: 8 });
  assert.equal(bad.status, 403, bad.body);
  assert.equal(json(bad).error.code, 'vault_not_owned');
  assert.equal((await backend.getVaultMapping('alice')).fullName, 'alice/one-brain-vault');
  const bad2 = await call(handle, 'POST', '/v1/vault/verify', A, { fullName: 'alice/one-brain-vault', installationId: 8 });
  assert.equal(bad2.status, 403, bad2.body);
  const ok = await call(handle, 'POST', '/v1/vault/verify', A, { fullName: 'alice/one-brain-vault', installationId: 7 });
  assert.equal(ok.status, 200, ok.body);
});

test('H1: rebuild reads only caller mapped repo with caller installation', async () => {
  const ghCalls = [];
  const { backend, handle } = setup({ ghCalls });
  await mapBoth(backend);
  const r = json(await call(handle, 'POST', '/v1/vault/rebuild', A, {}));
  assert.equal(r.mode, 'github', JSON.stringify(r));
  assert.ok(ghCalls.every(c => !c.u.includes('operator') && !c.u.includes('/repos/bob/')), JSON.stringify(ghCalls));
  assert.ok(ghCalls.filter(c => c.u.includes('/repos/')).every(c => c.auth === 'Bearer inst-7'));
  const got = json(await call(handle, 'GET', '/v1/knowledge/repo-item-alice', A));
  assert.match(got.item.body, /repo body alice/);
  assert.equal((await call(handle, 'GET', '/v1/knowledge/repo-item-alice', B)).status, 404);
});

test('H4: durable outbox pending counts, restart flush commits + acks', async () => {
  const ghCalls = [];
  const s1 = setup({ ghCalls });
  await mapBoth(s1.backend);
  await call(s1.handle, 'POST', '/v1/notes', A, { title: 'Restart note', body: 'durable pending' });
  assert.equal((await s1.backend.pendingOutbox('alice')).length, 1);
  // Restart: new backend + handler over same fake Supabase
  const backend2 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: s1.fetchFn });
  const store2 = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-rf2-')));
  const h2 = createHandler(store2, { env: s1.env, fetchFn: s1.fetchFn, backend: backend2 });
  const status = json(await call(h2, 'GET', '/v1/vault/status', A));
  assert.equal(status.pendingOutbox, 1, 'durable pending included after restart');
  const sync = json(await call(h2, 'POST', '/v1/vault/sync', A, {}));
  assert.equal(sync.committed, 1, JSON.stringify(sync));
  assert.equal((await backend2.pendingOutbox('alice')).length, 0, 'acked after commit');
  assert.equal(json(await call(h2, 'GET', '/v1/vault/status', A)).pendingOutbox, 0);
});

test('H2: migration 3 non-partial unique indexes, policies dropped before type change, text-safe policies all tenant tables', () => {
  const sql = readFileSync(new URL('../supabase/migrations/20261229000003_multi_tenant_durable.sql', import.meta.url), 'utf8');
  assert.ok(!/create unique index[^;]*\(user_id, record_id\)\s*where/i.test(sql), 'no partial (user_id,record_id) unique index');
  for (const t of ['item_links', 'api_tokens', 'usage_events', 'outbox', 'audit_log'])
    assert.match(sql, new RegExp(`create unique index if not exists \\w+\\s+on public\\.${t}\\(user_id, record_id\\);`), t);
  const dropPol = sql.search(/drop policy/i);
  const alterType = sql.search(/alter table public\.api_tokens alter column user_id type text/i);
  assert.ok(dropPol >= 0 && dropPol < alterType, 'policies dropped before user_id type change');
  for (const t of ['app_users', 'vault_mappings', 'tenant_items', 'tenant_projects', 'ingestion_jobs',
    'billing_events', 'entitlements', 'webhook_dedupe', 'item_links', 'api_tokens', 'usage_events', 'outbox', 'audit_log'])
    assert.ok(sql.includes(`'${t}'`), `tenant table ${t} in policy loop`);
  assert.match(sql, /user_id = auth\.uid\(\)::text/);
});

test('H2/M: fake-supabase enforces limit/offset/order + full_name unique; pagination beyond 1000', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  // seed 1005 items + usage directly (rows as PostgREST would return)
  const items = [], usage = [];
  for (let i = 0; i < 1005; i++) {
    items.push({ user_id: 'alice', record_id: `i${i}`, data: { id: `i${i}`, kind: 'note', title: `t${i}`, status: 'ready', captured_at: '2026-12-01T00:00:00Z' } });
    usage.push({ user_id: 'alice', record_id: `u${i}`, data: { userId: 'alice', kind: 'item', units: 1, at: new Date().toISOString() } });
  }
  fake.tables.set('tenant_items', items);
  fake.tables.set('usage_events', usage);
  assert.equal((await backend.listItems('alice')).length, 1005);
  assert.equal((await backend.usageSummary('alice')).units, 1005);
  assert.equal((await backend.aggregateCounts()).items, 1005);
  // full_name unique
  await backend.setVaultMapping('alice', { fullName: 'alice/one-brain-vault', installationId: 7 });
  await assert.rejects(() => backend.setVaultMapping('bob', { fullName: 'alice/one-brain-vault', installationId: 8 }),
    (e) => e.code === 'duplicate' || e.status === 409);
  // fake limit/offset/order
  const page = await (await fake.fetchFn('https://x.supabase.co/rest/v1/tenant_items?user_id=eq.alice&select=*&limit=2&offset=2')).json();
  assert.deepEqual(page.map(r => r.record_id), ['i2', 'i3']);
});

test('M: webhook mapping requires full_name AND installation agree', async () => {
  const { backend, handle } = setup({ env: { GITHUB_WEBHOOK_SECRET: 'whsec' } });
  await mapBoth(backend);
  const send = async (payloadObj, delivery) => {
    const payload = JSON.stringify(payloadObj);
    const sig = 'sha256=' + createHmac('sha256', 'whsec').update(payload).digest('hex');
    return handle({
      method: 'POST', url: '/v1/webhooks/github',
      headers: { 'x-hub-signature-256': sig, 'x-github-event': 'repository', 'x-github-delivery': delivery },
      bodyText: payload,
    });
  };
  // alice repo + bob installation: must not resolve to either tenant
  const mismatch = json(await send({ action: 'publicized', repository: { full_name: 'alice/one-brain-vault', private: false }, installation: { id: 8 } }, 'd-mismatch'));
  assert.equal(mismatch.ignored, 'repo_mismatch', JSON.stringify(mismatch));
  const statusA = json(await call(handle, 'GET', '/v1/vault/status', A));
  assert.notEqual(statusA.syncState, 'paused');
  const agree = json(await send({ action: 'publicized', repository: { full_name: 'alice/one-brain-vault', private: false }, installation: { id: 7 } }, 'd-agree'));
  assert.equal(agree.action, 'sync_paused');
  assert.equal(json(await call(handle, 'GET', '/v1/vault/status', A)).syncState, 'paused');
  assert.notEqual(json(await call(handle, 'GET', '/v1/vault/status', B)).syncState, 'paused');
});

test('M: entire collect staff-only; telegram without TELEGRAM_USER_ID fails closed', async () => {
  const { handle } = setup({ env: { ONE_BRAIN_ENTIRE_REPOS: '/tmp' } });
  assert.equal((await call(handle, 'POST', '/v1/collect/entire', A, { repoPath: '/tmp' })).status, 403);
  const staff = await call(handle, 'POST', '/v1/collect/entire', {}, { repoPath: '/tmp' });
  assert.notEqual(json(staff).error?.code, 'forbidden');
  const tg = setup({ env: { TELEGRAM_WEBHOOK_SECRET: 'tg', TELEGRAM_ALLOWED_CHAT_IDS: '123' } });
  const res = await tg.handle({
    method: 'POST', url: '/v1/capture/telegram',
    headers: { 'x-telegram-bot-api-secret-token': 'tg' },
    bodyText: JSON.stringify({ update_id: 1, message: { chat: { id: 123 }, text: 'hi' } }),
  });
  assert.equal(res.status, 503, res.body);
  assert.equal(json(res).error.code, 'telegram_not_configured');
});

test('M: account deletion removes billing_events + audit_log, no post-delete audit row for user', async () => {
  const { fake, backend, handle } = setup();
  await call(handle, 'POST', '/v1/notes', A, { title: 'bye', body: 'x' });
  await backend.applyBillingEvent({ id: 'evt-del', type: 'subscription.active', userId: 'alice', plan: 'plus' });
  await backend.recordAudit('alice', 'test.before', 'x');
  const del = json(await call(handle, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' }));
  assert.equal(del.ok, true);
  for (const t of ['billing_events', 'audit_log', 'tenant_items'])
    assert.equal((fake.tables.get(t) || []).filter(r => r.user_id === 'alice').length, 0, t);
  // app_users is retained ONLY as a deletion tombstone (migration 5):
  // deleted_at + generation, no email/provider PII.
  const tomb = (fake.tables.get('app_users') || []).filter(r => r.user_id === 'alice');
  assert.equal(tomb.length, 1, 'one tombstone row retained');
  assert.ok(tomb[0].deleted_at, 'tombstone deleted_at set');
  assert.ok(Number(tomb[0].generation) >= 1, 'tombstone generation kept');
  assert.equal(tomb[0].email ?? null, null, 'tombstone email cleared');
  assert.equal(tomb[0].provider ?? null, null, 'tombstone provider cleared');
});

test('M: usage idempotent per job + restart-safe quota summary', async () => {
  const { backend, fetchFn } = setup();
  await backend.recordUsage('alice', { kind: 'item', units: 1, jobId: 'job-1' });
  const dup = await backend.recordUsage('alice', { kind: 'item', units: 1, jobId: 'job-1' });
  assert.equal(dup.duplicate, true);
  const backend2 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  assert.equal((await backend2.usageSummary('alice')).byKind.item, 1);
});

test('M: flushPersistence structured error + per-request isolation', async () => {
  const fake = fakeSupabase();
  const orig = fake.fetchFn;
  const fetchFn = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('tenant_items') && body?.user_id === 'alice') {
      await new Promise(r => setTimeout(r, 60));
      return { ok: false, status: 500, json: async () => ({ message: 'db down' }) };
    }
    return orig(url, opts);
  };
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-rf3-')));
  const handle = createHandler(store, { env: {}, backend });
  const order = [];
  const pA = call(handle, 'POST', '/v1/notes', A, { title: 'alice fails', body: 'x' }).then(r => { order.push('alice'); return r; });
  const pB = call(handle, 'POST', '/v1/notes', B, { title: 'bob ok', body: 'y' }).then(r => { order.push('bob'); return r; });
  const [rA, rB] = await Promise.all([pA, pB]);
  assert.equal(rB.status, 201, rB.body);
  assert.equal(rA.status, 500, rA.body);
  assert.equal(json(rA).error.code, 'persistence_failed');
  assert.equal(order[0], 'bob', 'bob not blocked by alice pending write');
});

test('M: auth configured without Supabase fails closed unless ALLOW_LOCAL_MODE=1', async () => {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-rf4-')));
  const env = { GITHUB_OAUTH_CLIENT_ID: 'cid', GITHUB_OAUTH_CLIENT_SECRET: 'sec', SESSION_SECRET: 's' };
  const h = createHandler(store, { env, backend: null });
  const res = await call(h, 'GET', '/v1/projects', {});
  assert.equal(res.status, 503);
  assert.equal(json(res).error.code, 'supabase_not_configured');
  const h2 = createHandler(new VaultStore(mkdtempSync(join(tmpdir(), 'ob-rf5-'))),
    { env: { ...env, ALLOW_LOCAL_MODE: '1' }, backend: null });
  assert.equal((await call(h2, 'GET', '/auth/github')).status, 302);
});

test('M: connect pagination per_page=100 + prefer personal installation', async () => {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    const u = String(url); calls.push(u);
    const j = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });
    if (u.includes('api.github.com/user?') || u.endsWith('api.github.com/user')) return j({ id: 42, login: 'alice' });
    if (u.includes('/user/installations/')) return j({ total_count: 1, repositories: [{ id: 1, name: 'one-brain-vault', full_name: 'alice/one-brain-vault', private: true, owner: { login: 'alice' } }] });
    if (u.includes('/user/installations')) return j({
      total_count: 2,
      installations: [
        { id: 50, account: { login: 'some-org', type: 'Organization' } },
        { id: 7, account: { login: 'alice', type: 'User' } },
      ],
    });
    return j({ message: 'not mocked ' + u }, 404);
  };
  const result = await connectGitHubVault({ fetchFn, userToken: 't' });
  assert.equal(result.ok, true);
  assert.equal(result.vault.installationId, 7, 'personal installation preferred over org');
  assert.ok(calls.some(u => u.includes('per_page=100')), JSON.stringify(calls));
});

test('L: JWT aud required when configured, nbf + kid strict', async () => {
  const { generateKeyPairSync: gkp, createSign } = await import('node:crypto');
  const { publicKey, privateKey: pk } = gkp('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims, kid = 'k1') => {
    const data = `${b64({ alg: 'RS256', typ: 'JWT', kid })}.${b64(claims)}`;
    const s = createSign('RSA-SHA256'); s.update(data);
    return `${data}.${s.sign(pk).toString('base64url')}`;
  };
  const now = Math.floor(Date.now() / 1000);
  const base = { sub: 'u1', iss: 'https://x.supabase.co/auth/v1', exp: now + 3600 };
  const opts = { supabaseUrl: 'https://x.supabase.co', jwks: [jwk] };
  await assert.rejects(() => verifySupabaseJwt(sign(base), opts), (e) => e.code === 'invalid_jwt', 'aud required');
  await assert.rejects(() => verifySupabaseJwt(sign({ ...base, aud: 'authenticated', nbf: now + 3600 }), opts),
    (e) => e.code === 'invalid_jwt', 'nbf future refused');
  await assert.rejects(() => verifySupabaseJwt(sign({ ...base, aud: 'authenticated' }, 'wrong-kid'), opts),
    (e) => e.code === 'invalid_jwt', 'kid mismatch refused, no keys[0] fallback');
  const ok = await verifySupabaseJwt(sign({ ...base, aud: 'authenticated' }), opts);
  assert.equal(ok.sub, 'u1');
});

test('L: SVG strips XML-invalid chars; Mermaid unique ids; userDirName collision-proof', () => {
  const svg = graphToSvg({ nodes: [{ id: 'a', kind: 'note', label: 'bad\u0001\u000bchar\ufffe' }], edges: [] });
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(svg), 'no XML-invalid chars');
  assert.match(svg, /badchar/);
  const mmd = graphToMermaid({
    nodes: [{ id: 'a-b', label: 'one' }, { id: 'a_b', label: 'two' }],
    edges: [{ from: 'a-b', to: 'a_b', relation: 'related_to' }],
  });
  const ids = [...mmd.matchAll(/^\s{2}(\S+)\[/gm)].map(m => m[1]);
  assert.equal(new Set(ids).size, 2, `unique mermaid ids: ${ids}`);
  assert.notEqual(userDirName('a/b'), userDirName('a_b'));
  assert.notEqual(userDirName('alice@example.com'), userDirName('alice_example.com'));
});

test('H3: worker queue durable job+usage, GET finds queued, flush before ack; scheduled per-user', async () => {
  const fake = fakeSupabase();
  const ghCalls = [];
  const gh = fakeGitHub(ghCalls);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => String(url).includes('/rest/v1/') ? fake.fetchFn(url, opts) : gh(url, opts);
  try {
    const queued = [];
    const env = {
      ALLOW_LOCAL_MODE: '1',
      SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's',
      GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: PEM,
      ONE_BRAIN_VAULT_REPO: 'operator/one-brain-vault', GITHUB_APP_INSTALLATION_ID: '99',
      INGEST_QUEUE: { send: async (m) => queued.push(m) },
    };
    const backend = new SupabaseTenantBackend({ url: env.SUPABASE_URL, serviceKey: 's', fetchFn: globalThis.fetch });
    await backend.setVaultMapping('local', { owner: 'operator', repo: 'one-brain-vault', fullName: 'operator/one-brain-vault', installationId: 99, private: true });
    const post = await worker.fetch(new Request('http://w.test/v1/ingestions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'queued durable note for extraction' }),
    }), env, {});
    assert.equal(post.status, 202, await post.clone().text());
    const jobId = (await post.json()).ingestion.id;
    const got = await worker.fetch(new Request(`http://w.test/v1/ingestions/${jobId}`), env, {});
    assert.equal(got.status, 200, 'GET finds queued job');
    assert.equal((await got.json()).ingestion.status, 'queued');

    let acked = false;
    const results = await worker.queue({
      messages: [{ body: queued[0], ack() { acked = true; }, retry() { throw new Error('must not retry'); } }],
    }, env, {});
    assert.equal(results[0].status, 'ready', JSON.stringify(results));
    assert.equal(acked, true);
    const job = await backend.getJob('local', jobId);
    assert.equal(job.status, 'ready', 'final job saved via backend under queue id');
    assert.equal((await backend.usageSummary('local')).byKind.item, 1, 'usage durable');
    // redelivery: idempotent, no double usage
    await worker.queue({ messages: [{ body: queued[0], ack() {}, retry() {} }] }, env, {});
    assert.equal((await backend.usageSummary('local')).byKind.item, 1);

    // scheduled sync/reconcile per-user via mappings (operator=local here)
    ghCalls.length = 0;
    const out = await worker.scheduled({ cron: '30 2 * * *' }, env, {});
    assert.ok(out.sync, JSON.stringify(out));
    assert.ok(!ghCalls.some(c => c.u.includes('/repos/alice/') || c.u.includes('/repos/bob/')));
  } finally { globalThis.fetch = realFetch; }
});

test('M/L: staff-by-email requires email_verified; Secure cookie on https; /v1/config booleans', async () => {
  const { signSession } = await import('../packages/core/src/auth.mjs');
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-rf6-')));
  const env = {
    GITHUB_OAUTH_CLIENT_ID: 'cid', GITHUB_OAUTH_CLIENT_SECRET: 'sec',
    SESSION_SECRET: 'sess', ALLOW_LOCAL_MODE: '1', STAFF_EMAILS: 'boss@example.com',
  };
  const handle = createHandler(store, { env, backend: null });
  const cookieFor = (verified) => 'one_brain_session=' + signSession(
    { sub: 'u-boss', email: 'boss@example.com', email_verified: verified, login: null }, 'sess');
  assert.equal((await call(handle, 'GET', '/v1/admin/overview', { cookie: cookieFor(false) })).status, 403,
    'unverified staff email refused');
  assert.equal((await call(handle, 'GET', '/v1/admin/overview', { cookie: cookieFor(true) })).status, 200,
    'verified staff email allowed');
  const start = await call(handle, 'GET', '/auth/github', { 'x-forwarded-proto': 'https' });
  assert.match([].concat(start.headers['set-cookie']).join(' '), /Secure/, 'Secure cookie on https request');
  const cfg = json(await call(handle, 'GET', '/v1/config'));
  assert.deepEqual(
    { googleAuth: cfg.googleAuth, githubAuth: cfg.githubAuth },
    { googleAuth: false, githubAuth: true });
});

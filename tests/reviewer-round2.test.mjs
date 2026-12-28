// Reviewer round-2 regressions: per-user outbox suppression, deletion
// resurrection, ordered pagination + outbox version order, email_verified
// source, and the low fixes (scoped flush, verify scan cap, case handling,
// webhook without installation.id, Node sync interval per mapping).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createHmac } from 'node:crypto';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { startSyncInterval, runSyncIntervalOnce } from '../apps/api/src/server.mjs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { connectGitHubVault } from '../packages/core/src/github-connect.mjs';
import { userFromSupabaseClaims } from '../packages/core/src/supabase-auth.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const A = { 'x-one-brain-dev-user': 'alice' };
const B = { 'x-one-brain-dev-user': 'bob' };
const call = (h, method, url, headers = {}, body) =>
  h({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
const json = (r) => JSON.parse(r.body);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const j = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });

// Fake GitHub; `override(url, opts)` may return a response to intercept.
function fakeGitHub(calls = [], override = null) {
  return async (url, opts = {}) => {
    const u = String(url); const method = opts.method || 'GET';
    calls.push({ u, method, auth: opts.headers?.authorization || null, body: opts.body });
    if (override) { const r = await override(u, opts); if (r) return r; }
    let m = u.match(/\/app\/installations\/(\d+)\/access_tokens/);
    if (m) return j({ token: `inst-${m[1]}` }, 201);
    if (u.includes('/installation/repositories')) {
      const id = String(opts.headers?.authorization || '').replace('Bearer inst-', '');
      const owner = id === '7' ? 'alice' : id === '8' ? 'bob' : 'nobody';
      return j({ total_count: 1, repositories: [{ id: 1, name: 'one-brain-vault', full_name: `${owner}/one-brain-vault`, private: true, owner: { login: owner } }] });
    }
    m = u.match(/api\.github\.com\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
    if (m) {
      const [, owner, repo, rest = ''] = m;
      if (!rest) return j({ full_name: `${owner}/${repo}`, private: true, default_branch: 'main', permissions: { push: true } });
      if (rest.startsWith('/contents/')) {
        const md = `---\nid: hook-item-${owner}\nkind: note\ntitle: Hook ${owner}\nstatus: ready\n---\nhook body\n`;
        return j({ encoding: 'base64', content: Buffer.from(md).toString('base64') });
      }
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
function setup({ env = {}, ghCalls = [], override = null } = {}) {
  const fake = fakeSupabase();
  const gh = fakeGitHub(ghCalls, override);
  const fetchFn = async (url, opts) => String(url).includes('/rest/v1/') ? fake.fetchFn(url, opts) : gh(url, opts);
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const fullEnv = {
    GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: PEM,
    ONE_BRAIN_VAULT_REPO: 'operator/one-brain-vault', GITHUB_APP_INSTALLATION_ID: '99',
    ...env,
  };
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-r2-')));
  const handle = createHandler(store, { env: fullEnv, fetchFn, backend });
  return { fake, backend, handle, fetchFn, env: fullEnv, ghCalls };
}
async function mapBoth(backend) {
  await backend.setVaultMapping('alice', { owner: 'alice', repo: 'one-brain-vault', fullName: 'alice/one-brain-vault', installationId: 7, private: true });
  await backend.setVaultMapping('bob', { owner: 'bob', repo: 'one-brain-vault', fullName: 'bob/one-brain-vault', installationId: 8, private: true });
}

test('M1: Alice rebuild gated mid-fetch does not suppress Bob save outbox', async () => {
  let releaseBlob; let blobStarted;
  const gate = new Promise(r => { releaseBlob = r; });
  const started = new Promise(r => { blobStarted = r; });
  const { backend, handle } = setup({
    override: async (u) => {
      if (u.includes('/repos/alice/') && u.includes('/git/blobs/')) {
        blobStarted();
        await gate; // Alice rebuild held mid-fetch, suppression active
      }
      return null;
    },
  });
  await mapBoth(backend);
  const rebuildP = call(handle, 'POST', '/v1/vault/rebuild', A, {});
  await started;
  const bobSave = await call(handle, 'POST', '/v1/notes', B, { title: 'Bob during rebuild', body: 'bob body' });
  assert.equal(bobSave.status, 201, bobSave.body);
  assert.equal((await backend.pendingOutbox('bob')).length, 1,
    'Bob save must enqueue its outbox row while Alice rebuild is in flight');
  releaseBlob();
  const rebuild = await rebuildP;
  assert.equal(rebuild.status, 200, rebuild.body);
  assert.equal(json(rebuild).mode, 'github');
  assert.equal((await backend.pendingOutbox('alice')).length, 0,
    'Alice rebuild saves (from repo) must not echo to her outbox');
});

test('M2: backend mapping is authoritative; delete clears caches, rebuild refused, no rows recreated', async () => {
  const { fake, backend, handle } = setup();
  await mapBoth(backend);
  // Verify sets the in-memory state.vault cache.
  assert.equal((await call(handle, 'POST', '/v1/vault/verify', A,
    { fullName: 'alice/one-brain-vault', installationId: 7 })).status, 200);
  // DB row gone (e.g. deleted elsewhere): in-memory vault must NOT resurrect it.
  fake.tables.set('vault_mappings', (fake.tables.get('vault_mappings') || []).filter(r => r.user_id !== 'alice'));
  assert.equal(json(await call(handle, 'GET', '/v1/vault/status', A)).vault, null,
    'status must not fall back to in-memory vault when backend is configured');
  assert.equal(json(await call(handle, 'GET', '/v1/vault/connect', A)).connected, false);
  assert.equal((await call(handle, 'POST', '/v1/vault/rebuild', A, {})).status, 503,
    'rebuild refused without a DB mapping');
  // Restore mapping, save data, then delete the account.
  await backend.setVaultMapping('alice', { owner: 'alice', repo: 'one-brain-vault', fullName: 'alice/one-brain-vault', installationId: 7, private: true });
  await call(handle, 'POST', '/v1/notes', A, { title: 'bye', body: 'x' });
  await call(handle, 'POST', '/v1/tokens', A, { scopes: ['read'], name: 't' });
  const del = json(await call(handle, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' }));
  assert.equal(del.ok, true);
  // Excluding the retained app_users deletion tombstone (migration 5).
  const aliceRows = () => [...fake.tables.entries()]
    .filter(([t]) => t !== 'app_users')
    .flatMap(([t, rows]) => rows.filter(r => r.user_id === 'alice').map(r => t));
  assert.deepEqual(aliceRows(), [], 'no alice rows remain after delete');
  const tomb = (fake.tables.get('app_users') || []).find(r => r.user_id === 'alice');
  assert.ok(tomb?.deleted_at, 'durable tombstone retained with deleted_at');
  const rebuild = await call(handle, 'POST', '/v1/vault/rebuild', A, {});
  assert.equal(rebuild.status, 503, rebuild.body);
  assert.equal(json(rebuild).error.code, 'not_configured');
  assert.equal(json(await call(handle, 'GET', '/v1/vault/status', A)).vault, null);
  assert.deepEqual(aliceRows(), [], 'rebuild after delete recreates no DB rows');
  assert.deepEqual(handle.storeFor('alice').list(), [], 'tenant store cache cleared');
  // Bob untouched.
  assert.equal((await backend.getVaultMapping('bob')).fullName, 'bob/one-brain-vault');
});

test('M3: ordered pagination beyond 1000 + fake multi-field order', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  const items = [];
  for (let i = 1004; i >= 0; i--) // reverse insertion: unordered pages would scramble
    items.push({ user_id: 'alice', record_id: `i${String(i).padStart(4, '0')}`, data: { id: `i${i}`, kind: 'note', title: `t${i}`, status: 'ready', captured_at: '2026-12-01T00:00:00Z' } });
  fake.tables.set('tenant_items', items);
  const listed = await backend.listItems('alice');
  assert.equal(listed.length, 1005);
  assert.deepEqual(listed.map(x => x.id),
    items.map(r => r.data.id).sort((a, b) => `i${a.slice(1).padStart(4, '0')}`.localeCompare(`i${b.slice(1).padStart(4, '0')}`)),
    'stable (user_id, record_id) order across pages');
  assert.ok(fake.calls.filter(c => c.method === 'GET' && c.table === 'tenant_items')
    .every(c => decodeURIComponent(c.url).includes('order=user_id.asc,record_id.asc')),
    JSON.stringify(fake.calls.map(c => c.url)));
  // listVaultMappings + aggregateCounts also ordered.
  const mappings = [];
  for (let i = 1002; i >= 0; i--)
    mappings.push({ user_id: `u${String(i).padStart(4, '0')}`, record_id: 'vault', full_name: `u${i}/one-brain-vault`, data: { fullName: `u${i}/one-brain-vault` } });
  fake.tables.set('vault_mappings', mappings);
  const listedMappings = await backend.listVaultMappings();
  assert.equal(listedMappings.length, 1003);
  assert.equal(listedMappings[0].userId, 'u0000');
  assert.equal(listedMappings.at(-1).userId, 'u1002');
  await backend.aggregateCounts();
  for (const t of ['vault_mappings', 'tenant_projects', 'app_users']) {
    const gets = fake.calls.filter(c => c.method === 'GET' && c.table === t && c.url.includes('limit=1000'));
    assert.ok(gets.length && gets.every(c => decodeURIComponent(c.url).includes('order=user_id.asc,record_id.asc')), t);
  }
  // Fake honours multi-field order (mixed directions).
  const page = await (await fake.fetchFn(
    'https://x.supabase.co/rest/v1/tenant_items?select=*&order=user_id.asc,record_id.desc&limit=3')).json();
  assert.deepEqual(page.map(r => r.record_id), ['i1004', 'i1003', 'i1002']);
});

test('M3: pending outbox chronological; latest version per path commits, stale never wins', async () => {
  const ghCalls = [];
  const { fake, backend, handle } = setup({ ghCalls });
  await mapBoth(backend);
  // Stale row has the alphabetically-first record_id: record_id order alone
  // would enqueue it LAST and let it overwrite the newer version.
  fake.tables.set('outbox', [
    { user_id: 'alice', record_id: 'obx_a_stale', state: 'pending', data: { id: 'obx_a_stale', userId: 'alice', path: 'notes/x.md', content: 'STALE v1', action: 'upsert', state: 'pending', createdAt: '2026-12-01T00:00:00.000Z' } },
    { user_id: 'alice', record_id: 'obx_z_new', state: 'pending', data: { id: 'obx_z_new', userId: 'alice', path: 'notes/x.md', content: 'NEW v2', action: 'upsert', state: 'pending', createdAt: '2026-12-02T00:00:00.000Z' } },
  ]);
  assert.deepEqual((await backend.pendingOutbox('alice')).map(r => r.content), ['STALE v1', 'NEW v2'],
    'pending outbox is chronological');
  const sync = json(await call(handle, 'POST', '/v1/vault/sync', A, {}));
  assert.equal(sync.committed, 1, JSON.stringify(sync));
  const blobs = ghCalls.filter(c => c.u.endsWith('/git/blobs') && c.method === 'POST')
    .map(c => Buffer.from(JSON.parse(c.body).content, 'base64').toString('utf8'));
  assert.deepEqual(blobs, ['NEW v2'], 'only the latest version is committed');
  assert.equal((await backend.pendingOutbox('alice')).length, 0, 'stale + new rows both acked');
  // Rapid enqueues keep insertion order (monotonic createdAt).
  await backend.enqueueOutbox('alice', { path: 'notes/a.md', content: 'one', action: 'upsert' });
  await backend.enqueueOutbox('alice', { path: 'notes/b.md', content: 'two', action: 'upsert' });
  const pending = await backend.pendingOutbox('alice');
  assert.deepEqual(pending.map(r => r.content), ['one', 'two']);
  assert.ok(pending[0].createdAt < pending[1].createdAt, 'createdAt strictly increasing');
});

test('M4: emailVerified only from top-level claims.email_verified', () => {
  assert.equal(userFromSupabaseClaims({ sub: 'u', email: 'a@b.c', user_metadata: { email_verified: true } }).emailVerified, false,
    'user_metadata is user-editable: never trusted');
  assert.equal(userFromSupabaseClaims({ sub: 'u', email_verified: false, user_metadata: { email_verified: true } }).emailVerified, false);
  assert.equal(userFromSupabaseClaims({ sub: 'u', email_verified: true }).emailVerified, true);
  assert.equal(userFromSupabaseClaims({ sub: 'u' }).emailVerified, false);
});

test('L: flushPersistence(userId) outside a request awaits only that user writes', async () => {
  const fake = fakeSupabase();
  const orig = fake.fetchFn;
  let releaseAlice;
  const gate = new Promise(r => { releaseAlice = r; });
  const fetchFn = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('tenant_items') && body?.user_id === 'alice') {
      await gate;
      return { ok: false, status: 500, json: async () => ({ message: 'db down' }) };
    }
    return orig(url, opts);
  };
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-r2-flush-')));
  const handle = createHandler(store, { env: {}, backend });
  handle.storeFor('alice').save({ kind: 'note', title: 'alice slow fail', body: 'x', status: 'ready' });
  handle.storeFor('bob').save({ kind: 'note', title: 'bob ok', body: 'y', status: 'ready' });
  // Bob flush completes (and does not throw Alice's failure) while Alice gated.
  await handle.flushPersistence('bob');
  releaseAlice();
  await assert.rejects(() => handle.flushPersistence('alice'),
    (e) => e.code === 'persistence_failed');
});

test('L: vault verify scans beyond 10 installation-repository pages', async () => {
  const { backend, handle } = setup({
    override: async (u) => {
      if (u.includes('/installation/repositories')) {
        const page = Number(new URL(u).searchParams.get('page')) || 1;
        if (page <= 10) return j({
          total_count: 1001,
          repositories: Array.from({ length: 100 }, (_, i) => ({
            id: page * 1000 + i, name: `repo-${page}-${i}`, full_name: `alice/repo-${page}-${i}`, private: true, owner: { login: 'alice' },
          })),
        });
        return j({ total_count: 1001, repositories: [{ id: 1, name: 'one-brain-vault', full_name: 'alice/one-brain-vault', private: true, owner: { login: 'alice' } }] });
      }
      return null;
    },
  });
  await mapBoth(backend);
  const ok = await call(handle, 'POST', '/v1/vault/verify', A,
    { fullName: 'alice/one-brain-vault', installationId: 7 });
  assert.equal(ok.status, 200, ok.body);
});

test('L: connect repo name case-insensitive; mapping full_name normalized lowercase', async () => {
  const fetchFn = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('api.github.com/user')) return j({ id: 42, login: 'Alice' });
    if (u.includes('/user/installations/')) return j({
      total_count: 1,
      repositories: [{ id: 5, name: 'One-Brain-Vault', full_name: 'Alice/One-Brain-Vault', private: true, owner: { login: 'Alice' } }],
    });
    if (u.includes('/user/installations')) return j({ total_count: 1, installations: [{ id: 7, account: { login: 'Alice', type: 'User' } }] });
    if (u.endsWith('/user/repos')) return j({ message: 'must not create a duplicate' }, 422);
    return j({ message: 'not mocked ' + u }, 404);
  };
  const result = await connectGitHubVault({ fetchFn, userToken: 't' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.vault.fullName, 'alice/one-brain-vault');
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  const stored = await backend.setVaultMapping('alice', { fullName: 'Alice/One-Brain-Vault', installationId: 7 });
  assert.equal(stored.fullName, 'alice/one-brain-vault');
  assert.equal((fake.tables.get('vault_mappings')[0]).full_name, 'alice/one-brain-vault');
  assert.equal((await backend.getVaultMapping('alice')).fullName, 'alice/one-brain-vault');
  assert.equal((await backend.findVaultMapping({ fullName: 'ALICE/ONE-BRAIN-VAULT', installationId: 7 })).userId, 'alice',
    'webhook lookup is case-insensitive via normalization');
});

test('L: push webhook without installation.id reindexes via stored mapping installation', async () => {
  const ghCalls = [];
  const { backend, handle } = setup({ env: { GITHUB_WEBHOOK_SECRET: 'whsec' }, ghCalls });
  await mapBoth(backend);
  const send = async (payloadObj, delivery) => {
    const payload = JSON.stringify(payloadObj);
    const sig = 'sha256=' + createHmac('sha256', 'whsec').update(payload).digest('hex');
    return handle({
      method: 'POST', url: '/v1/webhooks/github',
      headers: { 'x-hub-signature-256': sig, 'x-github-event': 'push', 'x-github-delivery': delivery },
      bodyText: payload,
    });
  };
  const push = {
    repository: { full_name: 'alice/one-brain-vault', private: true },
    after: 'abc123',
    commits: [{ message: 'edit', added: [], modified: ['notes/hook.md'], removed: [] }],
    // no installation.id
  };
  const first = json(await send(push, 'd-no-install'));
  assert.equal(first.action, 'reindexed', JSON.stringify(first));
  assert.ok(ghCalls.some(c => c.u.includes('/app/installations/7/access_tokens')),
    'token minted for the stored mapping installation, not the env/operator one');
  assert.ok(!ghCalls.some(c => c.u.includes('/app/installations/99/')));
  const got = json(await call(handle, 'GET', '/v1/knowledge/hook-item-alice', A));
  assert.match(got.item.body, /hook body/);
  assert.equal((await backend.pendingOutbox('alice')).length, 0, 'reindex does not echo to outbox');
  const again = json(await send(push, 'd-no-install'));
  assert.equal(again.deduped, true, 'successful reindex is dedupe-marked');
});

test('L: Node sync interval iterates vault mappings when backend configured', async () => {
  const flushed = [];
  const handle = {
    backend: { listVaultMappings: async () => [{ userId: 'alice' }, { userId: 'bob' }] },
    flushVaultSync: async (uid) => { flushed.push(uid); return { committed: 0 }; },
    vaultSync: null,
  };
  const timer = startSyncInterval(handle, { ONE_BRAIN_SYNC_INTERVAL_SEC: '60' }, () => {});
  assert.ok(timer, 'interval starts with backend mappings even without legacy vaultSync');
  clearInterval(timer);
  await runSyncIntervalOnce(handle, () => {});
  assert.deepEqual(flushed, ['alice', 'bob']);
  // One user failing does not stop the others.
  flushed.length = 0;
  handle.flushVaultSync = async (uid) => {
    flushed.push(uid);
    if (uid === 'alice') throw Object.assign(new Error('boom'), { code: 'sync_failed' });
    return { committed: 1 };
  };
  await runSyncIntervalOnce(handle, () => {});
  assert.deepEqual(flushed, ['alice', 'bob']);
});

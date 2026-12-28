// Narrow path after migration 5: an UNSTAMPED (generation=null) durable
// write gated in flight across delete + re-register must not resurrect
// into the fresh account. In auth/production mode tenant writes fail
// closed when the account state is unknown/absent or generation is null;
// explicit exemptions only: billing, audit, token revoke, system rows.
// Local-dev (no auth, ALLOW_LOCAL_MODE) keeps working unstamped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { signSession } from '../packages/core/src/auth.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const rowsFor = (fake, uid, except = []) => [...fake.tables.entries()]
  .filter(([t]) => !except.includes(t))
  .flatMap(([t, rows]) => rows.filter(r => r.user_id === uid).map(r => `${t}:${r.record_id}`));
const appUserRow = (fake, uid) =>
  (fake.tables.get('app_users') || []).find(r => r.user_id === uid) || null;
const AUTH_ENV = {
  GITHUB_OAUTH_CLIENT_ID: 'cid', GITHUB_OAUTH_CLIENT_SECRET: 'sec',
  SESSION_SECRET: 'sess-secret',
  SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's',
};
const call = (h, method, url, headers = {}, body) =>
  h({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
const sessionCookie = (sub, gen) =>
  'one_brain_session=' + signSession({ sub, login: sub, email: `${sub}@example.com`, ...(gen != null ? { gen } : {}) }, AUTH_ENV.SESSION_SECRET);
function authHandler(backend, env = AUTH_ENV) {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-unstamped-')));
  return createHandler(store, { env, backend });
}

test('probe: gated unstamped durable write across delete+re-register does not resurrect', async () => {
  const fake = fakeSupabase();
  const orig = fake.fetchFn;
  let release; let startedResolve; let armed = false;
  const gate = new Promise(r => { release = r; });
  const started = new Promise(r => { startedResolve = r; });
  const gated = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (armed && String(url).includes('/tenant_items') && body?.user_id === 'alice') {
      armed = false; startedResolve(); await gate;
    }
    return orig(url, opts);
  };
  const writer = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: gated });
  const other = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: orig });
  await other.upsertUser({ id: 'alice', email: 'a@example.com' }); // generation 1

  armed = true;
  const writeP = writer.saveItem('alice',
    { id: 'i-unstamped', kind: 'note', title: 'pre-deletion unstamped', status: 'ready' },
    { generation: null })
    .then(() => 'ok', (e) => e.code || 'error');
  await started; // unstamped write in flight
  await other.deleteUserData('alice');
  await other.upsertUser({ id: 'alice', email: 'a@example.com' }); // generation 2
  assert.equal(Number(appUserRow(fake, 'alice').generation), 2);
  release();
  assert.equal(await writeP, 'account_deleting',
    'unstamped gated write is refused/rolled back after delete+re-register');
  assert.deepEqual(rowsFor(fake, 'alice', ['app_users']), [],
    'nothing resurrects into the fresh account');
});

test('strict backend: generation=null / absent account tenant writes fail closed, exemptions land', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({
    url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn,
    requireAccountGeneration: true,
  });
  // Absent account + unstamped: refused/skipped, nothing written.
  await assert.rejects(
    backend.saveItem('alice', { id: 'i1', kind: 'note', title: 'x', status: 'ready' }),
    (e) => e.code === 'account_deleting');
  assert.deepEqual(await backend.saveJob('alice', { id: 'j1', status: 'ready', generation: null }),
    { skipped: true, id: 'j1' });
  assert.equal((await backend.recordUsage('alice', { kind: 'item', jobId: 'j1', generation: null })).skipped, true);
  assert.equal((await backend.enqueueOutbox('alice', { path: 'a.md', content: 'x', generation: null })).skipped, true);
  await assert.rejects(backend.createToken('alice', { scopes: ['read'], generation: null }),
    (e) => e.code === 'account_deleting');
  await assert.rejects(backend.setVaultMapping('alice', { fullName: 'alice/vault', installationId: 7 }),
    (e) => e.code === 'account_deleting');
  assert.deepEqual(rowsFor(fake, 'alice'), [], 'absent-account unstamped writes wrote nothing');

  // Registered account: unstamped still refused; stamped current works.
  await backend.upsertUser({ id: 'alice', email: 'a@example.com' }); // generation 1
  await assert.rejects(
    backend.saveItem('alice', { id: 'i2', kind: 'note', title: 'x', status: 'ready' }, { generation: null }),
    (e) => e.code === 'account_deleting', 'generation=null refused for a registered account in strict mode');
  await backend.saveItem('alice', { id: 'i3', kind: 'note', title: 'stamped', status: 'ready' }, { generation: 1 });
  assert.ok(rowsFor(fake, 'alice', ['app_users']).some(r => r.includes('i3')));

  // Explicit exemptions: billing, audit (user + system), revoke, dedupe.
  const billing = await backend.applyBillingEvent(
    { id: 'evt1', type: 'subscription.active', userId: 'alice', plan: 'plus', at: new Date().toISOString() });
  assert.equal(billing.applied, true, 'billing webhook (no generation) still applies');
  assert.ok(await backend.recordAudit('alice', 'test.action', 'x'), 'user audit row lands');
  assert.ok(await backend.recordAudit('system', 'account.delete', '1'), 'anonymized system audit lands');
  assert.equal(await backend.dedupeMark('github', 'd1'), true, 'system dedupe lands');
  const tok = await backend.createToken('alice', { scopes: ['read'], generation: 1 });
  assert.equal(await backend.revokeToken('alice', tok.id), true, 'revoke needs no generation stamp');
  assert.equal(await backend.verifyToken(tok.token), null, 'revoked token does not verify');
});

test('authorize: account-state read failure in auth mode fails closed, no generation=null write', async () => {
  const fake = fakeSupabase();
  await new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn })
    .upsertUser({ id: 'alice', email: 'a@example.com' });
  let failAccountRead = true;
  const fetchFn = async (url, opts = {}) => {
    if (failAccountRead && (opts.method || 'GET') === 'GET' && String(url).includes('/app_users'))
      return { ok: false, status: 500, json: async () => ({ message: 'boom' }) };
    return fake.fetchFn(url, opts);
  };
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const handle = authHandler(backend);
  const res = await call(handle, 'POST', '/v1/notes',
    { cookie: sessionCookie('alice', 1) }, { title: 'must not land', body: 'x' });
  assert.equal(res.status, 503, res.body);
  assert.deepEqual(rowsFor(fake, 'alice', ['app_users']), [], 'no tenant row written');
  failAccountRead = false;
  const ok = await call(handle, 'POST', '/v1/notes',
    { cookie: sessionCookie('alice', 1) }, { title: 'lands', body: 'x' });
  assert.equal(ok.status, 201, ok.body);
});

test('valid session without app_users row: row created/checked, write stamped; stale session refused', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  const handle = authHandler(backend);
  // No app_users row yet (session predates backend): write must create/check
  // the row and stamp its generation, never write generation=null.
  const res = await call(handle, 'POST', '/v1/notes',
    { cookie: sessionCookie('alice') }, { title: 'first', body: 'x' });
  assert.equal(res.status, 201, res.body);
  assert.equal(Number(appUserRow(fake, 'alice')?.generation), 1, 'app_users row created at generation 1');
  assert.ok(rowsFor(fake, 'alice', ['app_users']).length > 0);

  // Delete + re-register elsewhere: the gen-1 session is stale.
  const other = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  await other.deleteUserData('alice');
  await other.upsertUser({ id: 'alice', email: 'a@example.com' }); // generation 2
  await other.saveItem('alice', { id: 'fresh', kind: 'note', title: 'fresh', status: 'ready' }, { generation: 2 });

  const staleWrite = await call(handle, 'POST', '/v1/notes',
    { cookie: sessionCookie('alice', 1) }, { title: 'stale', body: 'x' });
  assert.equal(staleWrite.status, 409, staleWrite.body);
  // Stale delete must not wipe the fresh account.
  const staleDelete = await call(handle, 'POST', '/v1/account/delete',
    { cookie: sessionCookie('alice', 1) }, { confirm: 'DELETE' });
  assert.equal(staleDelete.status, 409, staleDelete.body);
  assert.equal(appUserRow(fake, 'alice').deleted_at ?? null, null, 'fresh account not deleted');
  assert.equal(Number(appUserRow(fake, 'alice').generation), 2);
  assert.ok(rowsFor(fake, 'alice', ['app_users']).some(r => r.includes('fresh')),
    'fresh account rows intact after stale delete attempt');
  // Current-generation session still works, including delete.
  const okWrite = await call(handle, 'POST', '/v1/notes',
    { cookie: sessionCookie('alice', 2) }, { title: 'current', body: 'y' });
  assert.equal(okWrite.status, 201, okWrite.body);
});

test('verifyToken reads fresh account state; unstamped token refused in strict mode', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({
    url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn,
    requireAccountGeneration: true,
  });
  await backend.upsertUser({ id: 'alice', email: 'a@example.com' }); // gen 1, cached
  const tok = await backend.createToken('alice', { scopes: ['read'], generation: 1 });
  assert.ok(await backend.verifyToken(tok.token), 'current token verifies');
  const tokenRow = { ...(fake.tables.get('api_tokens') || [])[0] };
  const other = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  await other.deleteUserData('alice');
  await other.upsertUser({ id: 'alice', email: 'a@example.com' }); // gen 2, other isolate
  // Simulate a gated token-create landing after the sweep (row back in DB);
  // this backend's account cache still holds generation 1.
  fake.tables.get('api_tokens').push(tokenRow);
  assert.equal(await backend.verifyToken(tok.token), null,
    'fresh state: pre-deletion token never verifies for the fresh account');
});

test('local-dev preserved: unstamped dev writes without app_users row still work', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-unstamped-local-')));
  const handle = createHandler(store, { env: { ALLOW_LOCAL_MODE: '1' }, backend });
  const res = await call(handle, 'POST', '/v1/notes',
    { 'x-one-brain-dev-user': 'alice' }, { title: 'dev note', body: 'x' });
  assert.equal(res.status, 201, res.body);
  assert.ok(rowsFor(fake, 'alice').length > 0);
  await backend.saveItem('bob', { id: 'i-dev', kind: 'note', title: 'dev', status: 'ready' });
  assert.ok(rowsFor(fake, 'bob').some(r => r.includes('i-dev')));
});

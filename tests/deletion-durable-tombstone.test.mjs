// Final deletion blockers: durable tombstone + account generation.
// 1. Cross-isolate gated queue save vs delete must not resurrect.
// 2. Old pre-deletion queue job after delete+re-register is skipped
//    (generation mismatch); a current-generation job still runs.
// 3. Stale local (completed-deletion) tombstone is rechecked against the
//    backend on authorize/write; a fresh account (generation changed)
//    clears it.
// Plus: upsertUser clears the local tombstone only after the upsert
// succeeds, and migration 5 adds deleted_at/generation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { fetchHandler, queueHandler } from '../apps/worker/src/worker.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const A = { 'x-one-brain-dev-user': 'alice' };
const tick = (ms = 25) => new Promise(r => setTimeout(r, ms));
const rowsFor = (fake, uid, except = []) => [...fake.tables.entries()]
  .filter(([t]) => !except.includes(t))
  .flatMap(([t, rows]) => rows.filter(r => r.user_id === uid).map(r => `${t}:${r.record_id}`));
const appUserRow = (fake, uid) =>
  (fake.tables.get('app_users') || []).find(r => r.user_id === uid) || null;
const envFor = () => ({
  SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's',
  ALLOW_LOCAL_MODE: '1',
});
const req = (env, method, path, headers, body) => fetchHandler(new Request(`http://localhost${path}`, {
  method, headers: { 'content-type': 'application/json', ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
}), env, {});
async function runQueue(env, body) {
  let acked = false; let retried = false;
  const results = await queueHandler({ messages: [{
    body, ack: () => { acked = true; }, retry: () => { retried = true; },
  }] }, env, {});
  return { results, acked, retried };
}

test('probe1: cross-isolate gated queue save vs delete does not resurrect', async () => {
  const fake = fakeSupabase();
  const orig = fake.fetchFn;
  let releaseSave; let saveStarted; let armed = false;
  const gate = new Promise(r => { releaseSave = r; });
  const started = new Promise(r => { saveStarted = r; });
  const gatedFetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (armed && String(url).includes('/tenant_items') && body?.user_id === 'alice') {
      armed = false; saveStarted(); await gate;
    }
    return orig(url, opts);
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = gatedFetch;
  try {
    const envA = envFor(); // queue isolate
    const envB = envFor(); // deleting isolate (separate handler/backend)
    const registrar = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: orig });
    await registrar.upsertUser({ id: 'alice', email: 'a@example.com' });
    const gen = (await registrar.getUser('alice'))?.generation;
    assert.equal(gen, 1, 'first registration is generation 1');
    assert.equal((await req(envB, 'POST', '/v1/notes', A, { title: 'before', body: 'x' })).status, 201);

    armed = true;
    const queueP = runQueue(envA, {
      jobId: 'job-gated', userId: 'alice', vaultId: 'user:alice', generation: gen,
      payload: { note: 'gated queued note' }, enqueuedAt: new Date().toISOString(),
    });
    await started; // queue save is in flight in isolate A
    const del = await req(envB, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' });
    assert.equal(del.status, 200, await del.text().catch(() => ''));
    const tomb = appUserRow(fake, 'alice');
    assert.ok(tomb, 'app_users tombstone row is retained');
    assert.ok(tomb.deleted_at, 'tombstone carries deleted_at');
    assert.equal(Number(tomb.generation), 1, 'tombstone retains generation');
    assert.equal(tomb.email ?? null, null, 'tombstone carries no email PII');
    assert.deepEqual(rowsFor(fake, 'alice', ['app_users']), [], 'sweep removed every other row');

    releaseSave();
    const { results, acked, retried } = await queueP;
    assert.equal(acked, true, 'gated job acks clean');
    assert.equal(retried, false);
    assert.equal(results[0].status, 'skipped', JSON.stringify(results));
    await tick();
    assert.deepEqual(rowsFor(fake, 'alice', ['app_users']), [],
      'gated save landing after the sweep resurrects nothing');
    assert.ok(appUserRow(fake, 'alice')?.deleted_at, 'tombstone still deleted');
  } finally { globalThis.fetch = realFetch; }
});

test('probe2: old pre-deletion queue job skipped after re-register; current generation runs', async () => {
  const fake = fakeSupabase();
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchFn;
  try {
    const env = envFor();
    const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
    await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
    assert.equal((await backend.getUser('alice')).generation, 1);
    await backend.saveItem('alice', { id: 'i1', kind: 'note', title: 'old', status: 'ready' });
    await backend.deleteUserData('alice');
    assert.equal(await backend.getUser('alice'), null, 'deleted account reads as no user');
    assert.ok(appUserRow(fake, 'alice')?.deleted_at, 'durable tombstone retained');

    // Re-registration: generation increments, deleted_at clears.
    await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
    const fresh = await backend.getUser('alice');
    assert.equal(fresh.generation, 2, 're-registration increments generation');
    assert.equal(appUserRow(fake, 'alice').deleted_at ?? null, null, 'deleted_at cleared');

    // Backend-level generation guards.
    assert.deepEqual(await backend.saveJob('alice', { id: 'job-old', status: 'ready', generation: 1 }),
      { skipped: true, id: 'job-old' }, 'old-generation job completion skipped');
    assert.equal((await backend.recordUsage('alice', { kind: 'item', jobId: 'job-old', generation: 1 })).skipped,
      true, 'old-generation usage skipped');
    await assert.rejects(
      backend.saveItem('alice', { id: 'i-old', kind: 'note', title: 'old', status: 'ready' }, { generation: 1 }),
      (e) => e.code === 'account_deleting', 'old-generation durable write refused');

    // Old queue message (stamped generation 1) delivered after re-register.
    const old = await runQueue(env, {
      jobId: 'job-old-queue', userId: 'alice', vaultId: 'user:alice', generation: 1,
      payload: { note: 'pre-deletion queued note' }, enqueuedAt: new Date().toISOString(),
    });
    assert.equal(old.acked, true);
    assert.equal(old.results[0].status, 'skipped', JSON.stringify(old.results));
    assert.deepEqual(rowsFor(fake, 'alice', ['app_users']), [],
      'old job recreates no item/job/usage/outbox rows in the fresh account');

    // Current-generation job runs normally.
    const cur = await runQueue(env, {
      jobId: 'job-current', userId: 'alice', vaultId: 'user:alice', generation: 2,
      payload: { note: 'fresh queued note' }, enqueuedAt: new Date().toISOString(),
    });
    assert.equal(cur.acked, true);
    assert.ok(['ready', 'inbox'].includes(cur.results[0].status), JSON.stringify(cur.results));
    assert.ok(rowsFor(fake, 'alice', ['app_users']).length > 0, 'fresh account job wrote rows');
  } finally { globalThis.fetch = realFetch; }
});

test('probe3: stale local tombstone rechecked on authorize/write and queue', async () => {
  const fake = fakeSupabase();
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchFn;
  try {
    const envA = envFor(); // isolate that deletes (holds local tombstone)
    const other = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
    await other.upsertUser({ id: 'alice', email: 'a@example.com' });
    assert.equal((await req(envA, 'POST', '/v1/notes', A, { title: 'before', body: 'x' })).status, 201);
    assert.equal((await req(envA, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' })).status, 200);
    // Still deleted in DB: write refused.
    assert.equal((await req(envA, 'POST', '/v1/notes', A, { title: 'too-soon', body: 'x' })).status, 409);

    // Re-registered in another isolate: generation changed.
    await other.upsertUser({ id: 'alice', email: 'a@example.com' });
    assert.equal((await other.getUser('alice')).generation, 2);
    const save = await req(envA, 'POST', '/v1/notes', A, { title: 'fresh-write', body: 'y' });
    assert.equal(save.status, 201, 'stale tombstone cleared on authorize; fresh write lands');

    // Delete again in A, re-register elsewhere, queue write in A clears too.
    assert.equal((await req(envA, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' })).status, 200);
    await other.upsertUser({ id: 'alice', email: 'a@example.com' });
    assert.equal((await other.getUser('alice')).generation, 3);
    const q = await runQueue(envA, {
      jobId: 'job-fresh-gen', userId: 'alice', vaultId: 'user:alice', generation: 3,
      payload: { note: 'fresh generation queued note' }, enqueuedAt: new Date().toISOString(),
    });
    assert.equal(q.acked, true);
    assert.ok(['ready', 'inbox'].includes(q.results[0].status), JSON.stringify(q.results));
    assert.ok(rowsFor(fake, 'alice', ['app_users']).length > 0);
  } finally { globalThis.fetch = realFetch; }
});

test('upsertUser clears local tombstone only after the upsert succeeds', async () => {
  const fake = fakeSupabase();
  let failUpsert = false;
  const fetchFn = async (url, opts = {}) => {
    if (failUpsert && (opts.method || 'GET') !== 'GET' && String(url).includes('/app_users'))
      return { ok: false, status: 500, json: async () => ({ message: 'boom' }) };
    return fake.fetchFn(url, opts);
  };
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
  await backend.deleteUserData('alice');
  failUpsert = true;
  await assert.rejects(backend.upsertUser({ id: 'alice', email: 'a@example.com' }));
  assert.equal(backend.isAccountDeleting('alice'), true,
    'failed re-registration leaves the tombstone in place');
  assert.throws(
    () => backend.saveItem('alice', { id: 'i2', kind: 'note', title: 'late', status: 'ready' }),
    (e) => e.code === 'account_deleting');
  failUpsert = false;
  await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
  assert.equal(backend.isAccountDeleting('alice'), false, 'successful upsert clears tombstone');
  assert.equal((await backend.getUser('alice')).generation, 2);
});

test('migration 5 adds deleted_at + generation to app_users', () => {
  const path = new URL('../supabase/migrations/20261229000005_account_tombstone_generation.sql', import.meta.url);
  assert.ok(existsSync(path), 'migration 5 exists');
  const sql = readFileSync(path, 'utf8');
  assert.match(sql, /app_users/);
  assert.match(sql, /deleted_at/);
  assert.match(sql, /generation/);
});

test('gated login upsert racing delete does not resurrect the tombstone', async () => {
  const fake = fakeSupabase();
  const orig = fake.fetchFn;
  let release; let startedResolve; let armed = false;
  const gate = new Promise(r => { release = r; });
  const started = new Promise(r => { startedResolve = r; });
  const gated = async (url, opts = {}) => {
    if (armed && String(url).includes('/app_users') && (opts.method || 'GET') !== 'GET') {
      armed = false; startedResolve(); await gate;
    }
    return orig(url, opts);
  };
  const loginBackend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: gated });
  const deleteBackend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: orig });
  await deleteBackend.upsertUser({ id: 'alice', email: 'a@example.com' });
  armed = true;
  const loginP = loginBackend.upsertUser({ id: 'alice', email: 'a@example.com' })
    .then(() => 'ok', (e) => e.code || 'error');
  await started; // login write in flight
  await deleteBackend.deleteUserData('alice');
  release();
  assert.equal(await loginP, 'account_deleting', 'deletion wins the race; sign in again');
  assert.equal(await deleteBackend.getUser('alice'), null, 'account stays deleted');
  assert.ok(appUserRow(fake, 'alice')?.deleted_at, 'tombstone intact');
  // Signing in again now re-registers at generation 2.
  await loginBackend.upsertUser({ id: 'alice', email: 'a@example.com' });
  assert.equal((await loginBackend.getUser('alice')).generation, 2);
});

test('unstamped pre-generation queue job for a registered account is skipped', async () => {
  const fake = fakeSupabase();
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchFn;
  try {
    const env = envFor();
    const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
    await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
    await backend.deleteUserData('alice');
    await backend.upsertUser({ id: 'alice', email: 'a@example.com' }); // generation 2
    const old = await runQueue(env, {
      jobId: 'job-unstamped-old', userId: 'alice', vaultId: 'user:alice',
      payload: { note: 'enqueued before generation stamping existed' },
      enqueuedAt: new Date().toISOString(),
    });
    assert.equal(old.results[0].status, 'skipped', JSON.stringify(old.results));
    assert.deepEqual(rowsFor(fake, 'alice', ['app_users']), []);
  } finally { globalThis.fetch = realFetch; }
});

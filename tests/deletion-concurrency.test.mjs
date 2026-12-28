// Concurrent account-deletion resurrection: a save whose durable write is
// still in flight when deletion starts must land BEFORE the sweep (and be
// swept), new writes/job completions for the deleting user must be
// refused/skipped, and a queued ingestion completing after deletion must
// not recreate rows. Other tenants are unaffected throughout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { fetchHandler, queueHandler } from '../apps/worker/src/worker.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const A = { 'x-one-brain-dev-user': 'alice' };
const B = { 'x-one-brain-dev-user': 'bob' };
const call = (h, method, url, headers = {}, body) =>
  h({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
const json = (r) => JSON.parse(r.body);
const tick = (ms = 25) => new Promise(r => setTimeout(r, ms));
// Rows excluding the retained app_users deletion tombstone (deleted_at +
// generation, migration 5), which is the one row deletion keeps.
const rowsFor = (fake, uid) => [...fake.tables.entries()]
  .filter(([t]) => t !== 'app_users')
  .flatMap(([t, rows]) => rows.filter(r => r.user_id === uid).map(r => `${t}:${r.record_id}`));
const tombstoneFor = (fake, uid) =>
  (fake.tables.get('app_users') || []).find(r => r.user_id === uid) || null;

test('gated concurrent save during delete is swept; new writes refused, bob unaffected', async () => {
  const fake = fakeSupabase();
  const orig = fake.fetchFn;
  let releaseSave; let saveStarted;
  const gate = new Promise(r => { releaseSave = r; });
  const started = new Promise(r => { saveStarted = r; });
  const fetchFn = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (String(url).includes('/tenant_items') && body?.user_id === 'alice'
      && body?.data?.title === 'concurrent-save') {
      saveStarted();
      await gate; // durable write held in flight while deletion runs
    }
    return orig(url, opts);
  };
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-del-race-')));
  const handle = createHandler(store, { env: {}, backend });

  await call(handle, 'POST', '/v1/notes', A, { title: 'before', body: 'x' });
  const saveP = call(handle, 'POST', '/v1/notes', A, { title: 'concurrent-save', body: 'in flight' });
  await started;

  let deleteSettled = false;
  const deleteP = call(handle, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' })
    .then(r => { deleteSettled = true; return r; });
  await tick();
  assert.equal(deleteSettled, false,
    'deletion must await the deleting user\'s pending tagged writes before sweeping');

  // New durable write for the deleting user: refused, not queued behind sweep.
  const refused = await call(handle, 'POST', '/v1/notes', A, { title: 'too-late', body: 'x' });
  assert.equal(refused.status, 409, refused.body);
  assert.equal(json(refused).error.code, 'account_deleting');

  // Job completion + usage for the deleting user: skipped, no rows.
  const job = await handle.registerJob('alice', { id: 'job-late', status: 'ready', itemId: 'x' });
  assert.equal(job.skipped, true, 'job completion during deletion is skipped');
  const usage = await handle.recordUsageOnce('alice', { id: 'job-late' });
  assert.equal(usage.skipped, true, 'usage during deletion is skipped');

  // Bob is not blocked by Alice's tombstone.
  const bobSave = await call(handle, 'POST', '/v1/notes', B, { title: 'bob-ok', body: 'y' });
  assert.equal(bobSave.status, 201, bobSave.body);

  releaseSave();
  const [save, del] = await Promise.all([saveP, deleteP]);
  assert.equal(del.status, 200, del.body);
  assert.equal(json(del).ok, true);
  assert.ok([201, 409].includes(save.status), `concurrent save settled (${save.status})`);
  assert.deepEqual(rowsFor(fake, 'alice'), [],
    'no alice rows resurrect after the gated write lands and the sweep runs');
  assert.ok(tombstoneFor(fake, 'alice')?.deleted_at, 'durable tombstone retained');
  assert.ok(rowsFor(fake, 'bob').length > 0, 'bob rows intact');
  assert.deepEqual(handle.storeFor('alice').list(), [], 'alice caches cleared');
});

test('queued ingestion completing after deletion does not recreate rows', async () => {
  const fake = fakeSupabase();
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchFn;
  try {
    const env = {
      SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's',
      ALLOW_LOCAL_MODE: '1',
    };
    const req = (method, path, headers, body) => fetchHandler(new Request(`http://localhost${path}`, {
      method, headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env, {});
    assert.equal((await req('POST', '/v1/notes', A, { title: 'bye', body: 'x' })).status, 201);
    assert.equal((await req('POST', '/v1/account/delete', A, { confirm: 'DELETE' })).status, 200);
    assert.deepEqual(rowsFor(fake, 'alice'), []);

    // Queue message stamped before deletion, delivered/completing after it.
    let acked = false; let retried = false;
    const results = await queueHandler({ messages: [{
      body: {
        jobId: 'job-queued-before-delete', userId: 'alice', vaultId: 'user:alice',
        payload: { note: 'queued note that must not resurrect alice' },
        enqueuedAt: new Date().toISOString(),
      },
      ack: () => { acked = true; }, retry: () => { retried = true; },
    }] }, env, {});
    assert.equal(acked, true, 'deleted-user queue job is acked (not retried forever)');
    assert.equal(retried, false);
    assert.equal(results[0].status, 'skipped', JSON.stringify(results));
    assert.deepEqual(rowsFor(fake, 'alice'), [],
      'queued ingestion after deletion recreates no item/job/usage/outbox rows');

    // Bob's queued ingestion still works.
    let bobAcked = false;
    const bobResults = await queueHandler({ messages: [{
      body: {
        jobId: 'job-bob', userId: 'bob', vaultId: 'user:bob',
        payload: { note: 'bob queued note' }, enqueuedAt: new Date().toISOString(),
      },
      ack: () => { bobAcked = true; }, retry: () => {},
    }] }, env, {});
    assert.equal(bobAcked, true);
    assert.ok(['ready', 'inbox'].includes(bobResults[0].status), JSON.stringify(bobResults));
    assert.ok(rowsFor(fake, 'bob').length > 0, 'bob queued ingestion wrote rows');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('backend tombstone retained after sweep; re-registration clears it', async () => {
  const fake = fakeSupabase();
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
  await backend.saveItem('alice', { id: 'i1', kind: 'note', title: 't', status: 'ready' });
  await backend.deleteUserData('alice');
  assert.deepEqual(rowsFor(fake, 'alice'), []);
  assert.throws(
    () => backend.saveItem('alice', { id: 'i2', kind: 'note', title: 'late', status: 'ready' }),
    (e) => e.code === 'account_deleting');
  assert.deepEqual(await backend.saveJob('alice', { id: 'j1', status: 'ready' }),
    { skipped: true, id: 'j1' });
  assert.equal((await backend.recordUsage('alice', { kind: 'item', jobId: 'j1' })).skipped, true);
  assert.deepEqual(rowsFor(fake, 'alice'), [], 'late completions recreate nothing');
  // Explicit re-registration (login upsert) is the only clear.
  await backend.upsertUser({ id: 'alice', email: 'a@example.com' });
  await backend.saveItem('alice', { id: 'i3', kind: 'note', title: 'fresh', status: 'ready' });
  assert.ok(rowsFor(fake, 'alice').length >= 1, 'fresh account writes again');
  assert.equal(tombstoneFor(fake, 'alice').deleted_at ?? null, null, 're-registration clears deleted_at');
});

// Durable Supabase store: mocked PostgREST, simulated restart, isolation,
// production fail-closed. The mock implements the PostgREST subset the
// backend uses (eq filters, upsert on_conflict, insert 409 on unique).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { SupabaseTenantBackend, createDurableBackend } from '../packages/core/src/durable.mjs';

import { fakeSupabase } from './fake-supabase.mjs';
const A = { 'x-one-brain-dev-user': 'alice' };
const B = { 'x-one-brain-dev-user': 'bob' };
function handlerWith(backend, env = {}) {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-dur-')));
  return createHandler(store, { env, backend });
}
const call = (h, method, url, headers = {}, body) =>
  h({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
const json = (r) => JSON.parse(r.body);

test('simulated restart: new handler + same Supabase sees prior data, isolated', async () => {
  const fake = fakeSupabase();
  const backend1 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 'svc', fetchFn: fake.fetchFn });
  const h1 = handlerWith(backend1);
  const created = json(await call(h1, 'POST', '/v1/notes', A, { title: 'Durable alice', body: 'survives restart', project: 'dp' }));
  await call(h1, 'POST', '/v1/projects', A, { name: 'DP', goal: 'g' });
  const tok = json(await call(h1, 'POST', '/v1/tokens', A, { name: 'a', scopes: ['read', 'capture'] }));
  const ing = json(await call(h1, 'POST', '/v1/ingestions', A, { note: 'durable ingestion' }));

  // Restart: brand-new backend + handler, same mocked Supabase.
  const backend2 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 'svc', fetchFn: fake.fetchFn });
  const h2 = handlerWith(backend2);
  const got = json(await call(h2, 'GET', `/v1/knowledge/${created.item.id}`, A));
  assert.equal(got.item.body, 'survives restart');
  assert.equal(json(await call(h2, 'GET', '/v1/projects', A)).projects.length >= 1, true);
  assert.equal((await call(h2, 'GET', `/v1/knowledge/${created.item.id}`, B)).status, 404);
  // PAT minted before restart still verifies, scoped to alice only
  const pat = { authorization: `Bearer ${tok.token}` };
  assert.equal((await call(h2, 'GET', `/v1/knowledge/${created.item.id}`, pat)).status, 200);
  // job + usage survived
  assert.equal((await call(h2, 'GET', `/v1/ingestions/${ing.ingestion.id}`, A)).status, 200);
  assert.equal((await call(h2, 'GET', `/v1/ingestions/${ing.ingestion.id}`, B)).status, 404);
  assert.ok(json(await call(h2, 'GET', '/v1/usage', A)).usage.units >= 1);
  assert.equal(json(await call(h2, 'GET', '/v1/usage', B)).usage.units, 0);
  // token stored hashed only
  const tokenRows = fake.tables.get('api_tokens') || [];
  assert.equal(tokenRows.length, 1);
  assert.ok(!JSON.stringify(tokenRows).includes(tok.token), 'raw PAT never stored');
  assert.match(tokenRows[0].token_hash, /^[0-9a-f]{64}$/);
  // every tenant query carried a user_id filter or user_id in body
  for (const c of fake.calls) {
    if (c.table === 'audit_log' && c.method === 'GET') continue; // staff list
    const scoped = c.url.includes('user_id=eq.') || JSON.stringify(c.body || {}).includes('"user_id"')
      || c.url.includes('token_hash=eq.') || c.url.includes('full_name=eq.') || c.url.includes('installation_id=eq.')
      || c.url.includes('provider=eq.');
    assert.ok(scoped, `unscoped query: ${c.method} ${c.url}`);
  }
});

test('billing/entitlement + webhook dedupe durable and per-user', async () => {
  const fake = fakeSupabase();
  const b1 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  const r1 = await b1.applyBillingEvent({ id: 'evt1', type: 'subscription.active', userId: 'alice', plan: 'plus' });
  assert.equal(r1.applied, true);
  const b2 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  assert.equal((await b2.entitlement('alice')).plan, 'plus');
  assert.equal((await b2.entitlement('bob')).plan, 'free');
  const dup = await b2.applyBillingEvent({ id: 'evt1', type: 'subscription.active', userId: 'alice', plan: 'pro' });
  assert.equal(dup.duplicate, true);
  assert.equal((await b2.entitlement('alice')).plan, 'plus', 'duplicate does not re-apply');
  assert.equal(await b2.dedupeSeen('github', 'd1'), false);
  await b2.dedupeMark('github', 'd1');
  const b3 = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn: fake.fetchFn });
  assert.equal(await b3.dedupeSeen('github', 'd1'), true);
  // outbox + audit + vault mapping round-trip
  await b2.enqueueOutbox('alice', { path: 'notes/x.md', content: 'hi', action: 'upsert' });
  assert.equal((await b3.pendingOutbox('alice')).length, 1);
  assert.equal((await b3.pendingOutbox('bob')).length, 0);
  await b2.recordAudit('alice', 'test.action', 'x');
  assert.ok((await b3.listAudit(10)).some(r => r.action === 'test.action'));
  await b2.setVaultMapping('alice', { owner: 'alice', repo: 'one-brain-vault', fullName: 'alice/one-brain-vault', installationId: 7, private: true });
  assert.equal((await b3.getVaultMapping('alice')).fullName, 'alice/one-brain-vault');
  assert.equal((await b3.findVaultMapping({ fullName: 'alice/one-brain-vault' })).userId, 'alice');
  assert.equal(await b3.getVaultMapping('bob'), null);
});

test('production fails closed without Supabase; factory wiring', async () => {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-prod-')));
  const h = createHandler(store, { env: { ONE_BRAIN_ENV: 'production' } });
  const res = await call(h, 'GET', '/v1/projects', A);
  assert.equal(res.status, 503);
  assert.equal(json(res).error.code, 'supabase_not_configured');
  assert.equal(createDurableBackend({}, fakeSupabase().fetchFn), null);
  const backend = createDurableBackend(
    { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's' }, fakeSupabase().fetchFn);
  assert.ok(backend instanceof SupabaseTenantBackend);
});

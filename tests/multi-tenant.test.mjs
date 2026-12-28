// Multi-tenancy: user A must never reach user B's data via any endpoint.
// Local dev users selected by header (local mode only) make this testable
// without Supabase; production identity comes from session/PAT userId.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';

const A = { 'x-one-brain-dev-user': 'alice' };
const B = { 'x-one-brain-dev-user': 'bob' };
function handler(env = {}, extra = {}) {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-mt-')));
  return { handle: createHandler(store, { env, ...extra }), store };
}
const call = (handle, method, url, headers = {}, body) =>
  handle({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });
const json = (r) => JSON.parse(r.body);

test('dev users isolated: items/search/projects/context/digest/export/vault-status', async () => {
  const { handle } = handler();
  const created = json(await call(handle, 'POST', '/v1/notes', A, { title: 'Alice secret plan', body: 'alice-only-body', project: 'alice-proj' }));
  const id = created.item.id;
  await call(handle, 'POST', '/v1/projects', A, { name: 'Alice Proj', goal: 'alice goal' });
  // B sees nothing of A anywhere
  assert.equal((await call(handle, 'GET', `/v1/knowledge/${id}`, B)).status, 404);
  assert.equal((await call(handle, 'DELETE', `/v1/knowledge/${id}`, B)).status, 404);
  const search = json(await call(handle, 'POST', '/v1/knowledge/search', B, { query: 'Alice secret' }));
  assert.equal(search.results.length, 0);
  assert.equal(json(await call(handle, 'GET', '/v1/projects', B)).projects.length, 0);
  const ctx = json(await call(handle, 'GET', '/v1/projects/alice-proj/context', B));
  assert.ok(!JSON.stringify(ctx).includes('alice-only-body'));
  const digest = json(await call(handle, 'GET', '/v1/digest/weekly', B));
  assert.ok(!JSON.stringify(digest).includes('Alice'));
  const exp = await call(handle, 'GET', '/v1/export', B);
  assert.ok(!String(exp.body).includes('alice-only-body'));
  assert.equal(json(await call(handle, 'GET', '/v1/vault/status', B)).items, 0);
  assert.equal(json(await call(handle, 'GET', '/v1/vault/status', A)).items >= 1, true);
  // link B->A item refused
  assert.equal((await call(handle, 'POST', `/v1/knowledge/${id}/links`, B, { project: 'bob-proj' })).status, 404);
  // A still sees own
  assert.equal((await call(handle, 'GET', `/v1/knowledge/${id}`, A)).status, 200);
});

test('MCP + PAT isolation: PAT of A cannot access B, MCP scoped to caller', async () => {
  const { handle } = handler();
  const bItem = json(await call(handle, 'POST', '/v1/notes', B, { title: 'Bob secret', body: 'bob-only' })).item;
  const tok = json(await call(handle, 'POST', '/v1/tokens', A, { name: 'a', scopes: ['read', 'capture'] }));
  assert.ok(tok.token.startsWith('ob_'));
  const pat = { authorization: `Bearer ${tok.token}` };
  assert.equal((await call(handle, 'GET', `/v1/knowledge/${bItem.id}`, pat)).status, 404);
  const mcp = async (headers, name, args) => json(await call(handle, 'POST', '/mcp', headers,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  const viaPat = await mcp(pat, 'get_source', { id: bItem.id });
  assert.equal(viaPat.result.isError, true);
  const searchPat = await mcp(pat, 'search_knowledge', { query: 'Bob secret' });
  assert.ok(!JSON.stringify(searchPat).includes('bob-only'));
  const viaB = await mcp(B, 'get_source', { id: bItem.id });
  assert.ok(JSON.stringify(viaB).includes('bob-only'));
  // token list/delete scoped
  assert.equal(json(await call(handle, 'GET', '/v1/tokens', B)).tokens.length, 0);
  assert.equal((await call(handle, 'DELETE', `/v1/tokens/${tok.record.id}`, B)).status, 404);
  // PAT cannot do session-only export/tokens even for own data
  assert.equal((await call(handle, 'GET', '/v1/export', pat)).status, 403);
});

test('jobs/usage/account-delete isolated; staff metadata-only', async () => {
  const { handle } = handler();
  const ing = json(await call(handle, 'POST', '/v1/ingestions', A, { note: 'alice ingestion note' }));
  const jobId = ing.ingestion.id;
  assert.equal((await call(handle, 'GET', `/v1/ingestions/${jobId}`, B)).status, 404);
  assert.equal((await call(handle, 'POST', `/v1/ingestions/${jobId}/retry`, B, {})).status, 404);
  const usageA = json(await call(handle, 'GET', '/v1/usage', A));
  const usageB = json(await call(handle, 'GET', '/v1/usage', B));
  assert.ok(usageA.usage.units >= 1);
  assert.equal(usageB.usage.units, 0);
  // non-staff dev user cannot use staff endpoints
  assert.equal((await call(handle, 'GET', '/v1/admin/overview', B)).status, 403);
  assert.equal((await call(handle, 'GET', '/v1/audit', B)).status, 403);
  // staff (default local) overview is metadata only: no titles/bodies
  const overview = await call(handle, 'GET', '/v1/admin/overview', {});
  assert.equal(overview.status, 200);
  assert.ok(!overview.body.includes('alice ingestion'));
  // A deletes account: B data intact
  await call(handle, 'POST', '/v1/notes', B, { title: 'Bob keep', body: 'keep-me' });
  assert.equal((await call(handle, 'POST', '/v1/account/delete', A, { confirm: 'DELETE' })).status, 200);
  const bSearch = json(await call(handle, 'POST', '/v1/knowledge/search', B, { query: 'Bob keep' }));
  assert.equal(bSearch.results.length, 1);
  assert.equal(json(await call(handle, 'GET', '/v1/vault/status', A)).items, 0);
});

test('any GitHub user gets own tenant (no not_owner gate)', async () => {
  const env = {
    GITHUB_OAUTH_CLIENT_ID: 'cid', GITHUB_OAUTH_CLIENT_SECRET: 'sec',
    ALLOW_LOCAL_MODE: '1', // auth w/o Supabase fails closed unless explicit local-dev
    SESSION_SECRET: 'session-secret-for-tests', PUBLIC_BASE_URL: 'http://127.0.0.1:8787',
  };
  const fetchFn = async (url) => {
    const u = String(url);
    const j = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });
    if (u.includes('access_token')) return j({ access_token: 'gh-token' });
    if (u.endsWith('api.github.com/user')) return j({ id: 99, login: 'newuser', email: 'n@example.com', name: 'New' });
    return j({}, 404);
  };
  const { handle } = handler(env, { fetchFn });
  const start = await call(handle, 'GET', '/auth/github');
  assert.equal(start.status, 302);
  const state = new URL(start.headers.location).searchParams.get('state');
  const cookies = [].concat(start.headers['set-cookie']).map(c => c.split(';')[0]).join('; ');
  const cb = await call(handle, 'GET', `/auth/github/callback?code=x&state=${state}`, { cookie: cookies });
  assert.equal(cb.status, 302, cb.body);
  const session = [].concat(cb.headers['set-cookie']).find(c => c.startsWith('one_brain_session=')).split(';')[0];
  const me = json(await call(handle, 'GET', '/v1/me', { cookie: session }));
  assert.equal(me.authenticated, true);
  assert.equal(me.user.login, 'newuser');
  // dev-user header must NOT impersonate when auth configured
  const imp = await call(handle, 'GET', '/v1/projects', { 'x-one-brain-dev-user': 'alice' });
  assert.equal(imp.status, 401);
});

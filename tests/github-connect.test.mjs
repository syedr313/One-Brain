// GitHub connect: auto-create private one-brain-vault, manual fallback,
// installation ownership verification, public-repo refusal, mapping stored,
// GitHub user token never persisted/returned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler } from '../apps/api/src/handler.mjs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { connectGitHubVault, VAULT_FALLBACK } from '../packages/core/src/github-connect.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

function fakeGitHub({ installations = [{ id: 7 }], selected = [], createStatus = 201, createdRepo = null } = {}) {
  const calls = [];
  let repos = [...selected];
  const fetchFn = async (url, opts = {}) => {
    const u = String(url); calls.push({ u, method: opts.method || 'GET', body: opts.body });
    const json = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });
    if (u.endsWith('api.github.com/user')) return json({ id: 42, login: 'alice' });
    if (u.includes('/user/installations/') && u.includes('/repositories'))
      return json({ total_count: repos.length, repositories: repos });
    if (u.includes('/user/installations?') || u.endsWith('/user/installations')) return json({ total_count: installations.length, installations });
    if (u.endsWith('/user/repos') && opts.method === 'POST') {
      if (createStatus >= 400) return json({ message: 'Resource not accessible by integration' }, createStatus);
      const repo = createdRepo || { id: 100, name: 'one-brain-vault', full_name: 'alice/one-brain-vault', private: true, owner: { login: 'alice' } };
      repos = [...repos, repo];
      return json(repo, 201);
    }
    if (u.includes('github.com/login/oauth/access_token')) return json({ access_token: 'gh-user-token-secret' });
    return json({ message: 'not mocked ' + u }, 404);
  };
  return { fetchFn, calls };
}

test('auto-create: private one-brain-vault created, verified selected, token not returned', async () => {
  const { fetchFn, calls } = fakeGitHub();
  const result = await connectGitHubVault({ fetchFn, userToken: 'gh-user-token-secret' });
  assert.equal(result.ok, true);
  assert.equal(result.vault.fullName, 'alice/one-brain-vault');
  assert.equal(result.vault.private, true);
  assert.equal(result.vault.installationId, 7);
  assert.ok(!JSON.stringify(result).includes('gh-user-token-secret'));
  const create = calls.find(c => c.u.endsWith('/user/repos'));
  assert.deepEqual(JSON.parse(create.body), {
    name: 'one-brain-vault', private: true, auto_init: true,
    description: 'One Brain private vault (Markdown source of truth)',
  });
});

test('create failure returns manual fallback box with exact URL + instructions', async () => {
  const { fetchFn } = fakeGitHub({ createStatus: 403 });
  const result = await connectGitHubVault({ fetchFn, userToken: 't' });
  assert.equal(result.ok, false);
  assert.equal(result.fallback.createUrl, 'https://github.com/new?name=one-brain-vault&visibility=private');
  const text = result.fallback.instructions.join(' ');
  assert.match(text, /Add a README/);
  assert.match(text, /Connect/);
  assert.match(text, /only that repo/);
  assert.equal(VAULT_FALLBACK.createUrl, result.fallback.createUrl);
});

test('unowned installation hint refused; public repo refused; unselected repo fallback', async () => {
  const a = fakeGitHub();
  await assert.rejects(
    () => connectGitHubVault({ fetchFn: a.fetchFn, userToken: 't', installationIdHint: 999 }),
    (e) => e.code === 'installation_not_owned');
  const pub = fakeGitHub({ selected: [{ id: 1, name: 'one-brain-vault', full_name: 'alice/one-brain-vault', private: false, owner: { login: 'alice' } }] });
  await assert.rejects(
    () => connectGitHubVault({ fetchFn: pub.fetchFn, userToken: 't' }),
    (e) => e.code === 'vault_public');
  // Created but installation is selected-repos mode and repo not selected:
  const notSelected = fakeGitHub({ createdRepo: { id: 5, name: 'one-brain-vault', full_name: 'alice/one-brain-vault', private: true, owner: { login: 'alice' } } });
  // simulate: creation succeeds but repo list does not include it
  const orig = notSelected.fetchFn;
  const fetchFn = async (url, opts) => {
    if (String(url).includes('/repositories')) return { ok: true, status: 200, json: async () => ({ repositories: [] }) };
    return orig(url, opts);
  };
  const result = await connectGitHubVault({ fetchFn, userToken: 't' });
  assert.equal(result.ok, false);
  assert.equal(result.fallback.reason, 'repo_not_selected');
});

test('handler connect flow stores mapping in Supabase, never the user token', async () => {
  const fake = fakeSupabase();
  const gh = fakeGitHub();
  const fetchFn = async (url, opts) => String(url).includes('/rest/v1/')
    ? fake.fetchFn(url, opts) : gh.fetchFn(url, opts);
  const backend = new SupabaseTenantBackend({ url: 'https://x.supabase.co', serviceKey: 's', fetchFn });
  const env = {
    GITHUB_APP_CLIENT_ID: 'app-client', GITHUB_APP_CLIENT_SECRET: 'app-secret',
    SESSION_SECRET: 'session-secret-tests', PUBLIC_BASE_URL: 'https://brain.example.com',
    SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 's',
  };
  // local-dev session substitute: use Google-less auth env would block dev
  // header, so sign a session via GitHub login env instead.
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-connect-')));
  const handle = createHandler(store, { env: { ...env, GITHUB_OAUTH_CLIENT_ID: 'cid', GITHUB_OAUTH_CLIENT_SECRET: 'sec' }, fetchFn, backend });
  // login as alice via GitHub OAuth mock (user endpoint returns alice/42)
  const start = await handle({ method: 'GET', url: '/auth/github', headers: {}, bodyText: '' });
  const state = new URL(start.headers.location).searchParams.get('state');
  const cookies = [].concat(start.headers['set-cookie']).map(c => c.split(';')[0]).join('; ');
  const cb = await handle({ method: 'GET', url: `/auth/github/callback?code=x&state=${state}`, headers: { cookie: cookies }, bodyText: '' });
  assert.equal(cb.status, 302, cb.body);
  const session = [].concat(cb.headers['set-cookie']).find(c => c.startsWith('one_brain_session=')).split(';')[0];

  const connectStart = await handle({ method: 'GET', url: '/auth/github/connect', headers: { cookie: session }, bodyText: '' });
  assert.equal(connectStart.status, 302);
  assert.ok(connectStart.headers.location.startsWith('https://github.com/login/oauth/authorize'));
  assert.ok(connectStart.headers.location.includes('client_id=app-client'));
  const cState = new URL(connectStart.headers.location).searchParams.get('state');
  const cCookies = [session, ...[].concat(connectStart.headers['set-cookie']).map(c => c.split(';')[0])].join('; ');
  const done = await handle({
    method: 'GET',
    url: `/auth/github/connect/callback?code=y&state=${cState}&installation_id=7`,
    headers: { cookie: cCookies }, bodyText: '',
  });
  assert.equal(done.status, 200, done.body);
  const body = JSON.parse(done.body);
  assert.equal(body.ok, true);
  assert.equal(body.vault.fullName, 'alice/one-brain-vault');
  const mappings = fake.tables.get('vault_mappings') || [];
  assert.equal(mappings.length, 1);
  assert.equal(mappings[0].user_id, 'gh:42', 'GitHub tenant id is gh:<id> (updated spec)');
  assert.ok(!JSON.stringify([...fake.tables.values()]).includes('gh-user-token-secret'),
    'GitHub user token never persisted');
  const status = JSON.parse((await handle({ method: 'GET', url: '/v1/vault/connect', headers: { cookie: session }, bodyText: '' })).body);
  assert.equal(status.connected, true);
  assert.equal(status.vault.fullName, 'alice/one-brain-vault');
  assert.equal(status.fallback.createUrl, 'https://github.com/new?name=one-brain-vault&visibility=private');
});

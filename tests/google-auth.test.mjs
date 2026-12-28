// Google login via Supabase Auth: OAuth redirect, PKCE code exchange,
// JWKS-verified JWT (mocked JWKS, real RSA signing), session cookie,
// user record, tenant isolation. Bad/expired JWTs refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultStore } from '../packages/core/src/index.mjs';
import { createHandler, authConfigState } from '../apps/api/src/handler.mjs';
import { SupabaseTenantBackend } from '../packages/core/src/durable.mjs';
import { fakeSupabase } from './fake-supabase.mjs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function signJwt(claims, { kid = 'test-key-1', key = privateKey } = {}) {
  const data = `${b64({ alg: 'RS256', typ: 'JWT', kid })}.${b64(claims)}`;
  const sig = createSign('RSA-SHA256').update(data).sign(key).toString('base64url');
  return `${data}.${sig}`;
}
const now = Math.floor(Date.now() / 1000);
const goodClaims = {
  sub: 'google-user-uuid-1', email: 'g@example.com', aud: 'authenticated',
  iss: 'https://x.supabase.co/auth/v1', iat: now, exp: now + 3600,
  user_metadata: { full_name: 'G User' }, app_metadata: { provider: 'google' },
};
const ENV = {
  SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'svc', SESSION_SECRET: 'session-secret-tests',
  PUBLIC_BASE_URL: 'https://brain.example.com',
};
function setup(jwt) {
  const fake = fakeSupabase();
  const fetchFn = async (url, opts = {}) => {
    const u = String(url);
    const json = (o, s = 200) => ({ ok: s < 400, status: s, json: async () => o });
    if (u.includes('/auth/v1/.well-known/jwks.json')) return json({ keys: [jwk] });
    if (u.includes('/auth/v1/token')) return json({ access_token: jwt, token_type: 'bearer' });
    if (u.includes('/rest/v1/')) return fake.fetchFn(url, opts);
    return json({ message: 'not mocked ' + u }, 404);
  };
  const backend = new SupabaseTenantBackend({ url: ENV.SUPABASE_URL, serviceKey: 'svc', fetchFn });
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-google-')));
  const handle = createHandler(store, { env: ENV, fetchFn, backend });
  return { handle, fake };
}
const call = (h, method, url, headers = {}, body) =>
  h({ method, url, headers, bodyText: body === undefined ? '' : JSON.stringify(body) });

test('google config detection; partial google env fails closed', async () => {
  assert.equal(authConfigState(ENV).configured, true);
  assert.equal(authConfigState(ENV).google, true);
  assert.equal(authConfigState({ SUPABASE_ANON_KEY: 'x' }).partial, true);
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-google-p-')));
  const h = createHandler(store, { env: { SUPABASE_ANON_KEY: 'x' } });
  assert.equal((await call(h, 'GET', '/v1/projects')).status, 503);
});

test('Sign in with Google: redirect, callback, session, user record, isolation', async () => {
  const { handle, fake } = setup(signJwt(goodClaims));
  const start = await call(handle, 'GET', '/auth/google');
  assert.equal(start.status, 302);
  const loc = new URL(start.headers.location);
  assert.equal(loc.origin + loc.pathname, 'https://x.supabase.co/auth/v1/authorize');
  assert.equal(loc.searchParams.get('provider'), 'google');
  assert.equal(loc.searchParams.get('redirect_to'), 'https://brain.example.com/auth/google/callback');
  assert.ok(loc.searchParams.get('code_challenge'));
  const cookies = [].concat(start.headers['set-cookie']).map(c => c.split(';')[0]).join('; ');
  const cb = await call(handle, 'GET', '/auth/google/callback?code=auth-code', { cookie: cookies });
  assert.equal(cb.status, 302, cb.body);
  const session = [].concat(cb.headers['set-cookie']).find(c => c.startsWith('one_brain_session=')).split(';')[0];
  const me = JSON.parse((await call(handle, 'GET', '/v1/me', { cookie: session })).body);
  assert.equal(me.authenticated, true);
  assert.equal(me.user.email, 'g@example.com');
  assert.equal(me.user.id, 'google-user-uuid-1');
  const users = fake.tables.get('app_users') || [];
  assert.equal(users.length, 1);
  assert.equal(users[0].data.provider, 'google');
  // isolation: google user's note invisible to another session-less caller
  await call(handle, 'POST', '/v1/notes', { cookie: session }, { title: 'Google private', body: 'g-only' });
  assert.equal((await call(handle, 'GET', '/v1/projects', { 'x-one-brain-dev-user': 'alice' })).status, 401,
    'dev header not honoured when auth configured');
  const search = JSON.parse((await call(handle, 'POST', '/v1/knowledge/search', { cookie: session }, { query: 'Google private' })).body);
  assert.equal(search.results.length, 1);
});

test('tampered and expired Supabase JWTs refused, no session', async () => {
  const good = signJwt(goodClaims);
  const tampered = good.slice(0, -4) + 'AAAA';
  for (const jwt of [tampered, signJwt({ ...goodClaims, exp: now - 10 }), signJwt({ ...goodClaims, iss: 'https://evil.example/auth/v1' })]) {
    const { handle } = setup(jwt);
    const start = await call(handle, 'GET', '/auth/google');
    const cookies = [].concat(start.headers['set-cookie']).map(c => c.split(';')[0]).join('; ');
    const cb = await call(handle, 'GET', '/auth/google/callback?code=x', { cookie: cookies });
    assert.ok(cb.status >= 400, `status ${cb.status}`);
    assert.ok(![].concat(cb.headers['set-cookie'] || []).some(c => c.startsWith('one_brain_session=') && !c.startsWith('one_brain_session=;')));
  }
});

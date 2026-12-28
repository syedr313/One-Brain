// Worker serves the web app; wrangler optional bindings; onboarding UI;
// ACTIVATION free-tier warnings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import worker from '../apps/worker/src/worker.mjs';

const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), 'utf8');

test('worker serves web app: ASSETS binding, embedded fallback shell', async () => {
  const assets = { fetch: async () => new Response('<html>asset shell</html>', { headers: { 'content-type': 'text/html' } }) };
  const viaAssets = await worker.fetch(new Request('http://w.test/'), { ASSETS: assets }, {});
  assert.equal(viaAssets.status, 200);
  assert.match(await viaAssets.text(), /asset shell/);
  const fallback = await worker.fetch(new Request('http://w.test/'),
    { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon' }, {});
  assert.equal(fallback.status, 200);
  const html = await fallback.text();
  assert.match(html, /One Brain/);
  assert.match(html, /Sign in with Google/);
  assert.ok(!html.includes('/auth/github'), 'GitHub link hidden when unconfigured (updated spec)');
  const bare = await (await worker.fetch(new Request('http://w.test/'), {}, {})).text();
  assert.ok(!bare.includes('/auth/google') && !bare.includes('/auth/github'),
    'no sign-in links when nothing configured');
  // API routes still API, not shell
  const health = await worker.fetch(new Request('http://w.test/health'), {}, {});
  assert.deepEqual(await health.json(), { ok: true });
});

test('wrangler: assets binding; queues/R2/crons optional (commented)', () => {
  const toml = read('wrangler.toml');
  assert.match(toml, /\[assets\]/);
  assert.match(toml, /directory = "apps\/web"/);
  assert.match(toml, /binding = "ASSETS"/);
  assert.ok(!/^\[\[queues\./m.test(toml), 'queues optional for launch');
  assert.ok(!/^\[\[r2_buckets\]\]/m.test(toml), 'R2 optional for launch');
  assert.match(toml, /OPTIONAL/);
  assert.ok(!toml.includes('ONE_BRAIN_OWNER'), 'no owner allowlist');
});

test('web onboarding: Google -> Connect GitHub -> vault ready + fallback box + graph', () => {
  const js = read('apps/web/app.js');
  for (const marker of ['Sign in with Google', '/auth/google', 'Connect GitHub', '/auth/github/connect',
    'Vault ready', 'https://github.com/new?name=one-brain-vault&visibility=private',
    'Add a README', 'only that repo', '/v1/graph.svg', '/v1/export.json'])
    assert.ok(js.includes(marker), `marker: ${marker}`);
});

test('ACTIVATION: free tiers + warnings, no owner/non-durable claims', () => {
  const doc = read('docs/ACTIVATION.md');
  for (const marker of ['Cloudflare Workers free', 'Supabase free', 'GitHub App',
    'pause', '2 projects', '10ms', 'Google verification', 'never Gemini free tier',
    'Sign in with Google', 'Connect GitHub', 'one-brain-vault'])
    assert.ok(doc.includes(marker), `marker: ${marker}`);
  assert.ok(!doc.includes('ONE_BRAIN_OWNER'), 'owner gate gone');
  assert.ok(!/non-durable/i.test(doc), 'durable now');
  for (const f of ['README.md', 'docs/ARCHITECTURE.md', 'docs/SECURITY.md', 'docs/SETUP.md', 'docs/ROADMAP.md']) {
    const text = read(f);
    assert.ok(!text.includes('ONE_BRAIN_OWNER'), `${f} owner gate gone`);
    assert.ok(!/single-tenant|single-owner/i.test(text), `${f} multi-tenant`);
  }
});

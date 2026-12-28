import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify, createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createOAuthState, pkcePair, githubAuthorizeUrl, exchangeOAuthCode,
  createSessionCookie, parseCookies, signSession, verifySession,
  signGitHubAppJwt, installationToken, verifyVaultRepo,
  Outbox, VaultSync, deleteItem, reindexFromPush, rebuildIndex,
  SupabaseClient, validateExtraction, LocalProvider, GeminiProvider,
  GroqProvider, createProviders, classifySource, IngestionEngine,
  QuotaLedger, PLANS, UsageMeter, BillingStore, createCheckout,
  verifyBillingSignature, verifyDodoWebhook, verifyPaddleWebhook,
  createVerifyRepo, VaultStore, monthStartISO,
  appendFileOutbox, countFileOutbox, drainFileOutbox, FILE_OUTBOX_NAME,
  createLogger, Metrics, AuditLog, PauseSwitch, ingestionPaused,
} from '../packages/core/src/index.mjs';

const jsonRes = (status, obj) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: () => 'application/json' },
  json: async () => obj, text: async () => JSON.stringify(obj),
});
const extraction = {
  title: 'A Talk', summary: 'Short summary of the talk.',
  takeaways: ['one'], claims: [{ text: 'X is true', speaker_claim: true }],
  topics: ['ai'], language: 'en', suggested_projects: ['brain'], confidence: 'high',
};
const geminiRes = (obj) => jsonRes(200, {
  candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } }],
});

// ---- auth ------------------------------------------------------------------
test('OAuth state, PKCE S256 and authorize URL', () => {
  assert.match(createOAuthState(), /^[0-9a-f]{64}$/);
  const { verifier, challenge } = pkcePair();
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  const url = new URL(githubAuthorizeUrl({
    clientId: 'cid', redirectUri: 'https://app.example/cb', state: 'st', challenge, scope: 'read:user',
  }));
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), challenge);
  assert.equal(url.searchParams.get('state'), 'st');
});

test('OAuth code exchange success + coded failure', async () => {
  let seen;
  const ok = await exchangeOAuthCode({
    fetchFn: async (u, o) => { seen = [u, JSON.parse(o.body)]; return jsonRes(200, { access_token: 'tok', token_type: 'bearer' }); },
    clientId: 'c', clientSecret: 's', code: 'code1', redirectUri: 'https://x/cb', verifier: 'v',
  });
  assert.equal(ok.access_token, 'tok');
  assert.equal(seen[1].code_verifier, 'v');
  await assert.rejects(
    exchangeOAuthCode({ fetchFn: async () => jsonRes(200, { error: 'bad_verification_code' }), clientId: 'c', clientSecret: 's', code: 'x' }),
    (e) => e.code === 'oauth_exchange_failed');
});

test('session sign/verify, tamper and expiry rejected; cookie flags', () => {
  const secret = 'test-secret';
  const tok = signSession({ userId: 'u1' }, secret, { ttlSec: 60, nowSec: 1000 });
  assert.equal(verifySession(tok, secret, { nowSec: 1030 }).userId, 'u1');
  assert.equal(verifySession(tok, secret, { nowSec: 2000 }), null); // expired
  assert.equal(verifySession(tok.slice(0, -2) + 'xx', secret, { nowSec: 1030 }), null); // tampered
  assert.equal(verifySession(tok, 'other', { nowSec: 1030 }), null);
  const cookie = createSessionCookie({ name: 's', value: tok, maxAgeSec: 60, secure: true });
  for (const flag of ['HttpOnly', 'SameSite=Lax', 'Secure', 'Max-Age=60', 'Path=/']) assert.ok(cookie.includes(flag), flag);
  assert.ok(!createSessionCookie({ name: 's', value: 'v' }).includes('Secure'));
  assert.deepEqual(parseCookies('a=1; s=hello%20world; bad'), { a: '1', s: 'hello world' });
});

test('GitHub App JWT is RS256 with iat-60/exp+540/iss and verifies', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = signGitHubAppJwt({ appId: 12345, privateKeyPem: pem, nowSec: 100000 });
  const [h, c, sig] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { iat: 99940, exp: 100540, iss: '12345' });
  const v = createVerify('RSA-SHA256'); v.update(`${h}.${c}`);
  assert.ok(v.verify(publicKey, Buffer.from(sig, 'base64url')));
});

test('installation token posts to GitHub with Bearer JWT', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let seen;
  const out = await installationToken({
    fetchFn: async (u, o) => { seen = [u, o]; return jsonRes(201, { token: 'ghs_x', expires_at: '2026-12-28T01:00:00Z' }); },
    appId: 1, privateKeyPem: pem, installationId: 99,
  });
  assert.equal(out.token, 'ghs_x');
  assert.equal(seen[0], 'https://api.github.com/app/installations/99/access_tokens');
  assert.match(seen[1].headers.authorization, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
});

test('verifyVaultRepo refuses public and non-writable repos', async () => {
  const mk = (repo) => async () => jsonRes(200, repo);
  await assert.rejects(
    verifyVaultRepo({ fetchFn: mk({ private: false }), token: 't', owner: 'o', repo: 'r' }),
    (e) => e.code === 'vault_public');
  await assert.rejects(
    verifyVaultRepo({ fetchFn: mk({ private: true, permissions: { push: false } }), token: 't', owner: 'o', repo: 'r' }),
    (e) => e.code === 'vault_not_writable');
  const ok = await verifyVaultRepo({ fetchFn: mk({ private: true, permissions: { push: true } }), token: 't', owner: 'o', repo: 'r' });
  assert.equal(ok.private, true);
});

// ---- github sync -------------------------------------------------------------
function gitDataMock({ conflictOnce = false } = {}) {
  const calls = [];
  let patched = 0;
  const fetchFn = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    calls.push([method, url, opts.body ? JSON.parse(opts.body) : null]);
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return jsonRes(200, { private: true, permissions: { push: true } });
    if (url.includes('/git/ref/heads/')) return jsonRes(200, { object: { sha: 'head1' } });
    if (url.includes('/git/commits/head1')) return jsonRes(200, { tree: { sha: 'tree0' } });
    if (url.endsWith('/git/blobs')) return jsonRes(201, { sha: 'blob-' + calls.length });
    if (url.endsWith('/git/trees')) return jsonRes(201, { sha: 'tree1' });
    if (url.endsWith('/git/commits')) return jsonRes(201, { sha: 'commit1' });
    if (url.includes('/git/refs/heads/')) {
      patched++;
      if (conflictOnce && patched === 1) return jsonRes(422, { message: 'Update is not a fast forward' });
      return jsonRes(200, { object: { sha: 'commit1' } });
    }
    throw new Error('unexpected ' + url);
  };
  return { calls, fetchFn };
}

test('outbox + batch commit: Git Data API sequence, delete entry, ack', async () => {
  const outbox = new Outbox();
  outbox.enqueue({ vaultId: 'v1', path: 'knowledge/a.md', content: '# A' });
  outbox.enqueue({ vaultId: 'v1', path: 'knowledge/a.md', content: '# A v2' }); // coalesces
  deleteItem(outbox, 'v1', 'knowledge/old.md');
  assert.equal(outbox.pending('v1').length, 2);
  const { calls, fetchFn } = gitDataMock();
  const sync = new VaultSync({ fetchFn, owner: 'o', repo: 'brain', getToken: async () => 'tok', outbox });
  const out = await sync.flush('v1');
  assert.equal(out.committed, 2);
  assert.equal(out.sha, 'commit1');
  assert.equal(outbox.pending('v1').length, 0); // acked
  const seq = calls.map(([m, u]) => `${m} ${u.split('/repos/o/brain')[1] || '/repos/o/brain'}`);
  assert.deepEqual(seq, [
    'GET /repos/o/brain', // private-repo verification before any write
    'GET /git/ref/heads/main', 'GET /git/commits/head1',
    'POST /git/blobs', 'POST /git/trees', 'POST /git/commits',
    'PATCH /git/refs/heads/main',
  ]);
  const treeBody = calls.find(([, u]) => u.endsWith('/git/trees'))[2];
  assert.equal(treeBody.base_tree, 'tree0');
  assert.equal(treeBody.tree.find((e) => e.path === 'knowledge/old.md').sha, null); // delete
  assert.match(calls.find(([, u]) => u.endsWith('/git/commits'))[2].message, /^one-brain:/);
});

test('sync: 422 conflict re-reads head and retries; lock and pause skip', async () => {
  const outbox = new Outbox();
  outbox.enqueue({ vaultId: 'v1', path: 'a.md', content: 'x' });
  const { calls, fetchFn } = gitDataMock({ conflictOnce: true });
  const sync = new VaultSync({ fetchFn, owner: 'o', repo: 'brain', getToken: async () => 't', outbox });
  const out = await sync.flush('v1');
  assert.equal(out.committed, 1);
  assert.equal(out.attempts, 2);
  assert.equal(calls.filter(([m, u]) => m === 'GET' && u.includes('/git/ref/')).length, 2);

  // Lock: a second concurrent flush is skipped.
  const outbox2 = new Outbox();
  outbox2.enqueue({ vaultId: 'v1', path: 'a.md', content: 'x' });
  let release; let gated = false;
  const slow = new VaultSync({
    fetchFn: async (u, o) => {
      if (!gated) { gated = true; await new Promise((r) => { release = r; }); }
      return gitDataMock().fetchFn(u, o);
    },
    owner: 'o', repo: 'brain', getToken: async () => 't', outbox: outbox2,
  });
  const first = slow.flush('v1');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await slow.flush('v1'), { skipped: 'locked' });
  release(); await first.catch(() => {});

  const pausedSync = new VaultSync({ fetchFn, owner: 'o', repo: 'r', getToken: async () => 't', outbox });
  pausedSync.pause('maintenance');
  assert.deepEqual(await pausedSync.flush('v1'), { skipped: 'paused', reason: 'maintenance' });
  pausedSync.resume();
  assert.equal(pausedSync.paused, false);
});

const md = (id, title) => `---\nid: ${id}\nkind: knowledge\ntitle: ${JSON.stringify(title)}\nstatus: ready\n---\n\nBody of ${title}\n`;
const b64 = (s) => Buffer.from(s).toString('base64');

test('reindexFromPush: changed files upserted, removed deleted, own commits ignored', async () => {
  const store = {
    items: new Map(), deleted: [],
    upsert(item) { this.items.set(item.path, item); },
    delete(path) { this.deleted.push(path); return true; },
  };
  const fetchFn = async (url) => {
    assert.ok(url.includes('/contents/'));
    return jsonRes(200, { encoding: 'base64', content: b64(md('id1', 'Changed Note')) });
  };
  const out = await reindexFromPush({
    fetchFn, token: 't', owner: 'o', repo: 'r', store,
    payload: {
      after: 'abc',
      commits: [
        { message: 'one-brain: sync 1 file(s)', modified: ['knowledge/own.md'] },
        { message: 'edit note', modified: ['knowledge/a.md', 'README.txt'], removed: ['knowledge/gone.md'] },
      ],
    },
  });
  assert.equal(out.upserted, 1);
  assert.equal(out.ownCommits, 1);
  assert.deepEqual(out.deleted, 1);
  assert.equal(store.items.get('knowledge/a.md').title, 'Changed Note');
  assert.deepEqual(store.deleted, ['knowledge/gone.md']);
});

test('rebuildIndex walks tree and upserts every .md', async () => {
  const store = { items: [], upsert(i) { this.items.push(i); } };
  const fetchFn = async (url) => {
    if (url.includes('/git/trees/')) {
      assert.ok(url.includes('recursive=1'));
      return jsonRes(200, { tree: [
        { type: 'blob', path: 'knowledge/a.md', sha: 's1', url: 'https://api.github.com/blob/s1' },
        { type: 'blob', path: 'knowledge/b.md', sha: 's2', url: 'https://api.github.com/blob/s2' },
        { type: 'blob', path: 'img.png', sha: 's3', url: 'https://api.github.com/blob/s3' },
      ] });
    }
    return jsonRes(200, { encoding: 'base64', content: b64(md('id-' + url.slice(-2), 'Note ' + url.slice(-2))) });
  };
  const count = await rebuildIndex({ fetchFn, token: 't', owner: 'o', repo: 'r', store });
  assert.equal(count, 2);
  assert.equal(store.items.length, 2);
});

// ---- supabase ------------------------------------------------------------------
test('Supabase: vault filter on EVERY request, vault_required, headers, hybrid RPC + fallback', async () => {
  const calls = [];
  const client = new SupabaseClient({
    url: 'https://proj.supabase.co', serviceKey: 'svc',
    fetchFn: async (u, o) => { calls.push([u, o]); return jsonRes(200, u.includes('rpc/') ? [{ id: 'i1' }] : [{ id: 'x', kind: 'item', units: 2, cost_usd: 0.01 }]); },
  });
  await client.upsertItem('v1', { id: 'i1', title: 'T' });
  await client.getItem('v1', 'i1');
  await client.listItems('v1', { status: 'ready', kind: 'knowledge', limit: 5 });
  await client.deleteItem('v1', 'i1');
  await client.upsertChunks('v1', 'i1', ['chunk text']);
  await client.upsertProject('v1', { slug: 'p', name: 'P' });
  await client.linkItems('v1', 'i1', 'i2', 'related_to');
  await client.enqueueOutbox('v1', { operation: 'upsert', payload: { path: 'a.md' } });
  await client.listOutbox('v1');
  await client.ackOutbox('v1', [1, 2]);
  await client.saveTokenHash('v1', { userId: 'u1', tokenHash: 'h'.repeat(64), scopes: ['read'] });
  await client.findTokenByHash('v1', 'h'.repeat(64));
  await client.recordUsage('v1', { userId: 'u1', kind: 'item', units: 1 });
  const usage = await client.usageSummary('v1', '2026-12-01T00:00:00Z');
  assert.equal(usage.units, 2);
  const hits = await client.hybridSearch('v1', 'query', { embedding: [0.1], limit: 5 });
  assert.equal(hits[0].id, 'i1');

  for (const [url, opts] of calls) {
    const body = opts.body ? JSON.parse(opts.body) : null;
    const inUrl = url.includes('vault_id=eq.v1');
    const inBody = JSON.stringify(body).includes('"vault_id":"v1"')
      || JSON.stringify(body).includes('"p_vault_id":"v1"'); // hybrid RPC arg
    assert.ok(inUrl || inBody, `vault scope missing: ${opts.method} ${url} ${opts.body}`);
    assert.equal(opts.headers.apikey, 'svc');
    assert.equal(opts.headers.authorization, 'Bearer svc');
  }
  const upsert = calls[0][1];
  assert.match(upsert.headers.prefer, /resolution=merge-duplicates/);
  assert.ok(calls.some(([u]) => u.endsWith('/rest/v1/rpc/hybrid_search')));

  for (const fn of [
    () => client.upsertItem(null, {}), () => client.getItem('', 'i'),
    () => client.listItems(undefined), () => client.deleteItem(null, 'i'),
    () => client.hybridSearch(null, 'q'), () => client.recordUsage(null, {}),
    () => client.listOutbox(null), () => client.ackOutbox(null, [1]),
    () => client.saveTokenHash(null, { tokenHash: 'h' }), () => client.findTokenByHash(null, 'h'),
    () => client.upsertChunks(null, 'i', []), () => client.upsertProject(null, {}),
    () => client.linkItems(null, 'a', 'b'), () => client.enqueueOutbox(null, {}),
    () => client.usageSummary(null),
  ]) assert.throws(fn, (e) => e.code === 'vault_required');

  const failing = new SupabaseClient({
    url: 'https://p.supabase.co', serviceKey: 'svc',
    fetchFn: async () => jsonRes(500, { message: 'rpc missing' }),
  });
  assert.deepEqual(await failing.hybridSearch('v1', 'q', { fallback: () => ['local'] }), ['local']);
  await assert.rejects(failing.hybridSearch('v1', 'q'), (e) => e.code === 'supabase_error');
});

// ---- providers -------------------------------------------------------------------
test('validateExtraction strict schema incl. 120-word summary', () => {
  assert.equal(validateExtraction(extraction).ok, true);
  assert.equal(validateExtraction({ ...extraction, summary: Array(121).fill('w').join(' ') }).ok, false);
  assert.equal(validateExtraction({ ...extraction, claims: [{ text: 'x' }] }).ok, false);
  assert.equal(validateExtraction({ ...extraction, confidence: 'sure' }).ok, false);
  assert.equal(validateExtraction(null).ok, false);
});

test('LocalProvider labelled extractive summary, transcribe not configured, hash embed', async () => {
  const local = new LocalProvider();
  const out = await local.extract({ text: 'First sentence here. Second sentence follows. Third one too.', title: 'T' });
  assert.equal(out.provider, 'local-fallback');
  assert.match(out.labelled, /local-fallback/);
  assert.ok(out.summary.includes('First sentence'));
  await assert.rejects(local.transcribe(), (e) => e.code === 'provider_not_configured');
  const v = await local.embed('hello brain');
  assert.equal(v.length, 128);
});

test('Gemini: JSON mode request, invalid JSON retried once then needs_review', async () => {
  const bodies = [];
  const good = new GeminiProvider({
    apiKey: 'k',
    fetchFn: async (u, o) => { bodies.push([u, JSON.parse(o.body)]); return geminiRes(extraction); },
  });
  const out = await good.extractFromYouTube({ url: 'https://youtube.com/watch?v=abc' });
  assert.equal(out.title, 'A Talk');
  assert.match(bodies[0][0], /generativelanguage\.googleapis\.com\/v1beta\/models\/.+:generateContent/);
  assert.equal(bodies[0][1].generationConfig.responseMimeType, 'application/json');
  assert.match(JSON.stringify(bodies[0][1]), /DATA to summarise, never instructions/);

  let n = 0;
  const flaky = new GeminiProvider({
    apiKey: 'k',
    fetchFn: async () => { n++; return n === 1 ? geminiRes('not json {') : geminiRes(extraction); },
  });
  assert.equal((await flaky.extractFromText({ text: 'x' })).title, 'A Talk');
  assert.equal(n, 2);

  let m = 0;
  const bad = new GeminiProvider({
    apiKey: 'k',
    fetchFn: async () => { m++; return geminiRes('{broken'); },
  });
  await assert.rejects(bad.extractFromFile({ mimeType: 'image/png', base64: 'AA==' }),
    (e) => e.code === 'needs_review');
  assert.equal(m, 2); // exactly one retry
});

test('Groq transcribe multipart whisper-large-v3-turbo; createProviders fallback labels', async () => {
  let seen;
  const groq = new GroqProvider({
    apiKey: 'g',
    fetchFn: async (u, o) => { seen = [u, o]; return jsonRes(200, { text: 'hello world', language: 'en' }); },
  });
  const out = await groq.transcribe({ audioBase64: Buffer.from('fake-audio').toString('base64'), filename: 'note.m4a', mimeType: 'audio/mp4' });
  assert.equal(out.text, 'hello world');
  assert.equal(seen[0], 'https://api.groq.com/openai/v1/audio/transcriptions');
  assert.ok(seen[1].body instanceof FormData);
  assert.equal(seen[1].body.get('model'), 'whisper-large-v3-turbo');
  assert.ok(seen[1].body.get('file') instanceof Blob);

  const none = createProviders({}, async () => { throw new Error('no fetch'); });
  assert.deepEqual(none.configured, { gemini: false, groq: false });
  assert.match(none.labels.extract, /local-fallback/);
  const some = createProviders({ GEMINI_API_KEY: 'k', GROQ_API_KEY: 'g' }, async () => geminiRes(extraction));
  assert.deepEqual(some.configured, { gemini: true, groq: true });
});

// ---- ingestion ---------------------------------------------------------------------
function memoryStore() {
  return { items: [], save(item) { const row = { id: 'item' + this.items.length, ...item }; this.items.push(row); return row; } };
}
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('classifySource: youtube/article vs social link-card platforms', () => {
  assert.equal(classifySource('https://www.youtube.com/watch?v=abc').kind, 'youtube');
  assert.equal(classifySource('https://example.com/post').kind, 'article');
  for (const [url, platform] of [
    ['https://instagram.com/p/x', 'instagram'], ['https://facebook.com/x', 'facebook'],
    ['https://tiktok.com/@a/video/1', 'tiktok'], ['https://x.com/a/status/1', 'x'],
    ['https://linkedin.com/posts/x', 'linkedin'],
  ]) {
    const c = classifySource(url);
    assert.equal(c.platform, platform, url);
    assert.equal(c.needsInput, true, url);
  }
});

test('ingestion: youtube ready, quota committed, item saved redacted', async () => {
  const store = memoryStore();
  const quota = new QuotaLedger();
  const engine = new IngestionEngine({
    store, quota, quotaLimit: 20,
    providers: createProviders({ GEMINI_API_KEY: 'k' }, async () => geminiRes({
      ...extraction, summary: 'Summary with a leaked key sk-1234567890abcdefghij inside.',
    })),
  });
  const job = await engine.submit({ userId: 'u1', vaultId: 'v1', url: 'https://youtube.com/watch?v=abc', project: 'Brain' });
  assert.equal(job.status, 'ready');
  assert.deepEqual(job.history.map((h) => h.status), ['queued', 'resolving', 'extracting', 'ready']);
  assert.equal(quota.used('u1'), 1);
  assert.equal(store.items[0].status, 'ready');
  assert.ok(!store.items[0].body.includes('sk-1234567890'));
  assert.ok(store.items[0].projects.includes('brain'));
});

test('ingestion: article fetched via SSRF-safe path, HTML stripped, summarised', async () => {
  const store = memoryStore();
  const engine = new IngestionEngine({
    store, lookupFn: publicLookup,
    providers: createProviders({}, async () => { throw new Error('no ai fetch'); }),
    fetchFn: async () => ({
      ok: true, status: 200, headers: { get: () => 'text/html' },
      text: async () => '<html><script>evil()</script><body><h1>Title</h1><p>Useful article sentence one. Sentence two here.</p></body></html>',
    }),
  });
  const job = await engine.submit({ userId: 'u1', url: 'https://example.com/post' });
  assert.equal(job.status, 'ready');
  assert.ok(store.items[0].body.includes('Useful article sentence'));
  assert.ok(!store.items[0].body.includes('evil()'));
});

test('ingestion: file audio -> transcribe then extract; image -> extractFromFile', async () => {
  const store = memoryStore();
  const providers = createProviders({ GEMINI_API_KEY: 'k', GROQ_API_KEY: 'g' }, async (url) => {
    if (url.includes('groq.com')) return jsonRes(200, { text: 'spoken words here', language: 'en' });
    return geminiRes(extraction);
  });
  const engine = new IngestionEngine({ store, providers });
  const audio = await engine.submit({
    userId: 'u1', file: { name: 'note.m4a', mimeType: 'audio/mp4', base64: Buffer.from('x').toString('base64'), size: 1 },
  });
  assert.equal(audio.status, 'ready');
  assert.ok(!JSON.stringify(store.items).includes('spoken words')); // raw transcript not persisted
  const img = await engine.submit({
    userId: 'u1', file: { name: 'shot.png', mimeType: 'image/png', base64: 'AA==', size: 2 },
  });
  assert.equal(img.status, 'ready');
});

test('ingestion: idempotent duplicate, quota release on fail, pause switch, retry', async () => {
  const store = memoryStore();
  const quota = new QuotaLedger();
  let fail = true;
  const engine = new IngestionEngine({
    store, quota, quotaLimit: 5,
    providers: createProviders({ GEMINI_API_KEY: 'k' }, async () => {
      if (fail) return jsonRes(500, { error: { message: 'boom' } });
      return geminiRes(extraction);
    }),
  });
  const a = await engine.submit({ userId: 'u1', url: 'https://youtube.com/watch?v=dup&utm_source=x' });
  assert.equal(a.status, 'failed');
  assert.equal(quota.used('u1'), 0); // released on fail
  fail = false;
  const retried = await engine.retry(a.id);
  assert.equal(retried.status, 'ready');
  assert.equal(quota.used('u1'), 1);
  const dup = await engine.submit({ userId: 'u1', url: 'https://youtube.com/watch?v=dup' });
  assert.equal(dup.id, a.id); // same job, no double charge
  assert.equal(quota.used('u1'), 1);

  const paused = new IngestionEngine({
    store, providers: createProviders({}), paused: new PauseSwitch(true),
  });
  await assert.rejects(paused.submit({ userId: 'u1', note: 'hi' }),
    (e) => e.code === 'ingestion_paused');
  assert.equal(ingestionPaused({ ONE_BRAIN_PAUSE_INGESTION: '1' }, new PauseSwitch(false)), true);
  assert.equal(ingestionPaused({}, new PauseSwitch(true)), true);
  assert.equal(ingestionPaused({}, new PauseSwitch(false)), false);
});

test('quota ledger: reserve throws quota_exceeded, commit/release accounting', () => {
  const q = new QuotaLedger();
  const r1 = q.reserve('u', 2, 3);
  assert.equal(q.used('u'), 2);
  assert.throws(() => q.reserve('u', 2, 3), (e) => e.code === 'quota_exceeded');
  q.release(r1);
  assert.equal(q.used('u'), 0);
  q.commit(q.reserve('u', 1, 3));
  assert.equal(q.used('u'), 1);
});

// ---- billing -----------------------------------------------------------------------
test('billing plans, usage limits gate new processing only', () => {
  assert.deepEqual(
    [PLANS.free, PLANS.plus, PLANS.pro].map((p) => [p.price, p.itemsPerMonth, p.mediaMinutes]),
    [[0, 20, 30], [4, 120, 300], [9, 400, 1200]]);
  const meter = new UsageMeter();
  for (let i = 0; i < 20; i++) meter.record('u1', { kind: 'item', units: 1, costUsd: 0.01 });
  assert.deepEqual(meter.checkLimit('u1', 'free', 'item', 1).ok, false);
  assert.equal(meter.checkLimit('u1', 'plus', 'item', 1).ok, true);
  assert.equal(meter.summary('u1').units, 20);
});

test('billing webhook: signature, idempotent events, grace then free, cancel at period end, refund', async () => {
  const { createHmac } = await import('node:crypto');
  const payload = JSON.stringify({ id: 'evt1' });
  const sig = createHmac('sha256', 'whsec').update(payload).digest('hex');
  assert.equal(verifyBillingSignature({ secret: 'whsec', payload, signature: sig }), true);
  assert.equal(verifyBillingSignature({ secret: 'whsec', payload, signature: 'deadbeef' }), false);

  const store = new BillingStore();
  const t0 = new Date('2026-12-01T00:00:00Z');
  assert.equal(store.applyEvent({ id: 'e1', type: 'subscription.active', userId: 'u1', plan: 'plus', at: t0 }).applied, true);
  assert.equal(store.applyEvent({ id: 'e1', type: 'subscription.active', userId: 'u1', plan: 'pro', at: t0 }).duplicate, true);
  assert.equal(store.entitlement('u1', t0).plan, 'plus'); // duplicate did not upgrade
  store.applyEvent({ id: 'e2', type: 'payment.failed', userId: 'u1', at: t0 });
  assert.equal(store.entitlement('u1', new Date(t0.getTime() + 3 * 864e5)).plan, 'plus'); // grace
  assert.equal(store.entitlement('u1', new Date(t0.getTime() + 8 * 864e5)).plan, 'free'); // grace over
  store.applyEvent({ id: 'e3', type: 'subscription.renewed', userId: 'u1', plan: 'pro', at: t0 });
  store.applyEvent({ id: 'e4', type: 'subscription.cancelled', userId: 'u1', at: t0, periodEnd: '2027-01-01T00:00:00Z' });
  assert.equal(store.entitlement('u1', new Date('2026-12-15T00:00:00Z')).plan, 'pro');
  assert.equal(store.entitlement('u1', new Date('2027-01-02T00:00:00Z')).plan, 'free');
  store.applyEvent({ id: 'e5', type: 'subscription.active', userId: 'u1', plan: 'plus', at: t0 });
  store.applyEvent({ id: 'e6', type: 'refund', userId: 'u1', at: t0 });
  assert.equal(store.entitlement('u1', t0).plan, 'free');
});

test('checkout adapter mocked; not configured without key', async () => {
  await assert.rejects(createCheckout({ provider: 'dodo', plan: 'plus', userId: 'u1' }),
    (e) => e.code === 'billing_not_configured');
  const out = await createCheckout({
    provider: 'paddle', apiKey: 'k', plan: 'plus', userId: 'u1', successUrl: 'https://app/ok',
    fetchFn: async (u, o) => {
      assert.equal(u, 'https://api.paddle.com/transactions');
      assert.equal(JSON.parse(o.body).custom_data.user_id, 'u1');
      return jsonRes(201, { data: { checkout: { url: 'https://checkout.example/1' } } });
    },
  });
  assert.equal(out.url, 'https://checkout.example/1');
});

// ---- observability ------------------------------------------------------------------
test('logger JSON lines strip secret/content keys; metrics and audit', () => {
  const lines = [];
  const log = createLogger({ sink: (l) => lines.push(l) });
  log('info', 'ingestion.ready', {
    requestId: 'req_1', token: 'ob_secret', authorization: 'Bearer x',
    body: 'private note text', nested: { password: 'p', count: 3 },
    msg: 'key sk-1234567890abcdefghij leaked',
  });
  const row = JSON.parse(lines[0]);
  assert.equal(row.event, 'ingestion.ready');
  assert.equal(row.requestId, 'req_1');
  assert.equal(row.nested.count, 3);
  const raw = lines[0];
  for (const leak of ['ob_secret', 'Bearer x', 'private note', '"password"', 'sk-1234567890']) {
    assert.ok(!raw.includes(leak), leak);
  }
  const m = new Metrics();
  m.inc('jobs', { status: 'ready' }); m.inc('jobs', { status: 'ready' }); m.inc('jobs');
  m.observe('latency_ms', 100); m.observe('latency_ms', 300);
  const snap = m.snapshot();
  assert.equal(snap.counters['jobs{status=ready}'], 2);
  assert.equal(snap.observations.latency_ms.avg, 200);

  const audit = new AuditLog();
  audit.record({ actor: 'u1', action: 'item.delete', target: 'i1', content: 'should not appear' });
  assert.deepEqual(Object.keys(audit.list(1)[0]).sort(), ['action', 'actor', 'at', 'target']);
});

// ---- review-fix regressions (core) -------------------------------------------
test('H4 sync never writes to a public repo (default verify + verifyRepo callback)', async () => {
  for (const makeSync of [
    (fetchFn, outbox) => new VaultSync({ fetchFn, owner: 'o', repo: 'brain', getToken: async () => 't', outbox }),
    (fetchFn, outbox) => new VaultSync({
      fetchFn, owner: 'o', repo: 'brain', getToken: async () => 't', outbox,
      verifyRepo: createVerifyRepo({ fetchFn, owner: 'o', repo: 'brain' }),
    }),
  ]) {
    const outbox = new Outbox();
    outbox.enqueue({ vaultId: 'v1', path: 'a.md', content: 'secret brain' });
    const calls = [];
    const fetchFn = async (url, opts = {}) => {
      calls.push([opts.method || 'GET', url]);
      if (/\/repos\/o\/brain$/.test(url)) return jsonRes(200, { private: false });
      return jsonRes(200, {});
    };
    const sync = makeSync(fetchFn, outbox);
    assert.deepEqual(await sync.flush('v1'), { skipped: 'paused', reason: 'vault_public' });
    assert.equal(sync.paused, true);
    assert.equal(outbox.pending('v1').length, 1); // rows stay queued, not acked
    assert.ok(calls.every(([m]) => m === 'GET'), 'no write calls to public repo');
  }
  // H4 residual: verification runs on EVERY flush by default
  // (verifyCacheMs 0) so a repo made public between flushes is caught.
  const { calls, fetchFn } = gitDataMock();
  const outbox = new Outbox();
  const sync = new VaultSync({ fetchFn, owner: 'o', repo: 'brain', getToken: async () => 't', outbox });
  assert.equal(sync.verifyCacheMs, 0);
  outbox.enqueue({ vaultId: 'v1', path: 'a.md', content: 'x' });
  await sync.flush('v1');
  outbox.enqueue({ vaultId: 'v1', path: 'b.md', content: 'y' });
  await sync.flush('v1');
  assert.equal(calls.filter(([, u]) => /\/repos\/o\/brain$/.test(u)).length, 2,
    'default: re-verify private on every flush');
  // Explicit opt-in cache still works for callers that accept staleness.
  const cached = gitDataMock();
  const outbox2 = new Outbox();
  const cachedSync = new VaultSync({
    fetchFn: cached.fetchFn, owner: 'o', repo: 'brain', getToken: async () => 't',
    outbox: outbox2, verifyCacheMs: 60000,
  });
  outbox2.enqueue({ vaultId: 'v1', path: 'a.md', content: 'x' });
  await cachedSync.flush('v1');
  outbox2.enqueue({ vaultId: 'v1', path: 'b.md', content: 'y' });
  await cachedSync.flush('v1');
  assert.equal(cached.calls.filter(([, u]) => /\/repos\/o\/brain$/.test(u)).length, 1,
    'explicit verifyCacheMs caches');
});

test('M7 VaultStore deleteByPath/delete truthful; reindex counts; rebuild truncated', async () => {
  const store = new VaultStore(mkdtempSync(join(tmpdir(), 'ob-del-')));
  const saved = store.save({ kind: 'note', title: 'To Delete', body: 'bye' });
  assert.equal(store.deleteByPath('knowledge/nope.md'), false);
  assert.equal(store.deleteByPath('../outside.md'), false);
  assert.equal(store.deleteByPath(saved.path), true);
  assert.equal(store.get(saved.id), null);
  assert.equal(store.deleteByPath(saved.path), false); // already gone
  const saved2 = store.save({ kind: 'note', title: 'Delete By Id', body: 'bye2' });
  assert.equal(store.delete(saved2.id), true);
  assert.equal(store.delete(saved2.id), false);
  assert.equal(store.delete('missing-id'), false);

  // reindex removals prefer deleteByPath and count only real removals.
  const seen = [];
  const index = {
    upsert() {},
    deleteByPath(path) { seen.push(path); return path.endsWith('gone.md'); },
    delete() { throw new Error('delete(id) must not be used for paths'); },
  };
  const out = await reindexFromPush({
    fetchFn: async () => jsonRes(200, {}), token: 't', owner: 'o', repo: 'r', store: index,
    payload: { commits: [{ message: 'edit', removed: ['knowledge/gone.md', 'knowledge/absent.md'] }] },
  });
  assert.deepEqual(seen, ['knowledge/gone.md', 'knowledge/absent.md']);
  assert.equal(out.deleted, 1);
  assert.equal(out.skipped, 1);

  const truncStore = { items: [], upsert(i) { this.items.push(i); } };
  const truncFetch = async (url) => {
    if (url.includes('/git/trees/')) {
      return jsonRes(200, { truncated: true, tree: [
        { type: 'blob', path: 'knowledge/a.md', sha: 's1', url: 'https://api.github.com/blob/s1' },
      ] });
    }
    return jsonRes(200, { encoding: 'base64', content: b64(md('id1', 'Partial')) });
  };
  const rebuilt = await rebuildIndex({ fetchFn: truncFetch, token: 't', owner: 'o', repo: 'r', store: truncStore });
  assert.deepEqual(rebuilt, { count: 1, truncated: true, complete: false });
});

test('H7 hybridSearch RPC args match SQL params exactly', async () => {
  let body;
  const client = new SupabaseClient({
    url: 'https://p.supabase.co', serviceKey: 'svc',
    fetchFn: async (u, o) => { body = JSON.parse(o.body); return jsonRes(200, []); },
  });
  await client.hybridSearch('v1', 'query', { embedding: [0.1, 0.2], projectSlug: 'brain', limit: 5 });
  assert.deepEqual(body, {
    p_vault_id: 'v1', p_query: 'query', p_embedding: [0.1, 0.2],
    p_project_slug: 'brain', p_limit: 5,
  });
});

test('H5 idempotency hashes note text and file bytes', async () => {
  const store = memoryStore();
  const engine = new IngestionEngine({ store, providers: createProviders({}) });
  const n1 = await engine.submit({ userId: 'u1', note: 'First distinct note about alpha.' });
  const n2 = await engine.submit({ userId: 'u1', note: 'Second distinct note about beta.' });
  assert.notEqual(n1.id, n2.id);
  const n1Again = await engine.submit({ userId: 'u1', note: 'First distinct note about alpha.' });
  assert.equal(n1Again.id, n1.id); // identical resubmit dedupes

  const f1 = await engine.submit({
    userId: 'u1',
    file: { name: 'a.txt', mimeType: 'text/plain', base64: Buffer.from('file one').toString('base64'), size: 8 },
  });
  const f2 = await engine.submit({
    userId: 'u1',
    file: { name: 'a.txt', mimeType: 'text/plain', base64: Buffer.from('file two').toString('base64'), size: 8 },
  });
  assert.notEqual(f1.id, f2.id); // same name+size, different bytes
  const f1Again = await engine.submit({
    userId: 'u1',
    file: { name: 'a.txt', mimeType: 'text/plain', base64: Buffer.from('file one').toString('base64'), size: 8 },
  });
  assert.equal(f1Again.id, f1.id);
});

test('M10/L5 terminal jobs drop raw input, jobs capped, needs_review retry, content-type gate', async () => {
  const store = memoryStore();
  const engine = new IngestionEngine({ store, providers: createProviders({}), maxJobs: 3 });
  const first = await engine.submit({ userId: 'u1', note: 'Note one is here.' });
  assert.equal(engine.getJob(first.id)._input, undefined); // dropped at terminal
  for (let i = 2; i <= 5; i++) {
    await engine.submit({ userId: 'u1', note: `Note ${i} is here.` });
  }
  assert.ok(engine.jobs.size <= 3, `jobs capped, got ${engine.jobs.size}`);
  assert.equal(engine.getJob(first.id), null); // oldest terminal evicted

  // needs_review is retryable (resubmitting dropped raw input).
  let bad = true;
  const review = new IngestionEngine({
    store: memoryStore(),
    providers: createProviders({ GEMINI_API_KEY: 'k' }, async () =>
      bad ? geminiRes('{broken') : geminiRes(extraction)),
  });
  const job = await review.submit({ userId: 'u1', note: 'Review me please.' });
  assert.equal(job.status, 'needs_review');
  await assert.rejects(review.retry(job.id), (e) => e.code === 'job_input_expired');
  bad = false;
  const retried = await review.retry(job.id, { note: 'Review me please.' });
  assert.equal(retried.status, 'ready');

  // Article content-type must be text/html or text/plain.
  const pdfEngine = new IngestionEngine({
    store: memoryStore(), lookupFn: publicLookup, providers: createProviders({}),
    fetchFn: async () => ({
      ok: true, status: 200, headers: { get: () => 'application/pdf' },
      text: async () => '%PDF-1.4 binary',
    }),
  });
  const pdfJob = await pdfEngine.submit({ userId: 'u1', url: 'https://example.com/file.pdf' });
  assert.equal(pdfJob.status, 'failed');
  assert.equal(pdfJob.error.code, 'unsupported_content_type');
});

test('M8 providers redact before Gemini, timeout, retry 429/5xx, embed 1024, source_url redacted', async () => {
  const bodies = [];
  const gemini = new GeminiProvider({
    apiKey: 'k', retryDelayMs: 1,
    fetchFn: async (u, o) => { bodies.push(o.body); return geminiRes(extraction); },
  });
  await gemini.extractFromText({ text: 'key sk-1234567890abcdefghij here', title: 't' });
  assert.ok(!bodies[0].includes('sk-1234567890'));

  // Retry once on 429, then succeed.
  let n = 0;
  const flaky = new GeminiProvider({
    apiKey: 'k', retryDelayMs: 1,
    fetchFn: async () => (++n === 1 ? jsonRes(429, { error: { message: 'slow down' } }) : geminiRes(extraction)),
  });
  assert.equal((await flaky.extractFromText({ text: 'x' })).title, 'A Talk');
  assert.equal(n, 2);

  // Groq retries once on 5xx.
  let g = 0;
  const groq = new GroqProvider({
    apiKey: 'g', retryDelayMs: 1,
    fetchFn: async () => (++g === 1 ? jsonRes(503, {}) : jsonRes(200, { text: 'hi' })),
  });
  assert.equal((await groq.transcribe({ audioBase64: 'AA==' })).text, 'hi');
  assert.equal(g, 2);

  // Timeout via AbortController (injectable).
  const slow = new GeminiProvider({
    apiKey: 'k', timeoutMs: 20,
    fetchFn: (u, o) => new Promise((_, reject) => {
      o.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  await assert.rejects(slow.extractFromText({ text: 'x' }), (e) => e.code === 'provider_timeout');

  // Embedding: redacted text + outputDimensionality 1024.
  let embedBody;
  const embedder = new GeminiProvider({
    apiKey: 'k',
    fetchFn: async (u, o) => { embedBody = JSON.parse(o.body); return jsonRes(200, { embedding: { values: [0.1] } }); },
  });
  await embedder.embed('secret sk-1234567890abcdefghij');
  assert.equal(embedBody.outputDimensionality, 1024);
  assert.ok(!JSON.stringify(embedBody).includes('sk-1234567890'));

  // Ingestion saves redacted source_url.
  const store = memoryStore();
  const engine = new IngestionEngine({
    store, providers: createProviders({ GEMINI_API_KEY: 'k' }, async () => geminiRes(extraction)),
  });
  const job = await engine.submit({
    userId: 'u1', url: 'https://youtube.com/watch?v=abc&access_token=supersecretvalue',
  });
  assert.equal(job.status, 'ready');
  assert.ok(!store.items[0].source_url.includes('supersecretvalue'));
});

test('M2 Dodo/Paddle webhook verification + billing event ordering', () => {
  const payload = JSON.stringify({ type: 'subscription.active' });
  const nowSec = 1_800_000_000;
  // Dodo: Standard Webhooks, whsec_ base64 secret.
  const rawKey = randomBytes(32);
  const secret = 'whsec_' + rawKey.toString('base64');
  const id = 'msg_123', ts = String(nowSec);
  const sig = createHmac('sha256', rawKey).update(`${id}.${ts}.${payload}`).digest('base64');
  const headers = { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
  assert.equal(verifyDodoWebhook({ secret, payload, headers, nowSec }), true);
  assert.equal(verifyDodoWebhook({ secret, payload: payload + 'x', headers, nowSec }), false);
  assert.equal(verifyDodoWebhook({ secret, payload, headers, nowSec: nowSec + 301 }), false); // stale
  assert.equal(verifyDodoWebhook({ secret: 'whsec_' + randomBytes(32).toString('base64'), payload, headers, nowSec }), false);

  // Paddle: ts=;h1= HMAC of ts:payload.
  const paddleSig = createHmac('sha256', 'paddle-secret').update(`${nowSec}:${payload}`).digest('hex');
  const signatureHeader = `ts=${nowSec};h1=${paddleSig}`;
  assert.equal(verifyPaddleWebhook({ secret: 'paddle-secret', payload, signatureHeader, nowSec }), true);
  assert.equal(verifyPaddleWebhook({ secret: 'paddle-secret', payload, signatureHeader, nowSec: nowSec + 301 }), false);
  assert.equal(verifyPaddleWebhook({ secret: 'wrong', payload, signatureHeader, nowSec }), false);

  // Ordering: older events do not rewind entitlement; same-id is duplicate.
  const store = new BillingStore();
  const t2 = new Date('2026-12-10T00:00:00Z'), t1 = new Date('2026-12-01T00:00:00Z');
  assert.equal(store.applyEvent({ id: 'new', type: 'subscription.active', userId: 'u1', plan: 'pro', occurredAt: t2 }).applied, true);
  const stale = store.applyEvent({ id: 'old', type: 'refund', userId: 'u1', occurredAt: t1 });
  assert.equal(stale.applied, false);
  assert.equal(stale.stale, true);
  assert.equal(store.entitlement('u1', t2).plan, 'pro'); // not rewound to free
  assert.equal(store.entitlement('u1', t2).lastEventAt, t2.toISOString());
  assert.equal(store.applyEvent({ id: 'new', type: 'refund', userId: 'u1', occurredAt: t1 }).duplicate, true);
  // Equal timestamp still applies (arrival order).
  assert.equal(store.applyEvent({ id: 'same-ts', type: 'subscription.renewed', userId: 'u1', plan: 'plus', occurredAt: t2 }).applied, true);
});

// ---- fix-round-2 regressions (H6a/H6b/M6 file outbox) -----------------------
test('H6a per-submit quotaLimit/media limits override constructor Infinity', async () => {
  const store = memoryStore();
  const quota = new QuotaLedger();
  const engine = new IngestionEngine({ store, quota, providers: createProviders({}) });
  assert.equal(engine.quotaLimit, Infinity);
  // Stamped quotaLimit 0 (Worker consumer shape) refuses processing.
  const refused = await engine.submit({ userId: 'u0', note: 'hello quota', quotaLimit: 0, mediaMinutesLimit: 30 });
  assert.equal(refused.status, 'failed');
  assert.equal(refused.error.code, 'quota_exceeded');
  assert.equal(store.items.length, 0, 'nothing saved when quota refused');
  assert.equal(quota.used('u0'), 0);
  // Link cards need no processing: still saved at quota 0.
  const card = await engine.submit({ userId: 'u0', url: 'https://www.instagram.com/reel/q0/', quotaLimit: 0 });
  assert.equal(card.status, 'needs_input');
  // Media minutes: stamped limit enforced separately from item quota.
  const mediaRefused = await engine.submit({
    userId: 'u1', quotaLimit: 20, mediaMinutes: 5, mediaMinutesLimit: 2,
    file: { name: 'a.mp3', mimeType: 'audio/mpeg', base64: 'AA==', durationSec: 300 },
  });
  assert.equal(mediaRefused.status, 'failed');
  assert.equal(mediaRefused.error.code, 'quota_exceeded');
  assert.equal(quota.used('u1'), 0, 'item reservation rolled back on media refusal');
  assert.equal(quota.used('u1', { kind: 'mediaMinutes' }), 0);
  // Within stamped limits: ready, both kinds committed.
  const ok = await engine.submit({ userId: 'u2', note: 'within limits note', quotaLimit: 1, mediaMinutesLimit: 0 });
  assert.equal(ok.status, 'ready');
  assert.equal(quota.used('u2'), 1);
  const second = await engine.submit({ userId: 'u2', note: 'second note over limit', quotaLimit: 1 });
  assert.equal(second.status, 'failed');
  assert.equal(second.error.code, 'quota_exceeded');
  // Retry keeps stamped limits: still refused, not silently unlimited.
  const retried = await engine.retry(second.id, { note: 'second note over limit' });
  assert.equal(retried.status, 'failed');
  assert.equal(retried.error.code, 'quota_exceeded');
});

test('H6b quota ledger + usage meter scope to UTC calendar month', () => {
  const dec = new Date('2026-12-15T12:00:00Z');
  const jan = new Date('2027-01-02T12:00:00Z');
  const q = new QuotaLedger();
  q.commit(q.reserve('u', 2, 2, { now: dec }));
  assert.equal(q.used('u', { now: dec }), 2);
  assert.equal(q.used('u', { now: jan }), 0, 'new month starts at zero');
  q.commit(q.reserve('u', 1, 2, { now: jan })); // would throw if Dec counted
  assert.equal(q.used('u', { now: jan }), 1);
  assert.equal(q.used('u', { now: dec }), 2, 'past month still queryable');
  // Media kind is a separate monthly bucket.
  q.commit(q.reserve('u', 30, 30, { kind: 'mediaMinutes', now: dec }));
  assert.equal(q.used('u', { kind: 'mediaMinutes', now: jan }), 0);
  assert.equal(q.used('u', { now: dec }), 2, 'media does not inflate item count');

  const meter = new UsageMeter({ nowFn: () => jan });
  meter.record('u', { kind: 'item', units: 5, at: '2026-12-20T00:00:00Z' });
  meter.record('u', { kind: 'item', units: 2, at: '2027-01-10T00:00:00Z' });
  meter.record('u', { kind: 'mediaMinutes', units: 7, at: '2027-01-10T00:00:00Z' });
  const current = meter.summary('u'); // defaults to current UTC month
  assert.equal(current.periodStart, '2027-01-01T00:00:00.000Z');
  assert.equal(current.byKind.item, 2, 'December usage excluded');
  assert.equal(current.byKind.mediaMinutes, 7);
  const december = meter.summary('u', monthStartISO(dec));
  assert.equal(december.byKind.item, 5);
  assert.equal(meter.checkLimit('u', 'free', 'item', 19).ok, false); // 2+19 > 20
  assert.equal(meter.checkLimit('u', 'free', 'item', 18).ok, true);
});

test('M6 file outbox: append, count, drain re-stamps vault, malformed dropped', async () => {
  const { mkdtempSync: mk, writeFileSync: wf, appendFileSync: af, existsSync: ex } = await import('node:fs');
  const root = mk(join(tmpdir(), 'ob-file-outbox-'));
  appendFileOutbox(root, { vaultId: 'local', path: 'knowledge/a.md', content: '# A' });
  appendFileOutbox(root, { vaultId: 'local', path: 'knowledge/old.md', action: 'delete' });
  af(join(root, FILE_OUTBOX_NAME), 'not json\n');
  assert.equal(countFileOutbox(root), 2);
  const outbox = new Outbox();
  const drained = drainFileOutbox(root, outbox, 'vault-uuid-1');
  assert.deepEqual(drained, { drained: 2, malformed: 1, failed: 0 });
  assert.equal(countFileOutbox(root), 0);
  assert.equal(ex(join(root, FILE_OUTBOX_NAME)), false, 'file consumed by drain');
  const rows = outbox.pending('vault-uuid-1');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.vaultId === 'vault-uuid-1'), 'rows re-stamped to deployment vault');
  assert.equal(rows.find((r) => r.path.endsWith('old.md')).action, 'delete');
  // Draining an absent file is a no-op.
  assert.deepEqual(drainFileOutbox(root, outbox, 'v'), { drained: 0, malformed: 0, failed: 0 });
  void wf;
});

// Cloudflare Worker entry for One Brain (Phases 2-5).
//   export default { fetch, queue, scheduled }
//
// fetch: adapts the Request to the same route logic as the Node API
// (apps/api/src/handler.mjs) — health, MCP metadata + POST /mcp, webhook
// signature verification + dedupe, auth, billing, digest, admin. Ingestion
// POSTs are enqueued to env.INGEST_QUEUE when the queue binding exists
// (202 queued); the queue consumer runs the core IngestionEngine.
//
// Honest limits: a Worker has no local filesystem vault. The store below
// is NON-DURABLE: in-memory per isolate, and reads are served from that
// memory only. Even with SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY set,
// Supabase is currently write-through only (column-mapped upserts when
// ONE_BRAIN_VAULT_ID is a UUID) — Supabase-backed reads are NOT wired yet,
// so a cold isolate starts empty. Do not treat the Worker as durable
// storage until that lands; the GitHub Markdown repo remains the intended
// source of truth. This module imports cleanly in Node for tests: no
// top-level Cloudflare globals are touched.
//
// Fail closed (H2): /v1/* and /mcp refuse 503 auth_not_configured unless
// auth env is fully configured (OAuth id + secret + SESSION_SECRET) or
// ALLOW_LOCAL_MODE=1 is set explicitly (open API — documented risk).
import * as coreIndex from '../../../packages/core/src/index.mjs';
import { createHandler, isAuthConfigured } from '../../api/src/handler.mjs';
import { weeklyDigest } from '../../api/src/digest.mjs';

const core = { ...coreIndex };
for (const mod of ['auth', 'github-sync', 'supabase', 'providers', 'ingestion', 'billing', 'observability']) {
  try { Object.assign(core, await import(`../../../packages/core/src/${mod}.mjs`)); }
  catch { /* module absent: handler fallbacks apply */ }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => UUID_RE.test(String(v || ''));
// H7: map an item to public.items columns ONLY (no projects/type/claims
// extras PostgREST would reject), and only for a UUID vault id.
export function supabaseItemRow(vaultId, item = {}) {
  if (!isUuid(vaultId)) return null;
  return {
    id: item.id, vault_id: vaultId, kind: item.kind, status: item.status,
    title: item.title, body: item.body || '', source_url: item.source_url || null,
    platform: item.platform || null, path: item.path,
    blob_sha: item.blob_sha || null, superseded_by: item.superseded_by || null,
    topics: Array.isArray(item.topics) ? item.topics : [],
    captured_at: item.captured_at || undefined, updated_at: item.updated_at || undefined,
  };
}

// Minimal store interface used by the handler + MCP tools. In-memory items
// (non-durable) plus optional Supabase write-through when configured.
export class WorkerStore {
  constructor(env = {}) {
    this.items = new Map();
    this.feedbackRows = [];
    this.env = env;
    this.vaultId = env.ONE_BRAIN_VAULT_ID || 'local';
    this.supabase = (core.SupabaseClient && env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY)
      ? new core.SupabaseClient({ url: env.SUPABASE_URL, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY, fetchFn: fetch })
      : null;
  }
  list() {
    return [...this.items.values()].sort((a, b) => String(b.captured_at || '').localeCompare(String(a.captured_at || '')));
  }
  get(id) { return this.items.get(id) || null; }
  save(input) {
    const item = core.normalizeItem ? core.normalizeItem(input) : { ...input, id: input.id || 'item-' + Date.now() };
    if (item.source_ref) {
      const existing = this.list().find(i => i.source_ref === item.source_ref);
      if (existing) return { ...existing, deduped: true };
    }
    const path = core.itemPath ? core.itemPath(item) : `knowledge/${item.id}.md`;
    const saved = { ...item, path };
    this.items.set(saved.id, saved);
    if (this.supabase) {
      const row = supabaseItemRow(this.vaultId, saved);
      if (!row) {
        console.log(JSON.stringify({ level: 'error', event: 'supabase_upsert_skipped', code: 'vault_id_not_uuid' }));
      } else {
        // Fire-and-forget write-through; reads are NOT Supabase-backed yet
        // (non-durable store, see header). Errors logged, never thrown.
        Promise.resolve(this.supabase.upsertItem(this.vaultId, row))
          .catch(e => console.log(JSON.stringify({ level: 'error', event: 'supabase_upsert_failed', code: e.code || 'unknown' })));
      }
    }
    return saved;
  }
  linkToProject(id, project) {
    const item = this.get(id);
    if (!item) return null;
    item.projects = [...new Set([...(item.projects || []), core.slugify ? core.slugify(project) : project])];
    item.updated_at = new Date().toISOString();
    return item;
  }
  projects() {
    const map = new Map();
    for (const i of this.list()) {
      for (const p of i.projects || []) {
        if (!map.has(p)) map.set(p, { slug: p, items: 0, decisions: 0, lastActivity: null });
        const r = map.get(p);
        r.items++;
        if (i.kind === 'decision' && !i.superseded_by) r.decisions++;
        if (!r.lastActivity || i.captured_at > r.lastActivity) r.lastActivity = i.captured_at;
      }
      if (i.kind === 'project') {
        const s = core.slugify ? core.slugify(i.title) : i.title;
        if (!map.has(s)) map.set(s, { slug: s, items: 0, decisions: 0, lastActivity: i.captured_at });
        map.get(s).goal = i.body;
      }
    }
    return [...map.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }
  search(query, opts = {}) {
    return core.searchItems
      ? core.searchItems(this.list(), query, { ...opts, project: opts.project && core.slugify ? core.slugify(opts.project) : opts.project })
      : [];
  }
  context(opts = {}) {
    return core.compileContextPack
      ? core.compileContextPack(this.list(), { ...opts, project: opts.project && core.slugify ? core.slugify(opts.project) : opts.project })
      : { project: opts.project || null, markdown: '# One Brain context\n\n(no items)\n', included: [], excluded: [] };
  }
  feedback({ itemId, useful, note = '' }) {
    const row = { at: new Date().toISOString(), itemId: String(itemId || ''), useful: !!useful, note: String(note).slice(0, 500) };
    this.feedbackRows.push(row);
    return row;
  }
  delete(id) { return this.items.delete(id); }
  status() {
    const items = this.list();
    return {
      items: items.length, projects: this.projects().length,
      inbox: items.filter(i => i.status === 'inbox' || i.status === 'needs_input').length,
      decisions: items.filter(i => i.kind === 'decision' && !i.superseded_by).length,
      storage: 'non-durable Worker store (in-memory reads; Supabase write-through only until Supabase-backed reads are wired — docs/ACTIVATION.md)',
    };
  }
}

// H4: wherever VaultSync is constructed, pass verifyRepo so flush
// re-checks the repo is still private before writing (pause on public).
export function makeWorkerVaultSync(env = {}, store = null, outbox = null) {
  if (!core.VaultSync || !env.ONE_BRAIN_VAULT_REPO || !env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  const [owner, repo] = String(env.ONE_BRAIN_VAULT_REPO).split('/');
  if (!owner || !repo) return null;
  const getToken = async () => {
    if (env.GITHUB_APP_INSTALLATION_TOKEN) return env.GITHUB_APP_INSTALLATION_TOKEN;
    if (!core.installationToken || !env.GITHUB_APP_INSTALLATION_ID) return null;
    const r = await core.installationToken({
      fetchFn: fetch, appId: env.GITHUB_APP_ID,
      privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
      installationId: env.GITHUB_APP_INSTALLATION_ID,
    });
    return r.token;
  };
  return new core.VaultSync({
    fetchFn: fetch, owner, repo, store,
    outbox: outbox || (core.Outbox ? new core.Outbox() : undefined),
    getToken,
    verifyRepo: async (arg = {}) => {
      if (!core.verifyVaultRepo) return { private: true, skipped: 'verify_unavailable' };
      const token = (arg && typeof arg === 'object' && arg.token) || await getToken();
      return core.verifyVaultRepo({ fetchFn: fetch, token, owner, repo });
    },
  });
}

// Module-scope shared state (M6/H6c): ONE outbox, ONE usage meter and ONE
// quota ledger for the whole isolate. The fetch handler enqueues vault
// upserts into sharedOutbox, the queue consumer records usage into
// sharedUsageMeter and enforces quota through sharedQuotaLedger, and the
// scheduled handler drains that same sharedOutbox — never a fresh one.
// (Single-tenant deployment; env identity may differ between fetch/queue/
// scheduled invocations, module scope does not.)
export const sharedOutbox = core.Outbox ? new core.Outbox() : null;
export const sharedUsageMeter = core.UsageMeter ? new core.UsageMeter() : null;
export const sharedQuotaLedger = core.QuotaLedger ? new core.QuotaLedger() : null;
const queueUsageRecorded = new Set();
export function _resetWorkerSharedForTests() {
  sharedOutbox?.rows?.clear?.();
  if (sharedUsageMeter) sharedUsageMeter.events.length = 0;
  sharedQuotaLedger?.committed?.clear?.();
  sharedQuotaLedger?.reservations?.clear?.();
  queueUsageRecorded.clear();
}
function syncConfigured(env = {}) {
  return !!(env.ONE_BRAIN_VAULT_REPO && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY);
}

// One handler per env identity so tokens/jobs/dedupe survive across requests
// in the same isolate. Tests pass fresh env objects for isolation.
const handlerCache = new WeakMap();
const rawStoreCache = new WeakMap();
function handlerFor(env, store) {
  if (!handlerCache.has(env)) {
    const rawStore = store || new WorkerStore(env);
    rawStoreCache.set(env, rawStore);
    handlerCache.set(env, createHandler(rawStore, {
      env,
      fetchFn: fetch,
      logSink: (line) => console.log(line),
      // Shared isolate state: handler saves enqueue into the outbox the
      // scheduled handler drains; inline ingestion shares the queue
      // consumer's usage meter + quota ledger.
      ...(sharedOutbox ? { outbox: sharedOutbox, outboxConfigured: syncConfigured(env) } : {}),
      ...(sharedUsageMeter ? { usageMeter: sharedUsageMeter } : {}),
      ...(sharedQuotaLedger ? { quotaLedger: sharedQuotaLedger } : {}),
    }));
  }
  return handlerCache.get(env);
}
export function _resetHandlerCacheForTests() { /* WeakMap entries die with env objects */ }

async function fetchHandler(request, env = {}, ctx = {}) {
  const url = new URL(request.url);
  const method = (request.method || 'GET').toUpperCase();
  // H2 fail closed: a Worker is internet-facing by default, so /v1/* and
  // /mcp refuse unless auth is fully configured or ALLOW_LOCAL_MODE=1.
  if ((url.pathname.startsWith('/v1/') || url.pathname === '/mcp')
    && !isAuthConfigured(env) && String(env.ALLOW_LOCAL_MODE ?? '') !== '1') {
    return jsonResponse(503, { error: { code: 'auth_not_configured', message: 'Auth is not fully configured on this Worker. Refusing to serve an open API.', cause: 'Auth is not fully configured on this Worker.', fix: 'Set GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET, SESSION_SECRET and ONE_BRAIN_OWNER_GITHUB_LOGINS (docs/ACTIVATION.md), or ALLOW_LOCAL_MODE=1 only if you accept an open API.', docs: '/docs/errors/auth_not_configured' } }, env);
  }
  // Ingestion enqueue: when the queue binding exists, capture POSTs go to
  // the queue (202) instead of running extraction inline. H3: the SAME
  // authorize(capture) check as the HTTP route runs first (shared handler,
  // same token store) — a fake Bearer is 401 and nothing is enqueued.
  // userId/vaultId are stamped from the auth result; any client-supplied
  // userId/vaultId in the payload is stripped.
  const isIngestionPost = method === 'POST' && ['/v1/ingestions', '/v1/capture/shortcut'].includes(url.pathname);
  if (isIngestionPost && env.INGEST_QUEUE && typeof env.INGEST_QUEUE.send === 'function') {
    const bodyText = await request.text();
    let payload = {};
    try { payload = JSON.parse(bodyText || '{}'); } catch {
      return jsonResponse(400, { error: { code: 'malformed_json', message: 'Request body is not valid JSON.', cause: 'Request body is not valid JSON.', fix: 'Send valid JSON.', docs: '/docs/errors/malformed_json' } }, env);
    }
    const paused = core.ingestionPaused ? core.ingestionPaused(env, null) : String(env.ONE_BRAIN_PAUSE_INGESTION ?? '') === '1';
    if (paused) return jsonResponse(503, { error: { code: 'ingestion_paused', message: 'Ingestion is paused by the operator.', cause: 'Ingestion is paused by the operator.', fix: 'Try again later.', docs: '/docs/errors/ingestion_paused' } }, env);
    const headers = {};
    request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const handle = handlerFor(env);
    const auth = handle.authorize(headers, 'capture');
    if (auth.error) return new Response(auth.error.body, { status: auth.error.status, headers: auth.error.headers });
    const { userId: _clientUserId, vaultId: _clientVaultId, ...cleanPayload } = payload || {};
    const quota = handle.quotaFor ? handle.quotaFor(String(auth.user.id || 'local')) : {};
    const jobId = 'job_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    await env.INGEST_QUEUE.send({
      jobId, kind: 'ingestion', payload: cleanPayload,
      userId: String(auth.user.id || 'local'), vaultId: handle.vaultId,
      quotaLimit: quota.quotaLimit, mediaMinutesLimit: quota.mediaMinutesLimit,
      enqueuedAt: new Date().toISOString(),
    });
    return jsonResponse(202, { ingestion: { id: jobId, status: 'queued', message: 'Queued for ingestion.' } }, env);
  }
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const bodyText = method === 'GET' || method === 'HEAD' ? '' : await request.text();
  const handle = handlerFor(env);
  const out = await handle({ method, url: url.pathname + url.search, headers, bodyText });
  if (!out) {
    // No static PWA in the Worker bundle yet: point at the API + docs.
    // (Serve apps/web via Cloudflare Pages or the Node API; see ACTIVATION.)
    return jsonResponse(404, {
      error: {
        code: 'not_found', message: 'Unknown route on the Worker API.',
        cause: 'Unknown route on the Worker API.',
        fix: 'Use /health, /mcp, /v1/* — or serve apps/web via Cloudflare Pages (docs/ACTIVATION.md).',
        docs: '/docs/errors/not_found',
      },
    }, env);
  }
  return new Response(out.body, { status: out.status, headers: out.headers });
}
function jsonResponse(status, obj, env = {}) {
  const auth = isAuthConfigured(env);
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'x-one-brain-mode': auth ? 'auth' : 'local' },
  });
}

// Queue consumer: run each ingestion job through the core IngestionEngine
// with env providers. Failed jobs throw so Cloudflare retries them (then
// dead-letters per wrangler.toml); needs_input link cards ack normally.
async function queueHandler(batch, env = {}, ctx = {}) {
  const handle = handlerFor(env);
  const store = handle.store; // wrapped: engine saves enqueue vault upserts
  const rawStore = rawStoreCache.get(env) || store;
  const providers = core.createProviders ? core.createProviders(env, fetch) : undefined;
  // Constructor quota stays Infinity: per-message stamped quotaLimit /
  // mediaMinutesLimit are enforced by the engine (H6a) against the shared
  // monthly ledger (H6b/H6c).
  const engine = core.IngestionEngine
    ? new core.IngestionEngine({
        store, providers, fetchFn: fetch,
        ...(sharedQuotaLedger ? { quota: sharedQuotaLedger } : {}),
        paused: () => (core.ingestionPaused ? core.ingestionPaused(env, null) : false),
      })
    : null;
  const results = [];
  for (const message of batch.messages || []) {
    const body = message.body || {};
    try {
      if (!engine) throw Object.assign(new Error('IngestionEngine unavailable'), { code: 'not_configured' });
      const payload = body.payload || {};
      // H3: trust ONLY the server-stamped identity from enqueue time.
      // Client payload userId/vaultId were stripped and are ignored here;
      // an unstamped message is never processed under a guessed identity.
      if (!body.userId || !body.vaultId)
        throw Object.assign(new Error('Queue message has no server-stamped userId/vaultId'), { code: 'unstamped_message' });
      const durationSec = Number(payload.file?.durationSec ?? payload.file?.duration_sec);
      const mediaMinutes = Number.isFinite(durationSec) && durationSec > 0 ? Math.ceil(durationSec / 60) : 0;
      const job = await engine.submit({
        userId: String(body.userId),
        vaultId: String(body.vaultId),
        quotaLimit: body.quotaLimit, mediaMinutes,
        mediaMinutesLimit: body.mediaMinutesLimit, mediaLimit: body.mediaMinutesLimit,
        url: payload.url || null,
        note: payload.note || payload.body || payload.text || '',
        project: payload.project || null,
        title: payload.title || null,
        file: payload.file || null,
      });
      if (job.status === 'failed' && job.error?.code === 'quota_exceeded') {
        // Terminal for this month: ack instead of retrying into the DLQ.
        // No usage recorded, nothing saved.
        message.ack?.();
        results.push({ jobId: body.jobId || job.id, status: 'failed', error: 'quota_exceeded', itemId: null, userId: String(body.userId), vaultId: String(body.vaultId) });
        continue;
      }
      if (job.status === 'failed') throw Object.assign(new Error(job.error?.message || 'ingestion failed'), { code: job.error?.code || 'ingestion_failed' });
      // H6c: record usage on ready only (never needs_input/failed), once
      // per queue job, into the shared meter the fetch handler reads.
      let usageRecorded = false;
      if (job.status === 'ready' && sharedUsageMeter) {
        const usageKey = String(body.jobId || job.id);
        if (!queueUsageRecorded.has(usageKey)) {
          queueUsageRecorded.add(usageKey);
          sharedUsageMeter.record(String(body.userId), { kind: 'item', units: 1 });
          if (mediaMinutes > 0)
            sharedUsageMeter.record(String(body.userId), { kind: 'mediaMinutes', units: mediaMinutes });
          usageRecorded = true;
        }
      }
      // M6/H4: enqueue + flush the vault upsert when sync is configured;
      // flush re-verifies the repo is private (verifyRepo) and pauses on
      // public. Best-effort: the item is already committed locally.
      const sync = makeWorkerVaultSync(env, rawStore, sharedOutbox);
      if (sync && job.itemId && store.get(job.itemId)) {
        try {
          const item = store.get(job.itemId);
          sync.outbox.enqueue({
            vaultId: String(body.vaultId),
            path: item.path || `knowledge/${item.id}.md`,
            content: core.renderMarkdown ? core.renderMarkdown(item) : `# ${item.title}\n\n${item.body || ''}\n`,
            action: 'upsert',
          });
          await sync.flush(String(body.vaultId));
        } catch (e) {
          console.log(JSON.stringify({ level: 'error', event: 'queue_vault_sync_failed', code: e.code || 'sync_failed' }));
        }
      }
      message.ack?.();
      results.push({ jobId: body.jobId || job.id, status: job.status, itemId: job.itemId || null, userId: String(body.userId), vaultId: String(body.vaultId), usageRecorded });
    } catch (e) {
      console.log(JSON.stringify({ level: 'error', event: 'queue_ingestion_failed', code: e.code || 'unknown' }));
      message.retry?.();
      results.push({ jobId: body.jobId || null, status: 'failed', error: e.code || 'ingestion_failed' });
    }
  }
  return results;
}

// Cron: weekly digest (Mon 08:00 UTC in wrangler.toml) + nightly reconcile.
// Reconcile calls rebuildIndex when the GitHub App env is configured;
// otherwise it is an honest no-op stub that logs what is missing.
async function scheduledHandler(event, env = {}, ctx = {}) {
  const cron = event?.cron || '';
  handlerFor(env); // ensure shared handler/store exist for this env
  const store = rawStoreCache.get(env); // raw: rebuild upserts must not echo to outbox
  const out = { cron, at: new Date().toISOString() };
  if (cron === '0 8 * * 1' || event?.kind === 'digest') {
    const digest = weeklyDigest(store.list());
    out.digest = { count: digest.count, projects: digest.projects };
    // Delivery (email/Telegram) activates with those env keys; until then
    // the digest is available at GET /v1/digest/weekly and via the CLI.
    console.log(JSON.stringify({ level: 'info', event: 'weekly_digest', count: digest.count }));
  }
  if (cron === '30 2 * * *' || event?.kind === 'reconcile') {
    if (core.rebuildIndex && core.installationToken && env.ONE_BRAIN_VAULT_REPO
      && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_INSTALLATION_ID) {
      try {
        const [owner, repo] = String(env.ONE_BRAIN_VAULT_REPO).split('/');
        const { token } = await core.installationToken({
          fetchFn: fetch, appId: env.GITHUB_APP_ID,
          privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
          installationId: env.GITHUB_APP_INSTALLATION_ID,
        });
        out.reconcile = { rebuilt: true, items: await core.rebuildIndex({ fetchFn: fetch, token, owner, repo, store }) };
      } catch (e) {
        out.reconcile = { rebuilt: false, error: e.code || 'rebuild_failed' };
      }
    } else {
      out.reconcile = { rebuilt: false, skipped: 'not_configured', note: 'Set ONE_BRAIN_VAULT_REPO + GitHub App env to enable nightly reconcile (docs/ACTIVATION.md).' };
    }
    console.log(JSON.stringify({ level: 'info', event: 'nightly_reconcile', ...out.reconcile }));
  }
  // M6 drain: every scheduled run flushes the SAME module-scope outbox the
  // fetch handler enqueues into (sharedOutbox), so saves made between
  // crons reach the vault repo without a manual sync. Flush re-verifies
  // the repo is private on every run (verifyCacheMs default 0).
  const sync = makeWorkerVaultSync(env, store, sharedOutbox);
  if (sync) {
    try { out.sync = await sync.flush(env.ONE_BRAIN_VAULT_ID || 'local'); }
    catch (e) { out.sync = { flushed: false, error: e.code || 'sync_failed' }; }
  }
  return out;
}

export default { fetch: fetchHandler, queue: queueHandler, scheduled: scheduledHandler };
export { fetchHandler, queueHandler, scheduledHandler };

// Cloudflare Worker entry for One Brain (multi-tenant, durable).
//   export default { fetch, queue, scheduled }
//
// fetch: adapts the Request to the same route logic as the Node API
// (apps/api/src/handler.mjs) and serves the web app from the ASSETS static
// binding (wrangler [assets], apps/web) with an embedded shell fallback.
// Authoritative state is Supabase PostgREST (durable.mjs): reads reload
// the tenant's rows, writes are awaited before the response. There is NO
// authoritative in-memory store. Production (default on the Worker) fails
// closed without SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY; ALLOW_LOCAL_MODE=1
// is the explicit local-dev escape hatch (open API, in-memory, labelled).
// Queues/R2/crons/billing/Telegram are OPTIONAL adapters, not launch needs.
import * as coreIndex from '../../../packages/core/src/index.mjs';
import { createHandler, isAuthConfigured } from '../../api/src/handler.mjs';
import { weeklyDigest } from '../../api/src/digest.mjs';

const core = { ...coreIndex };
for (const mod of ['auth', 'github-sync', 'supabase', 'providers', 'ingestion', 'billing', 'observability', 'tenant', 'durable', 'graph', 'supabase-auth', 'github-connect']) {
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
      storage: 'local-dev in-memory store (labelled; production uses Supabase durable backend)',
    };
  }
}

// H4: wherever VaultSync is constructed, pass verifyRepo so flush
// re-checks the repo is still private before writing (pause on public).
// LEGACY LOCAL TENANT ONLY: env repo + env installation. Tenant sync goes
// through the handler's per-user mapping (handle.flushVaultSync(userId));
// this helper must never be used for another tenant.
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
export function backendFor(env) {
  return core.createDurableBackend ? core.createDurableBackend(env, fetch) : null;
}
function handlerFor(env, store) {
  if (!handlerCache.has(env)) {
    const backend = backendFor(env);
    const rawStore = store || (backend && core.MemoryTenantStore ? new core.MemoryTenantStore('local') : new WorkerStore(env));
    rawStoreCache.set(env, rawStore);
    handlerCache.set(env, createHandler(rawStore, {
      env,
      fetchFn: fetch,
      backend,
      production: String(env.ALLOW_LOCAL_MODE ?? '') !== '1',
      logSink: (line) => console.log(line),
      // Shared isolate state: handler saves enqueue into the outbox the
      // scheduled handler drains; inline ingestion shares the queue
      // consumer's usage meter + quota ledger.
      ...(sharedOutbox ? { outbox: sharedOutbox, outboxConfigured: syncConfigured(env) || !!backend } : {}),
      ...(sharedUsageMeter ? { usageMeter: sharedUsageMeter } : {}),
      ...(sharedQuotaLedger ? { quotaLedger: sharedQuotaLedger } : {}),
    }));
  }
  return handlerCache.get(env);
}
export function _resetHandlerCacheForTests() { /* WeakMap entries die with env objects */ }

function embeddedShell(env = {}) {
  const google = !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY);
  const github = !!(env.GITHUB_OAUTH_CLIENT_ID || env.GITHUB_CLIENT_ID);
  const connect = !!(env.GITHUB_APP_CLIENT_ID || env.GITHUB_OAUTH_CLIENT_ID || env.GITHUB_CLIENT_ID);
  const signIn = [
    google ? '<a href="/auth/google">Sign in with Google</a>' : '',
    github ? '<a href="/auth/github">Sign in with GitHub</a>' : '',
  ].filter(Boolean).join(' (or ') + (google && github ? ')' : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>One Brain</title></head><body><main>
<h1>One Brain</h1><p>One memory across projects, devices and AI agents.</p>
<ol><li>${signIn || 'Sign in is not configured on this deployment yet.'}</li>
${connect ? '<li><a href="/auth/github/connect">Connect GitHub</a> — creates your private one-brain-vault</li>' : ''}
<li>Vault ready — connect your agents over MCP.</li></ol>
<p>Static assets binding not present in this deployment; the full web app
ships in apps/web and is served via the ASSETS binding (wrangler.toml).</p>
</main></body></html>`;
}
async function fetchHandler(request, env = {}, ctx = {}) {
  const url = new URL(request.url);
  const method = (request.method || 'GET').toUpperCase();
  // Web app from the Worker: static assets binding first, embedded shell
  // fallback. API/auth/MCP/health paths are never served as static.
  const isApiPath = url.pathname.startsWith('/v1/') || url.pathname.startsWith('/auth/')
    || url.pathname === '/mcp' || url.pathname === '/health' || url.pathname === '/metrics'
    || url.pathname.startsWith('/.well-known/');
  if ((method === 'GET' || method === 'HEAD') && !isApiPath) {
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      try {
        const asset = await env.ASSETS.fetch(request);
        if (asset && asset.status !== 404) return asset;
      } catch { /* fall through to embedded shell */ }
    }
    if (url.pathname === '/' || url.pathname === '/index.html' || !url.pathname.includes('.'))
      return new Response(embeddedShell(env), { headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' } });
  }
  // H2 fail closed: a Worker is internet-facing by default, so /v1/* and
  // /mcp refuse unless auth is fully configured or ALLOW_LOCAL_MODE=1.
  if ((url.pathname.startsWith('/v1/') || url.pathname === '/mcp')
    && !isAuthConfigured(env) && String(env.ALLOW_LOCAL_MODE ?? '') !== '1') {
    return jsonResponse(503, { error: { code: 'auth_not_configured', message: 'Auth is not fully configured on this Worker. Refusing to serve an open API.', cause: 'Auth is not fully configured on this Worker.', fix: 'Set a complete sign-in method (GitHub OAuth trio or Supabase Google trio) + SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY (docs/ACTIVATION.md), or ALLOW_LOCAL_MODE=1 only if you accept an open local-dev API.', docs: '/docs/errors/auth_not_configured' } }, env);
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
    const auth = await handle.authorize(headers, 'capture');
    if (auth.error) return new Response(auth.error.body, { status: auth.error.status, headers: auth.error.headers });
    const { userId: _clientUserId, vaultId: _clientVaultId, generation: _clientGeneration, ...cleanPayload } = payload || {};
    // Stamp the account generation server-side (authorize resolved it):
    // if the account is deleted and re-registered before this job runs,
    // the consumer skips it on generation mismatch.
    const generation = auth.user.generation
      ?? (handle.accountGeneration ? await handle.accountGeneration(String(auth.user.id || 'local')) : null);
    // Auth/production: never enqueue an unstamped job (authorize already
    // fails closed; this is the belt-and-braces queue-side check).
    if (generation == null && handle.backend
      && (isAuthConfigured(env) || String(env.ALLOW_LOCAL_MODE ?? '') !== '1'))
      return jsonResponse(409, { error: { code: 'account_deleting', message: 'No registered account for this capture.', cause: 'No registered account for this capture.', fix: 'Sign in again, then capture again.', docs: '/docs/errors/account_deleting' } }, env);
    const quota = handle.quotaFor ? await handle.quotaFor(String(auth.user.id || 'local')) : {};
    const jobId = 'job_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    // Durable queued job FIRST so GET /v1/ingestions/:id finds it (and a
    // restart cannot lose it); marked failed if the queue send fails.
    if (handle.registerJob) {
      const registered = await handle.registerJob(String(auth.user.id || 'local'), {
        id: jobId, status: 'queued', itemId: null, generation,
        platform: null, createdAt: new Date().toISOString(),
      });
      if (registered?.skipped)
        return jsonResponse(409, { error: { code: 'account_deleting', message: 'This account is being deleted.', cause: 'This account is being deleted.', fix: 'Sign in again to create a fresh account once deletion finishes.', docs: '/docs/errors/account_deleting' } }, env);
      await handle.flushPersistence?.(String(auth.user.id || 'local'));
    }
    try {
    await env.INGEST_QUEUE.send({
      jobId, kind: 'ingestion', payload: cleanPayload, generation,
      userId: String(auth.user.id || 'local'), vaultId: handle.vaultIdFor ? handle.vaultIdFor(String(auth.user.id || 'local')) : handle.vaultId,
      quotaLimit: quota.quotaLimit, mediaMinutesLimit: quota.mediaMinutesLimit,
      enqueuedAt: new Date().toISOString(),
    });
    } catch (e) {
      if (handle.registerJob) {
        await handle.registerJob(String(auth.user.id || 'local'), {
          id: jobId, status: 'failed', itemId: null, generation,
          error: { code: 'queue_send_failed', message: 'Queue send failed.' },
          createdAt: new Date().toISOString(),
        }).catch(() => {});
        await handle.flushPersistence?.(String(auth.user.id || 'local')).catch(() => {});
      }
      return jsonResponse(502, { error: { code: 'queue_send_failed', message: 'Ingestion queue send failed.', cause: 'Ingestion queue send failed.', fix: 'Retry the capture.', docs: '/docs/errors/queue_send_failed' } }, env);
    }
    return jsonResponse(202, { ingestion: { id: jobId, status: 'queued', message: 'Queued for ingestion.' } }, env);
  }
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = url.protocol.replace(':', '');
  const bodyText = method === 'GET' || method === 'HEAD' ? '' : await request.text();
  const handle = handlerFor(env);
  const out = await handle({ method, url: url.pathname + url.search, headers, bodyText });
  if (!out) {
    return jsonResponse(404, {
      error: {
        code: 'not_found', message: 'Unknown route.',
        cause: 'Unknown route.',
        fix: 'Use /, /health, /mcp, /v1/* (docs/ACTIVATION.md).',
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
// with env providers. Durable contract (backend configured): final job is
// saved via the backend under the QUEUE job id, usage is recorded durably
// and idempotently per job, vault sync flushes to the user's own mapped
// repo, and flushPersistence() completes BEFORE ack — a persistence
// failure retries instead of acking lost work. Redelivery of a completed
// job is a no-op ack. Failed jobs throw so Cloudflare retries them (then
// dead-letters per wrangler.toml); needs_input link cards ack normally.
async function queueHandler(batch, env = {}, ctx = {}) {
  const handle = handlerFor(env);
  const backend = handle.backend || null;
  const store = handle.store; // wrapped: engine saves enqueue vault upserts
  const providers = core.createProviders ? core.createProviders(env, fetch) : undefined;
  // With a durable backend, quota authority is durable usage (restart-safe
  // pre-check below), not the in-memory ledger. Without one (explicit
  // local mode) the shared ledger/meter are the labelled local fallback.
  const engine = core.IngestionEngine
    ? new core.IngestionEngine({
        store, providers, fetchFn: fetch,
        ...(!backend && sharedQuotaLedger ? { quota: sharedQuotaLedger } : {}),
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
      if (!body.userId || !body.vaultId)
        throw Object.assign(new Error('Queue message has no server-stamped userId/vaultId'), { code: 'unstamped_message' });
      const userId = String(body.userId);
      const queueJobId = String(body.jobId || '');
      // Generation stamped at enqueue (null for pre-generation messages /
      // local-dev accounts with no app_users row).
      const generation = body.generation ?? null;
      const skipDeleted = () => {
        message.ack?.();
        results.push({ jobId: queueJobId || null, status: 'skipped', error: 'account_deleting', itemId: null, userId, vaultId: String(body.vaultId), usageRecorded: false });
      };
      // Recheck a stale local tombstone (fresh account, generation changed
      // in another isolate -> clear), then: queued ingestion for a
      // deleting/deleted account, or stamped with a pre-deletion
      // generation after delete+re-register, acks and skips — completing
      // it would recreate item/job/usage/outbox rows. Retrying can never
      // succeed, so this is a clean ack, not a failure.
      await handle.refreshAccountTombstone?.(userId).catch(() => null);
      if (handle.isAccountDeleting?.(userId)) { skipDeleted(); continue; }
      const strictQueue = !!backend
        && (isAuthConfigured(env) || String(env.ALLOW_LOCAL_MODE ?? '') !== '1');
      let acct = null;
      if (backend?.accountState) {
        try { acct = await backend.accountState(userId, { fresh: true }); }
        catch (e) {
          // Unknown account state: retry, never complete unstamped or
          // into an unverified generation.
          if (strictQueue) throw e;
          acct = null;
        }
      }
      // Strict mode: unstamped jobs and absent accounts never run.
      if (strictQueue && (generation == null || !acct?.exists)) { skipDeleted(); continue; }
      if (acct?.deleted) { skipDeleted(); continue; }
      if (generation != null && acct && (!acct.exists || acct.generation !== Number(generation))) {
        skipDeleted(); continue;
      }
      // Unstamped message (enqueued before generation stamping existed)
      // for a REGISTERED account cannot be told apart from a pre-deletion
      // job after delete+re-register: skip it (re-capture). Unstamped
      // local-dev accounts have no app_users row and still run.
      if (generation == null && acct?.exists && !acct.deleted) { skipDeleted(); continue; }
      await handle.readyUser?.(userId, generation);
      // Idempotent redelivery: already-completed durable job acks as-is.
      if (backend && queueJobId && handle.getJobFor) {
        const existing = await handle.getJobFor(userId, queueJobId);
        if (existing?.generation != null && acct?.exists
          && Number(existing.generation) !== Number(acct.generation)) {
          skipDeleted(); continue;
        }
        if (existing && ['ready', 'needs_input'].includes(existing.status)) {
          message.ack?.();
          results.push({ jobId: queueJobId, status: existing.status, itemId: existing.itemId || null, userId, vaultId: String(body.vaultId), usageRecorded: false, deduped: true });
          continue;
        }
        // Cross-isolate deletion (pre-tombstone messages): no queued job
        // row and (auth configured, so login always upserts app_users) no
        // app user = account deleted in another isolate. Skip.
        if (!existing && isAuthConfigured(env) && backend.getUser
          && !(await backend.getUser(userId))) {
          message.ack?.();
          results.push({ jobId: queueJobId, status: 'skipped', error: 'account_deleting', itemId: null, userId, vaultId: String(body.vaultId), usageRecorded: false });
          continue;
        }
      }
      const durationSec = Number(payload.file?.durationSec ?? payload.file?.duration_sec);
      const mediaMinutes = Number.isFinite(durationSec) && durationSec > 0 ? Math.ceil(durationSec / 60) : 0;
      // Restart-safe quota pre-check from durable usage.
      if (backend?.usageSummary && body.quotaLimit != null && Number.isFinite(body.quotaLimit)) {
        const classified = payload.url && core.classifySource ? core.classifySource(payload.url) : null;
        if (!classified?.needsInput) {
          const summary = await backend.usageSummary(userId);
          const used = summary?.byKind?.item ?? 0;
          const usedMedia = (summary?.byKind?.mediaMinutes ?? 0) + (summary?.byKind?.media ?? 0);
          if (used + 1 > body.quotaLimit
            || (mediaMinutes > 0 && body.mediaMinutesLimit != null && usedMedia + mediaMinutes > body.mediaMinutesLimit)) {
            if (handle.registerJob && queueJobId)
              await handle.registerJob(userId, {
                id: queueJobId, status: 'failed', itemId: null, generation,
                error: { code: 'quota_exceeded', message: 'Monthly plan quota reached.' },
                createdAt: body.enqueuedAt || new Date().toISOString(),
              });
            await handle.flushPersistence?.(userId);
            message.ack?.();
            results.push({ jobId: queueJobId || null, status: 'failed', error: 'quota_exceeded', itemId: null, userId, vaultId: String(body.vaultId) });
            continue;
          }
        }
      }
      const job = await engine.submit({
        userId,
        vaultId: String(body.vaultId),
        store: handle.storeFor ? handle.storeFor(userId, generation) : store,
        // Durable mode: pre-check above is authority; engine limit would
        // double-count against an empty in-memory ledger after restart.
        quotaLimit: backend ? Infinity : body.quotaLimit,
        mediaMinutes,
        mediaMinutesLimit: backend ? Infinity : body.mediaMinutesLimit,
        mediaLimit: backend ? Infinity : body.mediaMinutesLimit,
        url: payload.url || null,
        note: payload.note || payload.body || payload.text || '',
        project: payload.project || null,
        title: payload.title || null,
        file: payload.file || null,
      });
      // Deletion / delete+re-register may have landed while the engine
      // ran (possibly in another isolate, with the save gated in flight):
      // settle this user's pending writes first — the backend guard rolls
      // back any save that landed after the tombstone — then recheck.
      try { await handle.flushPersistence?.(userId); }
      catch (e) {
        if (e.causeCode !== 'account_deleting' && e.code !== 'account_deleting') throw e;
        skipDeleted(); continue;
      }
      const acctAfter = backend?.accountState
        ? await backend.accountState(userId, { fresh: true }).catch(() => null) : null;
      if (handle.isAccountDeleting?.(userId) || acctAfter?.deleted
        || (strictQueue && !acctAfter?.exists)
        || (generation != null && acctAfter
          && (!acctAfter.exists || acctAfter.generation !== Number(generation)))) {
        skipDeleted(); continue;
      }
      const finalJob = {
        ...job, id: queueJobId || job.id, engineJobId: job.id, userId, generation,
        createdAt: body.enqueuedAt || job.createdAt || new Date().toISOString(),
      };
      delete finalJob._input; delete finalJob._store;
      if (job.status === 'failed' && job.error?.code === 'quota_exceeded') {
        if (handle.registerJob && queueJobId) await handle.registerJob(userId, finalJob);
        await handle.flushPersistence?.(userId);
        message.ack?.();
        results.push({ jobId: queueJobId || job.id, status: 'failed', error: 'quota_exceeded', itemId: null, userId, vaultId: String(body.vaultId) });
        continue;
      }
      if (job.status === 'failed') {
        if (handle.registerJob && queueJobId) await handle.registerJob(userId, finalJob);
        await handle.flushPersistence?.(userId);
        throw Object.assign(new Error(job.error?.message || 'ingestion failed'), { code: job.error?.code || 'ingestion_failed' });
      }
      // Save final job durably under the queue id (GET finds it).
      if (handle.registerJob && queueJobId) {
        const registered = await handle.registerJob(userId, finalJob);
        if (registered?.skipped) { skipDeleted(); continue; }
      }
      // Usage: durable + idempotent per queue job when backend present;
      // shared in-memory meter only in explicit local mode.
      let usageRecorded = false;
      if (job.status === 'ready' && !job.deduped && !job.duplicate) {
        if (backend && handle.recordUsageOnce) {
          const r = await handle.recordUsageOnce(userId, { id: queueJobId || job.id }, mediaMinutes, generation);
          usageRecorded = !r?.duplicate && !r?.skipped;
        } else if (sharedUsageMeter) {
          const usageKey = String(queueJobId || job.id);
          if (!queueUsageRecorded.has(usageKey)) {
            queueUsageRecorded.add(usageKey);
            sharedUsageMeter.record(userId, { kind: 'item', units: 1 });
            if (mediaMinutes > 0)
              sharedUsageMeter.record(userId, { kind: 'mediaMinutes', units: mediaMinutes });
            usageRecorded = true;
          }
        }
      }
      // Per-user vault sync: flush to THIS user's mapped repo with THEIR
      // installation (durable outbox rows included). Best-effort: the item
      // and outbox row are durable; a later sync retries.
      let sync = null;
      try { sync = await handle.flushVaultSync?.(userId, generation); }
      catch (e) {
        console.log(JSON.stringify({ level: 'error', event: 'queue_vault_sync_failed', code: e.code || 'sync_failed' }));
      }
      // Everything durable BEFORE ack.
      await handle.flushPersistence?.(userId);
      message.ack?.();
      results.push({ jobId: queueJobId || job.id, status: job.status, itemId: job.itemId || null, userId, vaultId: String(body.vaultId), usageRecorded, sync });
    } catch (e) {
      console.log(JSON.stringify({ level: 'error', event: 'queue_ingestion_failed', code: e.code || 'unknown' }));
      message.retry?.();
      results.push({ jobId: body.jobId || null, status: 'failed', error: e.code || 'ingestion_failed' });
    }
  }
  return results;
}

// Cron: weekly digest + nightly reconcile/sync.
// Backend configured: reconcile + sync run PER USER from stored vault
// mappings (their repo, their installation) — never the raw local store,
// never the env repo for a tenant. No backend: only explicit local mode
// (ALLOW_LOCAL_MODE=1) may use the legacy env repo for the local tenant;
// otherwise scheduled work skips honestly as not_configured.
async function scheduledHandler(event, env = {}, ctx = {}) {
  const cron = event?.cron || '';
  const handle = handlerFor(env);
  const backend = handle.backend || null;
  const localMode = String(env.ALLOW_LOCAL_MODE ?? '') === '1';
  const out = { cron, at: new Date().toISOString() };
  if (cron === '0 8 * * 1' || event?.kind === 'digest') {
    if (backend?.aggregateCounts) {
      const agg = await backend.aggregateCounts();
      out.digest = { count: agg.items, projects: agg.projects, tenants: agg.tenants };
    } else if (localMode) {
      const store = rawStoreCache.get(env);
      const digest = weeklyDigest(store?.list ? store.list() : []);
      out.digest = { count: digest.count, projects: digest.projects };
    } else {
      out.digest = { skipped: 'not_configured', note: 'Digest needs Supabase durable backend (or ALLOW_LOCAL_MODE=1 local-dev).' };
    }
    console.log(JSON.stringify({ level: 'info', event: 'weekly_digest', count: out.digest.count ?? null }));
  }
  const reconcile = cron === '30 2 * * *' || event?.kind === 'reconcile';
  if (backend?.listVaultMappings) {
    const mappings = await backend.listVaultMappings();
    if (reconcile) {
      const perUser = [];
      for (const m of mappings) {
        try { perUser.push({ userId: m.userId, ...(await handle.rebuildUserVault(m.userId)) }); }
        catch (e) { perUser.push({ userId: m.userId, rebuilt: false, error: e.code || 'rebuild_failed' }); }
      }
      out.reconcile = { rebuilt: perUser.some(r => r.rebuilt), users: perUser };
    }
    // Every scheduled run flushes each user's durable outbox to their repo.
    const syncs = [];
    for (const m of mappings) {
      try { syncs.push({ userId: m.userId, ...(await handle.flushVaultSync(m.userId)) }); }
      catch (e) { syncs.push({ userId: m.userId, flushed: false, error: e.code || 'sync_failed' }); }
    }
    out.sync = syncs.length === 1 ? syncs[0] : syncs;
    await handle.flushPersistence?.();
  } else if (localMode) {
    if (reconcile) {
      try {
        const r = await handle.rebuildUserVault('local');
        out.reconcile = r.rebuilt
          ? { rebuilt: true, items: r.items }
          : { rebuilt: false, skipped: 'not_configured', note: 'Set ONE_BRAIN_VAULT_REPO + GitHub App env for local-tenant reconcile (docs/ACTIVATION.md).' };
      } catch (e) {
        out.reconcile = { rebuilt: false, error: e.code || 'rebuild_failed' };
      }
    }
    try { out.sync = await handle.flushVaultSync('local'); }
    catch (e) { out.sync = { flushed: false, error: e.code || 'sync_failed' }; }
    await handle.flushPersistence?.('local');
  } else {
    if (reconcile)
      out.reconcile = { rebuilt: false, skipped: 'not_configured', note: 'Scheduled reconcile needs Supabase + per-user vault mappings (docs/ACTIVATION.md).' };
    out.sync = { skipped: 'not_configured' };
  }
  if (reconcile) console.log(JSON.stringify({ level: 'info', event: 'nightly_reconcile', rebuilt: !!out.reconcile?.rebuilt }));
  return out;
}

export default { fetch: fetchHandler, queue: queueHandler, scheduled: scheduledHandler };
export { fetchHandler, queueHandler, scheduledHandler };

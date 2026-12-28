// One Brain HTTP route logic, transport-agnostic: createHandler(store, options)
// returns async ({method, url, headers, bodyText}) -> {status, headers, body}.
// apps/api/src/server.mjs wraps it in node:http (+ static PWA files);
// apps/worker/src/worker.mjs wraps it in a Cloudflare fetch handler.
//
// Auth model (multi-tenant):
// - Auth configured (GitHub OAuth trio, or Supabase Google trio): ANY user
//   may sign in and gets an isolated tenant keyed by userId. There is no
//   owner allowlist. /v1/* and /mcp require a session or a Bearer PAT bound
//   to its owner, except signed webhooks, /health, public pages. Staff is a
//   separate metadata-only role (counts, never another user's content).
// - ANY auth env present but incomplete: fail closed, 503
//   auth_not_configured on /v1/*, /mcp and /auth/* — never local mode.
// - No auth env at all: local mode. Open, loopback only (the Node server
//   refuses a non-loopback HOST unless ALLOW_LOCAL_MODE=1 is explicit; the
//   Worker refuses /v1/* + /mcp unless ALLOW_LOCAL_MODE=1), every response
//   carries `x-one-brain-mode: local`. A PAT presented in local mode is
//   still verified, vault-checked and scope-checked.
// Scopes: `read` for GET/search/context, `capture` for writes (capture
// implies read). Token management, vault admin, export, account deletion and
// checkout are session/local only — a PAT can never do them.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import * as coreIndex from '../../../packages/core/src/index.mjs';
import { handle as mcpHandle, toolScope } from '../../mcp/src/tools.mjs';
import { buildTar } from './tar.mjs';
import { weeklyDigest } from './digest.mjs';
import { runWithRequestContext, trackRequestWrite, flushRequestWrites, currentRequestContext }
  from '../../../packages/core/src/request-context.mjs';

// Builder A core modules: merge direct imports over the index so this works
// whether or not packages/core/src/index.mjs re-exports them yet. Missing
// modules degrade to the local fallbacks below (noted in /health flags).
const core = { ...coreIndex };
for (const mod of ['auth', 'github-sync', 'supabase', 'providers', 'ingestion', 'billing', 'observability', 'tenant', 'durable', 'graph', 'supabase-auth', 'github-connect']) {
  try { Object.assign(core, await import(`../../../packages/core/src/${mod}.mjs`)); }
  catch { /* module not present yet: fallbacks apply */ }
}
export const coreModulesLoaded = {
  auth: typeof core.signSession === 'function',
  githubSync: typeof core.VaultSync === 'function',
  supabase: typeof core.SupabaseClient === 'function',
  providers: typeof core.createProviders === 'function',
  ingestion: typeof core.IngestionEngine === 'function',
  billing: typeof core.BillingStore === 'function',
  observability: typeof core.createLogger === 'function',
};

const SESSION_COOKIE = 'one_brain_session';
const STATE_COOKIE = 'one_brain_oauth_state';
const VERIFIER_COOKIE = 'one_brain_oauth_verifier';
const FALLBACK_PLANS = {
  free: { price: 0, itemsPerMonth: 20, mediaMinutes: 30, projects: 3 },
  plus: { price: 4, itemsPerMonth: 120, mediaMinutes: 300, projects: Infinity },
  pro: { price: 9, itemsPerMonth: 400, mediaMinutes: 1200, projects: Infinity },
};

export function envOf(options = {}) { return options.env || process.env; }
export function oauthClientId(env) { return env.GITHUB_OAUTH_CLIENT_ID || env.GITHUB_CLIENT_ID || null; }
export function oauthClientSecret(env) { return env.GITHUB_OAUTH_CLIENT_SECRET || env.GITHUB_CLIENT_SECRET || null; }
// Deprecated: owner allowlist removed (multi-tenant). Kept for import compat; unused for gating.
export function ownerLogins(env) {
  return String(env.ONE_BRAIN_OWNER_GITHUB_LOGINS || '').split(',')
    .map(x => x.trim().toLowerCase()).filter(Boolean);
}
// Auth is "configured" with a COMPLETE sign-in method: GitHub OAuth trio
// (client id + secret + SESSION_SECRET) or Google via Supabase trio
// (SUPABASE_URL + SUPABASE_ANON_KEY + SESSION_SECRET). Any partial subset
// fails closed (H2) instead of dropping into open local-dev mode.
// SUPABASE_URL + service key alone is DB config, not an auth attempt.
export function authConfigState(env) {
  const github = !!(oauthClientId(env) && oauthClientSecret(env) && env.SESSION_SECRET);
  const google = !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SESSION_SECRET);
  const authAttempt = !!(oauthClientId(env) || oauthClientSecret(env)
    || env.SESSION_SECRET || env.SUPABASE_ANON_KEY);
  const missing = [];
  if (!github && !google) {
    if (!env.SESSION_SECRET) missing.push('SESSION_SECRET');
    if (!oauthClientId(env) && !env.SUPABASE_ANON_KEY) missing.push('GITHUB_OAUTH_CLIENT_ID or SUPABASE_ANON_KEY');
    if (oauthClientId(env) && !oauthClientSecret(env)) missing.push('GITHUB_OAUTH_CLIENT_SECRET');
    if (env.SUPABASE_ANON_KEY && !env.SUPABASE_URL) missing.push('SUPABASE_URL');
  }
  return {
    configured: github || google,
    github, google,
    partial: authAttempt && !github && !google,
    any: authAttempt,
    missing,
  };
}
export function isAuthConfigured(env) { return authConfigState(env).configured; }
export function sessionTtlSec(env) {
  const n = Number(env.SESSION_TTL_SEC);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 24 * 3600; // 24h default (M9)
}
export function timingSafeStringEqual(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
export function configuredFlags(env) {
  return {
    githubOAuth: !!(oauthClientId(env) && oauthClientSecret(env)),
    googleAuth: !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY),
    githubApp: !!(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY),
    session: !!env.SESSION_SECRET,
    supabase: !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY),
    gemini: !!(env.GEMINI_API_KEY || env.GOOGLE_API_KEY),
    groq: !!env.GROQ_API_KEY,
    billing: !!(env.DODO_API_KEY || env.PADDLE_API_KEY || env.BILLING_API_KEY),
    telegram: !!env.TELEGRAM_WEBHOOK_SECRET,
    mcpAudience: !!env.MCP_AUDIENCE,
    vaultRepo: !!env.ONE_BRAIN_VAULT_REPO,
  };
}

// ---- fallbacks (only used if a core module is absent) ----------------------
const b64url = (buf) => Buffer.from(buf).toString('base64url');
function fallbackSignSession(payload, secret, ttlSec = 24 * 3600) {
  const data = b64url(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return `${data}.${b64url(createHmac('sha256', String(secret)).update(data).digest())}`;
}
function fallbackVerifySession(token, secret) {
  if (!token || !secret) return null;
  const [data, sig] = String(token).split('.');
  if (!data || !sig) return null;
  const expected = createHmac('sha256', String(secret)).update(data).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return payload.exp > Math.floor(Date.now() / 1000) ? payload : null;
  } catch { return null; }
}
function hmacHex(secret, payload) {
  return createHmac('sha256', String(secret)).update(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''))).digest('hex');
}
function fallbackVerifySignature(secret, payload, signature, prefix) {
  if (!secret || !signature) return false;
  const expected = (prefix ? 'sha256=' : '') + hmacHex(secret, payload);
  const given = String(signature).trim();
  const a = Buffer.from(expected), b = Buffer.from(prefix || given.startsWith('sha256=') ? given : given);
  return a.length === b.length && timingSafeEqual(a, b);
}
class FallbackTokenStore {
  constructor() { this.rows = new Map(); }
  create({ userId, vaultId = null, scopes = ['read'], label = '' } = {}) {
    const token = 'ob_' + randomBytes(32).toString('base64url');
    const row = { id: 'tok_' + randomBytes(8).toString('hex'), userId, vaultId, scopes, label, hash: createHash('sha256').update(token).digest('hex'), createdAt: new Date().toISOString(), lastUsedAt: null, revokedAt: null };
    this.rows.set(row.id, row);
    return { id: row.id, token, scopes, label };
  }
  verify(token) {
    const hash = createHash('sha256').update(String(token || '')).digest('hex');
    const row = [...this.rows.values()].find(r => r.hash === hash && !r.revokedAt);
    return row ? { id: row.id, userId: row.userId, vaultId: row.vaultId ?? null, scopes: [...row.scopes] } : null;
  }
  revoke(id) { const r = this.rows.get(id); if (!r) return false; r.revokedAt = new Date().toISOString(); return true; }
  list(userId) { return [...this.rows.values()].filter(r => r.userId === userId).map(({ hash, ...rest }) => rest); }
}
class FallbackBillingStore {
  constructor() { this.seen = new Set(); this.plans = new Map(); }
  applyEvent(event = {}) {
    if (!event.id) throw Object.assign(new Error('event id required'), { code: 'event_id_required' });
    if (this.seen.has(event.id)) return { applied: false, duplicate: true };
    this.seen.add(event.id);
    if (event.type === 'subscription.active' || event.type === 'subscription.renewed')
      this.plans.set(event.userId, event.plan || 'plus');
    if (event.type === 'refund') this.plans.set(event.userId, 'free');
    return { applied: true, duplicate: false, entitlement: this.entitlement(event.userId) };
  }
  entitlement(userId) { const plan = this.plans.get(userId) || 'free'; return { plan, status: plan === 'free' ? 'free' : 'active', graceUntil: null }; }
}
class FallbackUsageMeter {
  constructor() { this.events = []; }
  record(userId, { kind = 'item', units = 1, at } = {}) { const row = { userId, kind, units, at: at || new Date().toISOString() }; this.events.push(row); return row; }
  // Calendar-month window (UTC, H6b), same contract as core UsageMeter.
  summary(userId, periodStartISO, now) {
    const start = periodStartISO || monthStartISO(now ? new Date(now) : new Date());
    const d = new Date(start);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())).toISOString();
    const rows = this.events.filter(e => e.userId === userId && e.at >= start && e.at < end);
    const byKind = {}; let units = 0;
    for (const r of rows) { units += r.units; byKind[r.kind] = (byKind[r.kind] || 0) + r.units; }
    return { userId, periodStart: start, periodEnd: end, events: rows.length, units, costUsd: 0, byKind };
  }
}
// First instant of the current UTC calendar month (quota/usage window, H6b).
export function monthStartISO(now = new Date()) {
  if (core.monthStartISO) return core.monthStartISO(now);
  const d = now instanceof Date ? now : new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}
function parseCookiesFallback(header = '') {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (k) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); } }
  }
  return out;
}
function cookieString(name, value, { maxAgeSec = 24 * 3600, secure = false } = {}) {
  if (core.createSessionCookie) {
    try { return core.createSessionCookie({ name, value, maxAgeSec, secure }); } catch { /* fall through */ }
  }
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

// ---- handler ----------------------------------------------------------------
export function createHandler(store, options = {}) {
  const env = envOf(options);
  const fetchFn = options.fetchFn || fetch;
  const authState = authConfigState(env);
  const authConfigured = authState.configured;
  const mode = authConfigured ? 'auth' : 'local';
  const vaultId = options.vaultId || env.ONE_BRAIN_VAULT_ID || 'local'; // legacy deployment vault id
  // Durable Supabase backend when configured (reads AND writes); null only
  // in local-dev, where the file vault is used and labelled as such.
  const backend = options.backend !== undefined ? options.backend
    : (core.createDurableBackend ? core.createDurableBackend(env, fetchFn) : null);
  const production = options.production ?? (env.ONE_BRAIN_ENV === 'production' || env.NODE_ENV === 'production');
  // Auth/production + durable backend: tenant writes fail closed when
  // the account state is unknown/absent or the write carries no account
  // generation (generation=null). Local-dev (no auth, not production)
  // preserves the unstamped dev path. Only ever turn strict mode ON for
  // a shared/injected backend, never downgrade another handler's.
  const strictAccountWrites = authConfigured || production;
  if (backend && strictAccountWrites) backend.requireAccountGeneration = true;
  const pendingWrites = new Map(); // promise -> {userId, critical}
  function trackWrite(promise, opts = {}) {
    if (!promise || typeof promise.then !== 'function') return promise;
    // Per-request isolation: this write is awaited only by its own request.
    trackRequestWrite(promise, opts);
    const tracked = Promise.resolve(promise);
    tracked.catch(e => log('error', 'durable_write_failed', { code: e.code || 'unknown' }));
    pendingWrites.set(tracked, {
      userId: opts.userId != null ? String(opts.userId) : null,
      critical: opts.critical !== false,
    });
    tracked.then(() => pendingWrites.delete(tracked), () => pendingWrites.delete(tracked));
    return promise;
  }
  // Account-deletion tombstone, two layers:
  // - Durable (authoritative, cross-isolate): app_users row retained with
  //   deleted_at + generation (backend guard checks both at write time;
  //   queue messages are stamped with the generation).
  // - Local (per user, per process): marked BEFORE the sweep; the deleting
  //   uid's pending tagged writes (handler + backend) are awaited so they
  //   land and are swept; new durable writes and job completions for the
  //   uid are refused/skipped. Retained after the sweep (deletedUsers:
  //   uid -> generation at deletion) so queued work completing late cannot
  //   recreate rows. Explicit re-registration (OAuth login) clears it, and
  //   a completed-deletion tombstone is RECHECKED against the backend on
  //   authorize/write: if a fresh account exists (generation changed,
  //   re-registered in another isolate) the stale local tombstone clears.
  // Other tenants are never blocked. Local-dev without a backend has no
  // durable layer: the in-process tombstone is all there is (documented
  // limit — a deleted dev user stays blocked until process restart).
  const deletingUsers = new Set();
  const deletedUsers = new Map(); // uid -> generation at deletion (or null)
  const isAccountDeleting = (userId) => {
    const uid = String(userId ?? '');
    return deletingUsers.has(uid) || deletedUsers.has(uid)
      || !!(backend?.isAccountDeleting && backend.isAccountDeleting(uid));
  };
  function assertNotDeleting(userId) {
    if (isAccountDeleting(userId))
      throw Object.assign(new Error('Account is being deleted.'), { code: 'account_deleting' });
  }
  function markAccountDeleting(userId) {
    const uid = String(userId || 'local');
    deletingUsers.add(uid);
    backend?.beginAccountDeletion?.(uid);
  }
  function finishAccountDeletion(userId) {
    const uid = String(userId || 'local');
    deletingUsers.delete(uid);
    deletedUsers.set(uid, backend?.deletedGeneration?.(uid) ?? deletedUsers.get(uid) ?? null);
  }
  function cancelAccountDeletion(userId) {
    const uid = String(userId || 'local');
    deletingUsers.delete(uid);
    backend?.cancelAccountDeletion?.(uid);
  }
  // Login = explicit re-registration: clear a COMPLETED deletion's
  // tombstone; refuse while the sweep is still running.
  function clearAccountTombstone(userId) {
    const uid = String(userId || 'local');
    if (deletingUsers.has(uid)) assertNotDeleting(uid);
    deletedUsers.delete(uid);
  }
  // Durable account state via the backend (app_users tombstone/generation).
  // Null when no backend (local-dev) or the backend cannot report it.
  async function accountStateOf(userId, { fresh = false } = {}) {
    const uid = String(userId || 'local');
    if (backend?.accountState) return backend.accountState(uid, { fresh });
    if (backend?.getUser) {
      const user = await backend.getUser(uid);
      return user
        ? { exists: true, deleted: false, deletedAt: null, generation: user.generation ?? null, user }
        : { exists: false, deleted: false, deletedAt: null, generation: null, user: null };
    }
    return null;
  }
  // Recheck a COMPLETED-deletion local tombstone against backend.getUser /
  // accountState: a fresh account whose generation differs from the
  // generation at deletion clears the stale tombstone (both layers).
  // An in-progress sweep (deletingUsers) is never cleared this way.
  // Returns the durable state (or null without a backend).
  async function refreshAccountTombstone(userId) {
    const uid = String(userId || 'local');
    if (deletingUsers.has(uid)) return accountStateOf(uid, { fresh: true }).catch(() => null);
    const hasLocal = deletedUsers.has(uid) || !!backend?.isAccountDeletedLocally?.(uid);
    if (!hasLocal) return null;
    if (!backend?.getUser && !backend?.accountState) return null; // local-dev limit
    let state = null;
    if (backend.refreshDeletedTombstone) {
      ({ state } = await backend.refreshDeletedTombstone(uid));
    } else {
      state = await accountStateOf(uid, { fresh: true });
    }
    if (state?.exists && !state.deleted) {
      const recorded = deletedUsers.get(uid) ?? backend?.deletedGeneration?.(uid) ?? null;
      if (recorded == null || state.generation !== recorded) {
        deletedUsers.delete(uid);
        backend?.clearDeletedTombstone?.(uid);
      }
    }
    return state;
  }
  async function accountGenerationOf(userId) {
    const state = await accountStateOf(userId).catch(() => null);
    return state?.exists && !state.deleted ? (state.generation ?? null) : null;
  }
  // Await every already-issued tagged write for ONE uid across both layers
  // (allSettled: a failed concurrent write reports to its own request and
  // must not block the sweep). Loops: landing writes may spawn more.
  async function awaitPendingWritesForUser(userId) {
    const uid = String(userId || 'local');
    for (;;) {
      const entries = [];
      for (const [p2, meta] of pendingWrites) if (meta.userId === uid) entries.push(p2);
      if (backend?.pending) {
        for (const entry of backend.pending) {
          if (Array.isArray(entry)) {
            if (entry[1]?.userId === uid) entries.push(Promise.resolve(entry[0]));
          }
        }
      }
      const unique = [...new Set(entries)];
      if (!unique.length) return;
      await Promise.allSettled(unique);
    }
  }
  async function flushPersistence(userId = null) {
    // Durable writes must land before the response: no authoritative memory.
    // Inside a request: only that request's writes (tenant isolation).
    // Outside (worker queue/scheduled): with a userId, only that tenant's
    // tagged writes — another tenant's slow/failing write never blocks or
    // poisons this flush. Without one (scheduled sweep): everything.
    if (currentRequestContext()) { await flushRequestWrites(); return; }
    for (;;) {
      const entries = [];
      for (const [p2, meta] of pendingWrites)
        if (userId == null || meta.userId === String(userId)) entries.push([p2, meta]);
      if (backend?.pending) {
        // backend.pending is a Map promise->{userId,critical} (older
        // injected backends may expose a Set of promises: untagged, so
        // they flush only on an unscoped call).
        for (const entry of backend.pending) {
          if (Array.isArray(entry)) {
            const [p2, meta] = entry;
            if (userId == null || meta?.userId === String(userId))
              entries.push([Promise.resolve(p2), meta || {}]);
          } else if (userId == null) entries.push([Promise.resolve(entry), {}]);
        }
      }
      // Same promise may be tracked by both layers: dedupe.
      const unique = [...new Map(entries.map(e => [e[0], e])).values()];
      if (!unique.length) return;
      const results = await Promise.allSettled(unique.map(([p2]) => p2));
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 'rejected' && unique[i][1].critical !== false)
          throw Object.assign(
            new Error(`Durable write failed: ${results[i].reason?.message || results[i].reason || 'unknown'}`),
            { code: 'persistence_failed', causeCode: results[i].reason?.code || null });
      }
    }
  }
  // Auth configured (or production) without Supabase durable storage fails
  // closed — in-memory tenants would vanish on restart and leak across
  // isolates. ALLOW_LOCAL_MODE=1 is the explicit local-dev escape hatch.
  const durableMissing = () => (production || authConfigured) && !backend
    && String(env.ALLOW_LOCAL_MODE ?? '') !== '1' && !options.allowLocalProduction;
  const tokenStore = options.tokenStore || (core.TokenStore ? new core.TokenStore() : new FallbackTokenStore());
  const billingStore = options.billingStore || (core.BillingStore ? new core.BillingStore() : new FallbackBillingStore());
  const usageMeter = options.usageMeter || (core.UsageMeter ? new core.UsageMeter() : new FallbackUsageMeter());
  const logger = options.logger || (core.createLogger ? core.createLogger({ sink: options.logSink || (() => {}) }) : null);
  const metrics = options.metrics || (core.Metrics ? new core.Metrics() : null);
  const audit = options.audit || (core.AuditLog ? new core.AuditLog() : null);
  const pauseSwitch = options.pauseSwitch || (core.PauseSwitch ? new core.PauseSwitch() : null);
  const dedupe = options.dedupe || (core.WebhookDedupe ? new core.WebhookDedupe() : null);
  const seenDeliveries = new Set();
  const seenTelegramUpdates = new Set();
  const jobs = new Map(); // fallback ingestion jobs, keyed id, each stamped userId
  const userStates = new Map();
  function stateFor(userId) {
    const uid = String(userId || 'local');
    if (!userStates.has(uid)) userStates.set(uid, { syncPaused: false, syncPauseReason: null, vault: null, lastSync: null });
    return userStates.get(uid);
  }
  const state = stateFor('local'); // legacy/global sync state (webhooks, env vault)
  const ingestionInjected = options.ingestion !== undefined;

  // Vault sync + outbox first: every save path below enqueues through the
  // wrapped store (M6), and flush re-verifies the repo is still private
  // before writing (H4: verifyRepo passed to VaultSync).
  let vaultSync = options.vaultSync || null;
  const outbox = options.outbox || vaultSync?.outbox || (core.Outbox ? new core.Outbox() : null);
  const outboxConfigured = options.outboxConfigured !== undefined
    ? !!options.outboxConfigured
    : !!(options.outbox || options.vaultSync || backend
      || (env.ONE_BRAIN_VAULT_REPO && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY));
  // Installation token for ONE specific installation (the caller's own
  // mapping). The env installation/token are legacy LOCAL-tenant only and
  // are never used for another tenant.
  async function installationTokenFor(installationId, { legacyLocal = false } = {}) {
    if (legacyLocal && env.GITHUB_APP_INSTALLATION_TOKEN) return env.GITHUB_APP_INSTALLATION_TOKEN;
    if (!core.installationToken || !env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY
      || installationId == null || installationId === '') return null;
    const r = await core.installationToken({
      fetchFn, appId: env.GITHUB_APP_ID,
      privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
      installationId,
    });
    return r.token;
  }
  async function githubAppToken() {
    // Legacy local tenant only (env repo + env installation).
    return installationTokenFor(env.GITHUB_APP_INSTALLATION_ID, { legacyLocal: true });
  }
  function legacyLocalMapping() {
    if (!env.ONE_BRAIN_VAULT_REPO) return null;
    const [owner, repo] = String(env.ONE_BRAIN_VAULT_REPO).split('/');
    if (!owner || !repo) return null;
    return {
      owner, repo, fullName: `${owner}/${repo}`, private: true, legacyLocal: true,
      installationId: env.GITHUB_APP_INSTALLATION_ID || null,
    };
  }
  // The ONLY vault a user may sync/rebuild/verify: their stored mapping.
  // Env repo applies solely to the explicit 'local' tenant.
  async function mappingFor(userId) {
    const uid = String(userId || 'local');
    if (backend?.getVaultMapping) {
      // Backend configured: the DB mapping is AUTHORITATIVE. No in-memory
      // state.vault fallback and no env-repo fallback — a deleted (or
      // never-connected) account must not resurrect a vault from cache.
      const m = await backend.getVaultMapping(uid);
      return m?.fullName ? m : null;
    }
    const st = stateFor(uid);
    if (st.vault?.fullName) return st.vault;
    if (uid === 'local') return legacyLocalMapping();
    return null;
  }
  const syncCache = new Map(); // `${uid}|${fullName}|${installationId}` -> VaultSync
  function syncInstanceFor(userId, mapping) {
    const uid = String(userId || 'local');
    if (uid === 'local' && injectedVaultSync) return injectedVaultSync;
    if (!mapping?.fullName || !core.VaultSync) return null;
    const [owner, repo] = String(mapping.fullName).split('/');
    if (!owner || !repo) return null;
    // A tenant sync needs the GitHub App credentials to mint THEIR
    // installation token; without an installationId there is no token
    // source that belongs to them — refuse rather than borrow the env one.
    const legacyLocal = uid === 'local' && !!mapping.legacyLocal;
    if (!legacyLocal && (mapping.installationId == null || mapping.installationId === '')) return null;
    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) {
      if (!(legacyLocal && env.GITHUB_APP_INSTALLATION_TOKEN)) return null;
    }
    const key = `${uid}|${mapping.fullName}|${mapping.installationId ?? ''}`;
    if (syncCache.has(key)) return syncCache.get(key);
    const getToken = () => installationTokenFor(mapping.installationId, { legacyLocal });
    const sync = new core.VaultSync({
      fetchFn, owner, repo, outbox, store: storeFor(uid),
      getToken, verifyRepo: makeVerifyRepo(owner, repo, getToken),
    });
    syncCache.set(key, sync);
    return sync;
  }
  function makeVerifyRepo(owner, repo, getToken) {
    // Core VaultSync.flush calls this before committing; a public repo
    // throws vault_public there and sync pauses instead of writing.
    return async (arg = {}) => {
      if (!core.verifyVaultRepo) return { private: true, skipped: 'verify_unavailable' };
      const token = (arg && typeof arg === 'object' && arg.token) || await getToken();
      return core.verifyVaultRepo({ fetchFn, token, owner, repo });
    };
  }
  const injectedVaultSync = vaultSync || null;
  if (!vaultSync && core.VaultSync && env.ONE_BRAIN_VAULT_REPO && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY) {
    // Legacy env repo: explicit LOCAL tenant only, never other tenants.
    const [owner, repo] = String(env.ONE_BRAIN_VAULT_REPO).split('/');
    if (owner && repo) {
      const getToken = () => githubAppToken();
      vaultSync = new core.VaultSync({
        fetchFn, owner, repo, outbox, store,
        getToken, verifyRepo: makeVerifyRepo(owner, repo, getToken),
      });
    }
  } else if (vaultSync && !vaultSync.verifyRepo && vaultSync.owner && vaultSync.repo) {
    // Injected sync (tests/other hosts): retrofit the same re-check.
    try { vaultSync.verifyRepo = makeVerifyRepo(vaultSync.owner, vaultSync.repo, vaultSync.getToken || (() => githubAppToken())); }
    catch { /* frozen object: flush path still checks state.syncPaused */ }
  }

  // Rebuild/reindex saves come FROM the repo: no echo back. Suppression is
  // PER USER (uid -> depth): Alice's rebuild must never suppress Bob's
  // concurrent save, and vice versa.
  const suppressOutbox = new Map();
  async function withOutboxSuppressed(userId, fn) {
    const uid = String(userId || 'local');
    suppressOutbox.set(uid, (suppressOutbox.get(uid) || 0) + 1);
    try { return await fn(); }
    finally {
      const n = (suppressOutbox.get(uid) || 1) - 1;
      if (n <= 0) suppressOutbox.delete(uid); else suppressOutbox.set(uid, n);
    }
  }
  function enqueueUpsert(item, userId = 'local', generation = null) {
    if (isAccountDeleting(userId)) return; // never resurrect outbox rows
    // Strict mode: an unstamped outbox row could sync pre-deletion
    // content into a re-registered account's repo. Never enqueue it
    // (in-memory or durable); the item write itself is refused too.
    if (backend && strictAccountWrites && generation == null) return;
    if (suppressOutbox.get(String(userId || 'local')) || !item?.id || item.deduped) return;
    if (!backend?.enqueueOutbox && !(outboxConfigured && outbox?.enqueue)) return;
    try {
      const path = item.path || (core.itemPath ? core.itemPath(item) : `knowledge/${item.id}.md`);
      const content = core.renderMarkdown ? core.renderMarkdown(item)
        : `# ${item.title || item.id}\n\n${item.body || ''}\n`;
      // Skip an identical already-pending row (engine save + handler echo).
      try {
        const pending = outbox.pending ? outbox.pending(vaultIdFor(userId)) : [];
        if (Array.isArray(pending) && pending.some(r => r.path === path && r.action === 'upsert' && r.content === content)) return;
      } catch { /* pending() shape differs: enqueue anyway (core coalesces) */ }
      if (outbox?.enqueue) outbox.enqueue({ vaultId: vaultIdFor(userId), userId, generation: generation ?? null, path, content, action: 'upsert' });
      if (backend?.enqueueOutbox) trackWrite(backend.enqueueOutbox(userId, { path, content, action: 'upsert', generation: generation ?? null }), { userId });
    } catch (e) {
      log('error', 'outbox_enqueue_failed', { code: e.code || 'unknown', detail: String(e.message || e) });
    }
  }
  // Per-user wrapped stores: the ONLY store a request may touch is the one
  // bound to its authenticated userId. save/link enqueue vault upserts (M6)
  // under that user's vault id. Local-dev file vaults are per-user dirs;
  // durable mode delegates to the Supabase backend facade.
  const baseStore = store;
  const tenantStoreCache = new Map(); // raw per-user stores
  const wrappedStoreCache = new Map();
  function vaultIdFor(userId) {
    return core.vaultIdForUser ? core.vaultIdForUser(String(userId || 'local')) : (userId === 'local' ? 'local' : `user:${userId}`);
  }
  // Stores are bound to (userId, generation): writes from a queue job or
  // request belonging to a pre-deletion generation are refused by the
  // backend guard even after the account is re-registered.
  function rawStoreFor(userId, generation = null) {
    const uid = String(userId || 'local');
    if (backend?.storeForUser) {
      const key = generation == null ? uid : `${uid}|gen:${generation}`;
      if (!tenantStoreCache.has(key)) tenantStoreCache.set(key, backend.storeForUser(uid, generation));
      return tenantStoreCache.get(key);
    }
    return core.storeForUser ? core.storeForUser(baseStore, uid, tenantStoreCache) : baseStore;
  }
  function storeFor(userId, generation = null) {
    const uid = String(userId || 'local');
    const key = generation == null ? uid : `${uid}|gen:${generation}`;
    if (wrappedStoreCache.has(key)) return wrappedStoreCache.get(key);
    const raw = rawStoreFor(uid, generation);
    if (!raw || raw.__oneBrainWrapped) { wrappedStoreCache.set(key, raw); return raw; }
    const wrapped = Object.create(raw);
    wrapped.__oneBrainWrapped = true;
    wrapped.userId = uid;
    wrapped.generation = generation ?? null;
    for (let proto = raw; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor' || key === 'save' || key === 'linkToProject' || key === 'upsert') continue;
        try {
          const v = raw[key];
          if (typeof v === 'function' && !Object.prototype.hasOwnProperty.call(wrapped, key)) wrapped[key] = v.bind(raw);
        } catch { /* getter threw: delegation still covers it */ }
      }
    }
    if (typeof raw.save === 'function') {
      wrapped.save = (input) => {
        assertNotDeleting(uid);
        const item = raw.save(input);
        enqueueUpsert(item, uid, generation);
        if (item?.supersedes) { const old = raw.get?.(item.supersedes); if (old) enqueueUpsert(old, uid, generation); }
        return item;
      };
      wrapped.upsert = wrapped.save;
    }
    if (typeof raw.linkToProject === 'function') {
      wrapped.linkToProject = (id, project) => {
        assertNotDeleting(uid);
        const item = raw.linkToProject(id, project);
        if (item) enqueueUpsert(item, uid, generation);
        return item;
      };
    }
    wrappedStoreCache.set(key, wrapped);
    return wrapped;
  }
  const S = (user) => storeFor(userIdOf(user), user?.generation ?? null);
  // Account deletion: drop every in-memory trace of the tenant so nothing
  // cached (vault mapping, store items, sync instance, jobs, tokens,
  // outbox rows) can resurrect the deleted account in this process.
  function clearUserCaches(userId) {
    const uid = String(userId || 'local');
    userStates.delete(uid);
    for (const key of [...tenantStoreCache.keys()])
      if (key === uid || key.startsWith(`${uid}|gen:`)) tenantStoreCache.delete(key);
    for (const key of [...wrappedStoreCache.keys()])
      if (key === uid || key.startsWith(`${uid}|gen:`)) wrappedStoreCache.delete(key);
    for (const key of [...syncCache.keys()])
      if (key.startsWith(`${uid}|`)) syncCache.delete(key);
    for (const [jid, j] of jobs) if (String(j.userId || 'local') === uid) jobs.delete(jid);
    if (ingestion?.jobs instanceof Map)
      for (const [jid, j] of ingestion.jobs) if (String(j.userId || 'local') === uid) ingestion.jobs.delete(jid);
    if (ingestion?.byKey instanceof Map)
      for (const [k, j] of ingestion.byKey) if (String(j.userId || 'local') === uid) ingestion.byKey.delete(k);
    for (const key of [...usageRecordedJobs])
      if (key.startsWith(`${uid}:`)) usageRecordedJobs.delete(key);
    try {
      const rows = outbox?.pending ? outbox.pending(vaultIdFor(uid)) : [];
      if (Array.isArray(rows) && rows.length && outbox.ack) outbox.ack(rows.map(r => r.id));
    } catch { /* in-memory outbox shape differs: durable rows already deleted */ }
    try {
      if (tokenStore?.byId instanceof Map)
        for (const [id, row] of tokenStore.byId)
          if (String(row.userId) === uid) { tokenStore.byId.delete(id); tokenStore.byHash?.delete(row.hash); }
      if (tokenStore?.rows instanceof Map)
        for (const [id, row] of tokenStore.rows)
          if (String(row.userId) === uid) tokenStore.rows.delete(id);
    } catch { /* token store shape differs: DB tokens already deleted */ }
    suppressOutbox.delete(uid);
    if (uid === 'local') { state.vault = null; state.syncPaused = false; state.syncPauseReason = null; state.lastSync = null; }
  }
  // Default/local store kept for legacy handle.store consumers (worker queue
  // stamps userId and must use handle.storeFor(userId) — see worker).
  store = storeFor('local');

  let ingestion = options.ingestion;
  if (ingestion === undefined && core.IngestionEngine) {
    try {
      ingestion = new core.IngestionEngine({
        store: storeFor('local'), // per-submit store overrides (tenant isolation)
        ...(options.quotaLedger ? { quota: options.quotaLedger } : {}),
        providers: core.createProviders ? core.createProviders(env, fetchFn) : undefined,
        fetchFn,
        paused: () => isIngestionPaused(),
      });
    } catch { ingestion = null; }
  }

  function isIngestionPaused() {
    if (core.ingestionPaused) { try { return !!core.ingestionPaused(env, pauseSwitch); } catch { /* below */ } }
    if (String(env.ONE_BRAIN_PAUSE_INGESTION ?? '') === '1') return true;
    return !!(pauseSwitch && (typeof pauseSwitch.isPaused === 'function' ? pauseSwitch.isPaused() : pauseSwitch.paused));
  }
  function log(level, event, fields) {
    try {
      if (!logger) return;
      if (typeof logger[level] === 'function') logger[level](event, fields);
      else if (typeof logger === 'function') logger(level, event, fields);
    } catch { /* logging must never break a request */ }
  }
  function auditRecord(actor, action, target) {
    // No audit row identifying a deleting/deleted user; system rows land.
    if (actor && actor !== 'system' && isAccountDeleting(actor)) return;
    try { audit?.record?.({ actor: actor || 'system', action, target: target ?? null }); } catch { /* ignore */ }
    if (backend?.recordAudit) trackWrite(backend.recordAudit(actor || 'system', action, target ?? null), { critical: false, userId: actor || 'system' });
  }
  function metricInc(name, labels) { try { metrics?.inc?.(name, labels); } catch { /* ignore */ } }

  // Response helpers. Every response carries mode + request id headers.
  function respond(ctx, status, obj, extraHeaders = {}) {
    return {
      status,
      headers: {
        'content-type': 'application/json', 'x-content-type-options': 'nosniff',
        'x-one-brain-mode': mode, 'x-request-id': ctx.requestId, ...extraHeaders,
      },
      body: JSON.stringify(obj),
    };
  }
  function fail(ctx, status, code, message, fix) {
    return respond(ctx, status, { error: { code, message, cause: message, fix: fix || 'Check the request and retry.', docs: '/docs/errors/' + code } });
  }
  const notConfigured = (ctx, what, fix) =>
    fail(ctx, 503, 'not_configured', `${what} is not configured on this deployment.`, fix || 'See docs/ACTIVATION.md for the exact setup steps, then restart with the env set.');
  // Fail-closed auth errors (H1/H2): names of missing env only, never values.
  const authNotConfigured = (ctx) => fail(ctx, 503, 'auth_not_configured',
    authState.partial
      ? `Auth is partially configured (missing: ${authState.missing.join(', ')}). Refusing to fall back to open local mode.`
      : 'Auth is partially configured. Refusing to fall back to open local mode.',
    'Set a complete sign-in method: GitHub (GITHUB_OAUTH_CLIENT_ID + GITHUB_OAUTH_CLIENT_SECRET + SESSION_SECRET) or Google via Supabase (SUPABASE_URL + SUPABASE_ANON_KEY + SESSION_SECRET) — docs/ACTIVATION.md — or unset all auth env for loopback local-dev mode.');
  // L6: upstream/provider detail goes to the server log, never the client.
  function upstreamFail(ctx, status, code, message, fix, err) {
    log('error', 'upstream_error', { code, detail: String(err?.message || err || '') });
    return fail(ctx, status, code, message, fix);
  }

  function sessionUser(headers) {
    if (!env.SESSION_SECRET) return null;
    const cookies = core.parseCookies ? core.parseCookies(headers.cookie || '') : parseCookiesFallback(headers.cookie || '');
    const token = cookies[SESSION_COOKIE];
    if (!token) return null;
    const payload = core.verifySession ? core.verifySession(token, env.SESSION_SECRET) : fallbackVerifySession(token, env.SESSION_SECRET);
    if (!payload) return null;
    const gen = Number(payload.gen ?? payload.generation);
    const user = { id: String(payload.sub ?? payload.id ?? ''), login: payload.login || null, email: payload.email || null, emailVerified: payload.email_verified === true, name: payload.name || null, staff: !!payload.staff, via: 'session', provider: payload.provider || null, sessionGeneration: Number.isFinite(gen) && gen > 0 ? gen : null };
    if (isStaff(user)) user.staff = true;
    return user;
  }
  function staffList(name) {
    return String(env[name] || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  }
  function isStaff(user) {
    if (!user) return false;
    if (user.staff) return true;
    // Email-based staff requires a VERIFIED email: an unverified address
    // on a provider account must never grant the staff role.
    const emailVerified = user.emailVerified === true || user.email_verified === true;
    return staffList('STAFF_GITHUB_LOGINS').includes(String(user.login || '').toLowerCase())
      || staffList('STAFF_USER_IDS').includes(String(user.id || '').toLowerCase())
      || (emailVerified && staffList('STAFF_EMAILS').includes(String(user.email || '').toLowerCase()));
  }
  function bearerToken(headers) {
    const m = String(headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    return m ? m[1].trim() : null;
  }
  // Returns {user} or {error: response}. kind: 'read'|'capture'|'session'|'staff'
  // Identity is the tenant key: session sub, PAT owner, or (local-dev only)
  // x-one-brain-dev-user header / one_brain_dev_user cookie.
  async function authorize(ctx, headers, kind, { allowDeleting = false } = {}) {
    if (authState.partial) return { error: authNotConfigured(ctx) };
    if (durableMissing())
      return { error: fail(ctx, 503, 'supabase_not_configured',
        'Auth/production mode requires Supabase durable storage; refusing to serve tenants from memory/local files.',
        'Set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY and apply migrations (docs/ACTIVATION.md), or ALLOW_LOCAL_MODE=1 only for explicit local-dev.') };
    const session = sessionUser(headers);
    const pat = bearerToken(headers);
    // Durable deletion check on authorize: recheck a stale local tombstone
    // against the backend (fresh account, generation changed -> clear),
    // refuse writes for a durably deleted account even when deletion
    // happened in another isolate, and stamp user.generation so writes /
    // queue messages carry the account generation they belong to.
    const checkAccount = async (user) => {
      let state = null;
      let readError = null;
      try {
        state = await refreshAccountTombstone(user.id);
        if (!state) state = await accountStateOf(user.id);
      } catch (e) { readError = e; state = null; }
      user.generation = state?.exists && !state.deleted ? (state.generation ?? null) : null;
      user.accountDeleted = !!state?.deleted;
      user.generationVerified = false;
      if (kind === 'staff') {
        // Staff metadata routes never block on account state; stamp the
        // generation best-effort for staff-tenant writes (collect).
        if (state?.exists && !state.deleted
          && (user.sessionGeneration == null || user.sessionGeneration === state.generation))
          user.generationVerified = user.sessionGeneration != null;
        await readyUser(user.id, user.generation).catch(() => {});
        return null;
      }
      if (backend && strictAccountWrites) {
        // Fail closed: unknown account state must never proceed with
        // generation=null in production/auth mode.
        if (readError || !state)
          return fail(ctx, 503, 'account_state_unavailable',
            'Account state could not be verified; refusing to proceed.',
            'Retry shortly. If it persists, the operator should check Supabase connectivity (docs/ACTIVATION.md).');
        const stale = () => fail(ctx, 409, 'account_deleting',
          'This session belongs to a deleted account generation.',
          'Sign in again to use the fresh account.');
        if (user.via === 'session') {
          if (state.deleted) {
            if (user.sessionGeneration != null && user.sessionGeneration !== state.generation)
              return stale();
            user.generation = state.generation ?? null;
            user.generationVerified = user.sessionGeneration != null;
          } else if (!state.exists) {
            if (user.sessionGeneration != null) return stale(); // account row gone
            if (kind === 'read')
              return fail(ctx, 409, 'account_deleting',
                'No account record for this session.', 'Sign in again to create your account.');
            if (!allowDeleting) {
              // Valid session, no app_users row (predates the backend):
              // create/check the row properly, then stamp its generation.
              if (deletingUsers.has(String(user.id)) || deletedUsers.has(String(user.id))
                || backend.isAccountDeletedLocally?.(user.id))
                return fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.');
              try {
                const created = await backend.upsertUser({
                  id: user.id, email: user.email || null, emailVerified: user.emailVerified === true,
                  name: user.name || null, login: user.login || null, provider: user.provider || null,
                });
                clearAccountTombstone(user.id);
                state = await accountStateOf(user.id, { fresh: true });
                user.generation = state?.exists && !state.deleted
                  ? state.generation : (created?.generation ?? null);
                if (user.generation == null)
                  return fail(ctx, 503, 'account_state_unavailable',
                    'Account state could not be verified; refusing to proceed.', 'Sign in again.');
                user.generationVerified = true;
              } catch (e) {
                if (e.code === 'account_deleting')
                  return fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.');
                return fail(ctx, 503, 'account_state_unavailable',
                  'Account state could not be verified; refusing to proceed.',
                  'Retry shortly. If it persists, the operator should check Supabase connectivity (docs/ACTIVATION.md).');
              }
            }
          } else {
            // Live account: a session from another generation is stale
            // (delete + re-register since sign-in) for every kind,
            // including the delete endpoint. A legacy session with no
            // generation may read, but never write/delete.
            if (user.sessionGeneration != null && user.sessionGeneration !== state.generation)
              return stale();
            if (user.sessionGeneration == null && kind !== 'read')
              return fail(ctx, 409, 'account_deleting',
                'This session predates account-generation stamping.',
                'Sign in again, then retry.');
            user.generationVerified = user.sessionGeneration != null;
          }
        } else if (user.via === 'pat') {
          // verifyToken already checked fresh state + generation.
          if (!state.exists || state.deleted || user.generation == null
            || (user.tokenGeneration != null && user.tokenGeneration !== state.generation))
            return fail(ctx, 401, 'invalid_token',
              'That personal access token is not valid or was revoked.',
              'Create a new token in Settings → Tokens.');
          user.generationVerified = true;
        }
      } else if (user.via === 'session' && state?.exists
        && user.sessionGeneration != null && user.sessionGeneration !== state.generation) {
        return fail(ctx, 409, 'account_deleting',
          'This session belongs to a deleted account generation.',
          'Sign in again to use the fresh account.');
      }
      if (!allowDeleting && kind !== 'read' && (isAccountDeleting(user.id) || state?.deleted))
        return fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.');
      await readyUser(user.id, user.generation);
      return null;
    };
    if (pat) {
      let record = null;
      try {
        record = backend?.verifyToken ? await backend.verifyToken(pat)
          : tokenStore.verify ? await tokenStore.verify(pat) : null;
      } catch {
        // Fresh account-state read failed: fail closed, never proceed
        // with an unverified token / generation=null.
        return { error: fail(ctx, 503, 'account_state_unavailable',
          'Account state could not be verified; refusing to proceed.',
          'Retry shortly. If it persists, the operator should check Supabase connectivity (docs/ACTIVATION.md).') };
      }
      if (!record || !record.userId) return { error: fail(ctx, 401, 'invalid_token', 'That personal access token is not valid or was revoked.', 'Create a new token in Settings → Tokens.') };
      // PAT is bound to its owner (and that owner's vault). Legacy tokens
      // minted against the deployment vault id remain valid for their owner;
      // a token bound to some other vault is refused. Data access is scoped
      // by record.userId regardless — a PAT can never reach another tenant.
      const allowedVaults = [vaultIdFor(record.userId), vaultId, null, undefined, ''];
      if (!allowedVaults.includes(record.vaultId))
        return { error: fail(ctx, 401, 'invalid_token', 'That personal access token is not valid for this vault.', 'Create a new token in Settings → Tokens on this deployment.') };
      if (env.MCP_AUDIENCE && record.aud && record.aud !== env.MCP_AUDIENCE)
        return { error: fail(ctx, 401, 'invalid_audience', 'Token audience does not match this resource.', 'Use a token issued for this One Brain deployment.') };
      const scopes = [].concat(record.scopes || []);
      const user = { id: String(record.userId), login: null, staff: false, via: 'pat', scopes, tokenId: record.id, tokenGeneration: record.generation ?? null };
      if (kind === 'session' || kind === 'staff')
        return { error: fail(ctx, 403, 'forbidden_scope', 'This action needs a signed-in session, not a personal access token.', 'Sign in in the web app.') };
      if (kind === 'capture' && !scopes.includes('capture'))
        return { error: fail(ctx, 403, 'forbidden_scope', 'This token has read scope only; capture scope is required to write.', 'Create a token with capture scope in Settings → Tokens.') };
      if (kind === 'read' && !scopes.includes('read') && !scopes.includes('capture'))
        return { error: fail(ctx, 403, 'forbidden_scope', 'This token lacks read scope.', 'Create a token with read scope in Settings → Tokens.') };
      const blocked = await checkAccount(user);
      if (blocked) return { error: blocked };
      return { user };
    }
    if (session && session.id) {
      if (kind === 'staff' && !session.staff)
        return { error: fail(ctx, 403, 'forbidden', 'Staff only.', 'Sign in with a staff account (STAFF_GITHUB_LOGINS / STAFF_USER_IDS / STAFF_EMAILS).') };
      const blocked = await checkAccount(session);
      if (blocked) return { error: blocked };
      return { user: session };
    }
    if (!authConfigured && !production) {
      // Local-dev only: multiple dev users so isolation is testable without
      // Supabase. Never honoured when auth is configured or in production.
      const cookies = core.parseCookies ? core.parseCookies(headers.cookie || '') : parseCookiesFallback(headers.cookie || '');
      const rawDev = headers['x-one-brain-dev-user'] || cookies.one_brain_dev_user || 'local';
      const devId = (core.sanitizeUserId ? core.sanitizeUserId(rawDev) : String(rawDev)) || 'local';
      const user = { id: devId, login: devId, staff: devId === 'local' || staffList('STAFF_USER_IDS').includes(devId.toLowerCase()), via: 'local', scopes: ['read', 'capture'] };
      if (kind === 'staff' && !user.staff)
        return { error: fail(ctx, 403, 'forbidden', 'Staff only.', 'Use the default local user or a STAFF_USER_IDS dev user.') };
      const blocked = await checkAccount(user);
      if (blocked) return { error: blocked };
      return { user };
    }
    return { error: fail(ctx, 401, 'unauthenticated', 'Sign in with Google/GitHub or send a Bearer personal access token.', 'Open /auth/google or /auth/github, or create a token in Settings → Tokens.') };
  }
  // Durable stores reload the tenant's rows from Supabase before serving.
  async function readyUser(userId, generation = null) {
    const st = rawStoreFor(userId, generation);
    if (st?.ready) await st.ready();
  }
  // Staff metadata only: aggregate counts, never titles/bodies/urls.
  function aggregateStatus() {
    const agg = { items: 0, projects: 0, inbox: 0, decisions: 0, tenants: 0 };
    const seen = new Set();
    for (const [key, st] of tenantStoreCache) {
      const uid = String(key).split('|')[0];
      if (seen.has(uid)) continue; seen.add(uid); agg.tenants++;
      try { const c = st.status ? st.status() : {}; for (const k of ['items','projects','inbox','decisions']) agg[k] += c[k] || 0; } catch { /* ignore */ }
    }
    if (!agg.tenants) { try { Object.assign(agg, storeFor('local').status()); agg.tenants = 1; } catch { /* ignore */ } }
    return agg;
  }
  const userIdOf = (user) => String(user?.id || 'local');

  function plansList() {
    const raw = options.plans || core.PLANS || FALLBACK_PLANS; // injectable for quota tests
    const entries = Array.isArray(raw) ? raw.map(p => [p.id || p.name, p]) : Object.entries(raw);
    return entries.map(([id, p]) => ({
      id, name: p.name || id[0].toUpperCase() + id.slice(1),
      priceUsd: p.priceUsd ?? p.price_usd ?? p.price ?? 0,
      currency: 'USD', period: 'month',
      limits: {
        itemsPerMonth: p.itemsPerMonth ?? null,
        mediaMinutes: p.mediaMinutes ?? null,
        projects: p.projects === Infinity ? null : (p.projects ?? null),
        projectsUnlimited: p.projects === Infinity,
      },
      note: 'Limits gate new processing only. Existing data is never locked or deleted when a plan lapses.',
    }));
  }
  // H6: plan entitlement -> processing limits for the ingestion engine.
  async function quotaFor(userId) {
    const entitlement = await entitlementOf(userId);
    const plan = plansList().find(x => x.id === entitlement.plan) || plansList()[0];
    return {
      plan: entitlement.plan,
      quotaLimit: plan?.limits.itemsPerMonth ?? Infinity,
      mediaMinutesLimit: plan?.limits.mediaMinutes ?? Infinity,
    };
  }
  function mediaMinutesOf(input) {
    const f = input?.file;
    if (!f) return 0;
    const known = Number(f.durationSec ?? f.duration_sec ?? input.durationSec);
    if (Number.isFinite(known) && known > 0) return Math.ceil(known / 60);
    const knownMin = Number(f.durationMinutes ?? input.durationMinutes);
    if (Number.isFinite(knownMin) && knownMin > 0) return Math.ceil(knownMin);
    // Estimate from size for audio/video when duration is unknown
    // (~1 MB/min compressed speech); labelled an estimate, gates new work only.
    const mime = String(f.mimeType || f.mime || '');
    if (/^(audio|video)\//.test(mime)) {
      const bytes = Number(f.size) || (f.base64 ? Math.floor(String(f.base64).length * 3 / 4) : 0);
      return Math.max(1, Math.ceil(bytes / 1_000_000));
    }
    return 0;
  }
  async function entitlementOf(userId) {
    try {
      if (backend?.entitlement) return await backend.entitlement(userId);
      return billingStore.entitlement ? await billingStore.entitlement(userId) : { plan: 'free', status: 'free' };
    } catch { return { plan: 'free', status: 'free' }; }
  }
  async function usageSummaryOf(userId) {
    if (backend?.usageSummary) return backend.usageSummary(userId, monthStartISO());
    return usageMeter.summary ? usageMeter.summary(userId, monthStartISO()) : null;
  }
  async function pendingOutbox(userId = 'local') {
    // Durable rows are the restart-safe count; in-memory rows for the same
    // paths are the same work, so take the max, not the sum.
    let memory = 0;
    try {
      const rows = outbox?.pending ? outbox.pending(vaultIdFor(userId)) : outbox?.pending?.();
      memory = Array.isArray(rows) ? rows.length : 0;
    } catch { memory = 0; }
    let durable = 0;
    if (backend?.pendingOutbox) {
      try { durable = (await backend.pendingOutbox(userId)).length; } catch { durable = 0; }
    }
    let n = Math.max(memory, durable);
    // CLI / MCP-stdio saves waiting in the file outbox count as pending too
    // (local tenant only: the file outbox belongs to the local vault).
    if (String(userId) === 'local') {
      try { n += core.countFileOutbox ? core.countFileOutbox(fileOutboxRoot()) : 0; } catch { /* ignore */ }
    }
    return n;
  }
  // M6 residual: CLI + MCP-stdio saves append to <vault>/.onebrain-outbox.jsonl;
  // the next vault sync drains that file into the shared in-memory outbox.
  function fileOutboxRoot() {
    return options.vaultRoot || baseStore?.root || null;
  }
  function drainFileOutbox(userId = 'local') {
    if (isAccountDeleting(userId)) return { drained: 0, malformed: 0, failed: 0, skipped: 'account_deleting' };
    if (!core.drainFileOutbox || !outbox) return { drained: 0, malformed: 0, failed: 0 };
    try { return core.drainFileOutbox(fileOutboxRoot(), outbox, vaultIdFor(userId)); }
    catch (e) { log('error', 'file_outbox_drain_failed', { code: e.code || 'unknown' }); return { drained: 0, malformed: 0, failed: 0 }; }
  }
  async function flushVaultSync(userId = 'local', generation = null) {
    const uid = String(userId || 'local');
    await refreshAccountTombstone(uid).catch(() => null);
    if (isAccountDeleting(uid)) return { skipped: 'account_deleting', pendingOutbox: 0 };
    let acct = null;
    try { acct = await accountStateOf(uid, { fresh: true }); }
    catch {
      // Unknown account state: never commit to the vault repo.
      if (backend) return { skipped: 'account_state_unavailable', pendingOutbox: 0 };
    }
    if (acct?.deleted) return { skipped: 'account_deleting', pendingOutbox: 0 };
    if (generation != null && acct && (!acct.exists || acct.generation !== Number(generation)))
      return { skipped: 'account_deleting', pendingOutbox: 0 };
    if (backend && strictAccountWrites && generation == null && acct && !acct.exists)
      return { skipped: 'account_deleting', pendingOutbox: 0 };
    const currentGeneration = acct?.exists ? acct.generation : null;
    const st = stateFor(uid);
    const mapping = await mappingFor(uid);
    const sync = syncInstanceFor(uid, mapping);
    if (!sync) return { skipped: 'not_configured', pendingOutbox: await pendingOutbox(uid) };
    if (st.syncPaused || sync.paused)
      return { skipped: 'paused', reason: st.syncPauseReason || sync.pausedReason || 'paused', pendingOutbox: await pendingOutbox(uid) };
    // Durable outbox: load THIS user's pending rows (restart-safe) into
    // the in-memory outbox, commit to THEIR repo, then ack durable rows.
    let durableRows = [];
    if (backend?.pendingOutbox && outbox?.enqueue) {
      durableRows = await backend.pendingOutbox(uid); // chronological
      // Rows stamped with a pre-deletion generation never sync into the
      // re-registered account's repo; they are acked away below.
      const staleRows = durableRows.filter(r => (r.generation != null
        && currentGeneration != null && Number(r.generation) !== Number(currentGeneration))
        // Unstamped rows predating the current registration are
        // pre-deletion leftovers: ack away, never sync into the fresh repo.
        || (r.generation == null && acct?.user?.registeredAt && r.createdAt
          && Date.parse(r.createdAt) < Date.parse(acct.user.registeredAt)));
      if (staleRows.length) {
        durableRows = durableRows.filter(r => !staleRows.includes(r));
        await backend.ackOutbox?.(uid, staleRows.map(r => r.id).filter(Boolean)).catch(() => {});
      }
      // Latest-per-path only: a stale version must never commit over a
      // newer one. All rows (stale included) are acked after commit.
      const latestByPath = new Map();
      for (const row of durableRows) if (row.path) latestByPath.set(row.path, row);
      for (const row of latestByPath.values()) {
        try {
          outbox.enqueue({
            vaultId: vaultIdFor(uid), userId: uid, path: row.path,
            content: row.content ?? null, action: row.action || 'upsert',
          });
        } catch { /* malformed row: ack below would lose it; keep pending */ durableRows = durableRows.filter(r => r.path !== row.path); }
      }
    }
    const drained = uid === 'local' && !(backend && strictAccountWrites) ? drainFileOutbox(uid) : { drained: 0 };
    const result = await sync.flush(vaultIdFor(uid));
    if (result.committed > 0 && backend?.ackOutbox && durableRows.length)
      await backend.ackOutbox(uid, durableRows.map(r => r.id).filter(Boolean));
    return { ...result, fileOutboxDrained: drained.drained, pendingOutbox: await pendingOutbox(uid) };
  }
  async function rebuildUserVault(userId) {
    const uid = String(userId || 'local');
    await refreshAccountTombstone(uid).catch(() => null);
    if (isAccountDeleting(uid)) return { rebuilt: false, skipped: 'account_deleting' };
    let generation = null;
    if (backend && strictAccountWrites) {
      let acct = null;
      try { acct = await accountStateOf(uid, { fresh: true }); } catch { acct = null; }
      if (!acct?.exists || acct.deleted)
        return { rebuilt: false, skipped: 'account_deleting' };
      generation = acct.generation;
    } else {
      generation = await accountGenerationOf(uid);
    }
    const mapping = await mappingFor(uid);
    if (!mapping?.fullName) return { rebuilt: false, skipped: 'not_configured' };
    const legacyLocal = uid === 'local' && !!mapping.legacyLocal;
    if (!legacyLocal && (mapping.installationId == null || mapping.installationId === ''))
      return { rebuilt: false, skipped: 'not_configured' };
    if (!core.rebuildIndex) return { rebuilt: false, skipped: 'not_configured' };
    const token = await installationTokenFor(mapping.installationId, { legacyLocal });
    if (!token) return { rebuilt: false, skipped: 'not_configured' };
    const [owner, repo] = String(mapping.fullName).split('/');
    await readyUser(uid, generation);
    const count = await withOutboxSuppressed(uid, () =>
      core.rebuildIndex({ fetchFn, token, owner, repo, store: storeFor(uid, generation) }));
    return { rebuilt: true, mode: 'github', items: count, repo: mapping.fullName };
  }
  function deleteLocalItem(id, user) {
    const store = S(user);
    const item = store.get(id);
    if (!item) return null;
    // Enqueue the vault-repo file delete when sync is wired (delete != purge:
    // git history keeps the content; purge is documented, not automated).
    if (item.path && !(backend && strictAccountWrites && user?.generation == null)
      && (backend?.enqueueOutbox || (outboxConfigured && outbox))) {
      try {
        if (core.deleteItem && outbox) core.deleteItem(outbox, vaultIdFor(userIdOf(user)), item.path);
        if (backend?.enqueueOutbox)
          trackWrite(backend.enqueueOutbox(userIdOf(user), { path: item.path, content: null, action: 'delete', generation: user?.generation ?? null }), { userId: userIdOf(user) });
      } catch { /* local delete still proceeds */ }
    }
    if (typeof store.delete === 'function') { try { store.delete(id); } catch { /* below */ } }
    if (store.root && item.path) {
      const full = resolve(join(store.root, item.path));
      const root = resolve(store.root);
      if ((full === root || full.startsWith(root + sep)) && existsSync(full)) unlinkSync(full);
    }
    return item;
  }
  const usageRecordedJobs = new Set();
  async function recordUsageOnce(user, job, mediaMinutes = 0, generation = null) {
    // H6: usage is recorded only when a job commits (ready), once per job —
    // never for failures, duplicates or needs_input link cards. Durable
    // record is idempotent per job id, so restart/redelivery cannot
    // double-count even when this in-memory set is empty.
    const uid = typeof user === 'string' ? user : userIdOf(user);
    const gen = generation ?? job?.generation ?? (typeof user === 'object' ? user?.generation : null) ?? null;
    await refreshAccountTombstone(uid).catch(() => null);
    if (isAccountDeleting(uid)) return { duplicate: false, skipped: true };
    const key = job?.id || job?.itemId;
    const cacheKey = key ? `${uid}:${key}` : null;
    if (cacheKey && usageRecordedJobs.has(cacheKey)) return { duplicate: true };
    if (cacheKey) usageRecordedJobs.add(cacheKey);
    let duplicate = false; let skipped = false;
    const record = async (kind, units) => {
      if (backend?.recordUsage) {
        const r = await backend.recordUsage(uid, { kind, units, jobId: key || null, generation: gen });
        if (r?.duplicate) duplicate = true;
        if (r?.skipped) skipped = true;
      } else {
        try { usageMeter.record?.(uid, { kind, units }); } catch { /* metering never blocks capture */ }
      }
    };
    const p = (async () => { await record('item', 1); if (mediaMinutes > 0) await record('mediaMinutes', mediaMinutes); })();
    trackWrite(p, { userId: uid });
    await p;
    return { duplicate, ...(skipped ? { skipped: true } : {}) };
  }
  function publicJob(job) {
    if (!job) return null;
    const { _input, ...rest } = job;
    // L6: job errors carry upstream detail; clients get code + generic text.
    if (rest.error) {
      log('error', 'ingestion_job_error', { code: rest.error.code || 'ingestion_failed', detail: String(rest.error.message || '') });
      rest.error = { code: rest.error.code || 'ingestion_failed', message: 'Ingestion did not complete. Retry, or add the content as a note/file.' };
    }
    return rest;
  }
  // Shared ingestion path for /v1/ingestions, Telegram and Shortcut capture.
  async function runIngestion(ctx, user, input) {
    await refreshAccountTombstone(userIdOf(user)).catch(() => null);
    if (isAccountDeleting(userIdOf(user)))
      return { error: fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.') };
    // Generation this capture belongs to (authorize stamps it; webhook/
    // telegram users are resolved here). Completion writes carry it, so a
    // delete+re-register during extraction refuses them.
    const generation = user?.generation ?? await accountGenerationOf(userIdOf(user));
    if (user && typeof user === 'object') user.generation = generation;
    // Strict mode: unknown/absent account (generation=null) never
    // captures — e.g. a Telegram user id with no registered account.
    if (backend && strictAccountWrites && generation == null)
      return { error: fail(ctx, 409, 'account_deleting',
        'No registered account for this capture.',
        'Sign in once to create the account, then capture again.') };
    if (isIngestionPaused())
      return { error: fail(ctx, 503, 'ingestion_paused', 'Ingestion is paused by the operator. Existing data is unaffected.', 'Try again later; reads and search still work.') };
    const { url, note, body, title, project, file } = input || {};
    let classified = null;
    if (url) {
      classified = core.classifySource ? core.classifySource(url) : core.classifyUrl(url);
      if (!classified.ok) return { error: fail(ctx, 400, classified.code, classified.message, classified.fix) };
    }
    if (!url && !note && !body && !file)
      return { error: fail(ctx, 400, 'missing_input', 'Send a url, a note, or a file.', 'Paste a link, write a note, or attach a file (base64).') };
    if (file && file.base64 && String(file.base64).length > 7_000_000)
      return { error: fail(ctx, 413, 'too_large', 'File too large (about 5 MB limit).', 'Send a smaller file.') };
    metricInc('ingestions_total', { platform: classified?.platform || (file ? 'upload' : 'note') });
    // H6: resolve plan entitlement -> limits; pass to the engine and also
    // pre-check recorded usage (link cards need no processing, so no quota).
    const quota = await quotaFor(userIdOf(user));
    const store = S(user);
    const mediaMinutes = mediaMinutesOf(input);
    const needsProcessing = !classified?.needsInput;
    if (needsProcessing) {
      let summary = null;
      try { summary = await usageSummaryOf(userIdOf(user)); } catch { summary = null; }
      const usedItems = summary?.byKind?.item ?? null;
      const usedMedia = (summary?.byKind?.mediaMinutes ?? 0) + (summary?.byKind?.media ?? 0);
      if ((usedItems !== null && usedItems + 1 > quota.quotaLimit)
        || (mediaMinutes > 0 && usedMedia + mediaMinutes > quota.mediaMinutesLimit))
        return { error: fail(ctx, 429, 'quota_exceeded',
          `Monthly ${quota.plan} plan quota reached. Existing data stays readable and exportable.`,
          'Upgrade the plan or wait for the next period.') };
    }

    if (ingestion && typeof ingestion.submit === 'function') {
      // Core engine also reads a constructor-level quotaLimit; keep it in
      // step with the resolved plan (submit args carry it too, H6).
      if (!ingestionInjected && 'quotaLimit' in ingestion) ingestion.quotaLimit = quota.quotaLimit;
      let job;
      try {
        job = await ingestion.submit({
          userId: userIdOf(user), vaultId: vaultIdFor(userIdOf(user)), store, url: url || null,
          note: note || body || '', project: project || null,
          plan: quota.plan, quotaLimit: quota.quotaLimit,
          mediaMinutes, mediaMinutesLimit: quota.mediaMinutesLimit, mediaLimit: quota.mediaMinutesLimit,
          file: file ? { name: file.name || 'upload', mimeType: file.mimeType || file.mime || '', base64: file.base64 || '', text: file.text, size: file.size, durationSec: file.durationSec ?? file.duration_sec } : null,
        });
      } catch (e) {
        if (e.code === 'ingestion_paused') return { error: fail(ctx, 503, 'ingestion_paused', 'Ingestion is paused by the operator.', 'Try again later.') };
        if (e.code === 'quota_exceeded') return { error: fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.', 'Upgrade the plan or wait for the next period.') };
        throw e;
      }
      // Deletion (or delete+re-register) may have happened while
      // extraction ran, in this or another isolate: skip every completion
      // write (usage, outbox echo, job row) so nothing recreates rows.
      // The backend write guard also refuses/rolls back the engine save.
      const acctAfter = await accountStateOf(userIdOf(user), { fresh: true }).catch(() => null);
      if (isAccountDeleting(userIdOf(user)) || acctAfter?.deleted
        || (backend && strictAccountWrites && !acctAfter)
        || (generation != null && acctAfter && (!acctAfter.exists || acctAfter.generation !== Number(generation))))
        return { error: fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.') };
      const pub = publicJob(job);
      if (pub.status === 'failed' && pub.error?.code === 'quota_exceeded')
        return { error: fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.', 'Upgrade the plan or wait for the next period.') };
      const item = pub.itemId ? store.get(pub.itemId) : null;
      if (pub.status === 'ready' && !pub.deduped && !pub.duplicate) void recordUsageOnce(user, pub, mediaMinutes, generation).catch(() => {});
      // Injected engines may save outside the wrapped store; echo the upsert
      // (identical pending rows are skipped in enqueueUpsert).
      if (ingestionInjected && item && pub.status !== 'failed') enqueueUpsert(item, userIdOf(user), generation);
      if (backend?.saveJob) trackWrite(backend.saveJob(userIdOf(user), { ...pub, userId: userIdOf(user), generation }), { userId: userIdOf(user) });
      return {
        status: 201,
        payload: {
          ingestion: {
            id: pub.id, status: pub.status, itemId: pub.itemId || null,
            platform: classified?.platform || (file ? 'upload' : 'note'),
            unsupportedSocial: !!classified?.unsupportedSocial,
            message: classified?.note || (pub.status === 'needs_input'
              ? 'Link card saved. Add a file or your own note — we never scrape this platform.'
              : pub.status === 'ready' ? 'Saved to your brain.' : `Ingestion ${pub.status}.`),
            error: pub.error || null,
          },
          item,
        },
      };
    }
    // No engine: Phase 0+1 behaviour — link card / note, clearly labelled.
    if (url) {
      const item = store.save({
        kind: 'link-card', title: title || `${classified.platform} link`,
        body: [note || body || '', classified.note].filter(Boolean).join('\n\n'),
        source_url: classified.url, platform: classified.platform, project, status: 'needs_input',
      });
      const job = { userId: userIdOf(user), generation, id: item.id, status: 'needs_input', itemId: item.id, platform: classified.platform, createdAt: new Date().toISOString(), _input: input };
      jobs.set(job.id, job);
      if (backend?.saveJob) trackWrite(backend.saveJob(userIdOf(user), { ...publicJob(job), userId: userIdOf(user), generation }), { userId: userIdOf(user) });
      return { status: 201, payload: { ingestion: { id: item.id, status: 'needs_input', itemId: item.id, platform: classified.platform, unsupportedSocial: !!classified.unsupportedSocial, message: classified.note }, item } };
    }
    if (file) {
      const text = file.text || (file.base64 && /^text\//.test(file.mimeType || file.mime || '')
        ? Buffer.from(file.base64, 'base64').toString('utf8') : '');
      const item = store.save({
        kind: 'note', title: title || file.name || 'Uploaded file',
        body: [note || '', text].filter(Boolean).join('\n\n') || 'File captured. Extraction is not configured on this deployment — add a note so it is searchable.',
        project,
      });
      void recordUsageOnce(user, { id: item.id }, mediaMinutes, generation).catch(() => {});
      const job = { userId: userIdOf(user), generation, id: item.id, status: 'inbox', itemId: item.id, platform: 'upload', createdAt: new Date().toISOString(), _input: input };
      jobs.set(job.id, job);
      if (backend?.saveJob) trackWrite(backend.saveJob(userIdOf(user), { ...publicJob(job), userId: userIdOf(user), generation }), { userId: userIdOf(user) });
      return { status: 201, payload: { ingestion: { id: item.id, status: 'inbox', itemId: item.id, platform: 'upload', message: 'File note saved to inbox. Extraction is not configured here.' }, item } };
    }
    const item = store.save({ kind: 'note', title: title || 'Captured note', body: note || body, project });
    void recordUsageOnce(user, { id: item.id }, mediaMinutes, generation).catch(() => {});
    const job = { userId: userIdOf(user), generation, id: item.id, status: 'inbox', itemId: item.id, platform: 'note', createdAt: new Date().toISOString(), _input: input };
    jobs.set(job.id, job);
    return { status: 201, payload: { ingestion: { id: item.id, status: 'inbox', itemId: item.id, platform: 'note', message: 'Saved to inbox.' }, item } };
  }
  async function getJob(id, user) {
    const uid = userIdOf(user);
    if (backend?.getJob) { const j = await backend.getJob(uid, id); if (j) return publicJob(j); }
    if (ingestion?.getJob) { const j = ingestion.getJob(id); if (j && String(j.userId) === uid) return publicJob(j); if (j) return null; }
    if (jobs.has(id)) { const j = jobs.get(id); return String(j.userId || 'local') === uid ? publicJob(j) : null; }
    const item = S(user).get(id);
    if (item) return { id: item.id, status: item.status === 'needs_input' ? 'needs_input' : item.status, itemId: item.id, platform: item.platform || null };
    return null;
  }
  function secureCookies(headers = {}) {
    return env.COOKIE_SECURE === '1'
      || String(env.PUBLIC_BASE_URL || '').startsWith('https://')
      || String(headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  }
  function redirectUri() {
    return env.GITHUB_OAUTH_REDIRECT_URI
      || (env.PUBLIC_BASE_URL ? `${String(env.PUBLIC_BASE_URL).replace(/\/$/, '')}/auth/github/callback` : 'http://127.0.0.1:8787/auth/github/callback');
  }
  function staffLogins() {
    return String(env.STAFF_GITHUB_LOGINS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  }

  async function handle({ method = 'GET', url = '/', headers = {}, bodyText = '' } = {}) {
    const parsed = new URL(url, 'http://localhost');
    const p = parsed.pathname;
    const ctx = { requestId: core.newRequestId ? core.newRequestId() : 'req_' + randomBytes(8).toString('hex') };
    const started = Date.now();
    let response;
    await runWithRequestContext(async () => {
    try {
      response = await route(ctx, method.toUpperCase(), p, parsed, headers, bodyText);
    } catch (e) {
      if (e.code === 'too_large') response = fail(ctx, 413, 'too_large', 'Request body too large.');
      else if (e.code === 'malformed_json') response = fail(ctx, 400, 'malformed_json', 'Request body is not valid JSON.', 'Send valid JSON.');
      else if (e.code === 'account_deleting') {
        response = fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.');
      } else if (['invalid_id', 'supersedes_not_found', 'duplicate_project', 'path_outside_vault', 'symlink_outside_vault'].includes(e.code)) {
        log('error', 'request_error', { code: e.code, detail: String(e.message || '') });
        response = fail(ctx, 400, e.code, 'The request could not be applied to the vault.');
      } else {
        log('error', 'request_error', { code: e.code || 'internal', detail: String(e.message || e) });
        response = fail(ctx, 500, 'internal', 'Internal error.'); // never leak internals (L6)
      }
    }
    // Structured log per request: method/path/status/ms only — never body,
    // headers, cookies or tokens (core logger also scrubs sensitive keys).
    const status = response ? response.status : 200; // null = static file, served by caller
    log(status >= 500 ? 'error' : 'info', 'http_request', {
      requestId: ctx.requestId, method: method.toUpperCase(), path: p,
      status, ms: Date.now() - started, mode,
    });
    metricInc('http_requests_total', { method: method.toUpperCase(), status: String(status) });
    try { metrics?.observe?.('http_request_ms', Date.now() - started); } catch { /* ignore */ }
    try {
      await flushPersistence();
    } catch (e) {
      // Structured error, never a false success / unhandled throw. An
      // already-failed response keeps its original error.
      log('error', 'persistence_failed', { code: e.causeCode || e.code || 'unknown' });
      if (e.causeCode === 'account_deleting' && (!response || response.status < 400))
        response = fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.');
      else if (!response || response.status < 400)
        response = fail(ctx, 500, 'persistence_failed',
          'Your change could not be saved durably. Nothing was confirmed; please retry.',
          'Retry the request. If it persists, the operator should check Supabase connectivity (docs/ACTIVATION.md).');
    }
    });
    return response;
  }
  function jsonBody(bodyText) {
    if (!bodyText) return {};
    try { return JSON.parse(bodyText); }
    catch { throw Object.assign(new Error('malformed_json'), { code: 'malformed_json' }); }
  }

  async function route(ctx, method, p, parsed, headers, bodyText) {
    const flags = configuredFlags(env);
    // M11: public liveness only — no config/vault detail unauthenticated.
    if (p === '/health' && method === 'GET') return respond(ctx, 200, { ok: true });
    if (p === '/v1/config' && method === 'GET') return respond(ctx, 200, {
      mode,
      googleAuth: !!authState.google,
      githubAuth: !!authState.github,
      githubConnect: !!(env.GITHUB_APP_CLIENT_ID || oauthClientId(env)),
    });
    // H2 fail closed: partial auth env never falls back to local mode.
    if (authState.partial && (p.startsWith('/v1/') || p === '/mcp' || p.startsWith('/auth/') || p === '/metrics'))
      return authNotConfigured(ctx);
    if (durableMissing() && (p.startsWith('/v1/') || p === '/mcp' || p.startsWith('/auth/')))
      return fail(ctx, 503, 'supabase_not_configured',
        'Auth/production mode requires Supabase durable storage; refusing to serve tenants from memory/local files.',
        'Set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY and apply migrations (docs/ACTIVATION.md), or ALLOW_LOCAL_MODE=1 only for explicit local-dev.');
    // M9 CSRF defence-in-depth: cookie-authenticated mutations with an
    // Origin header must match PUBLIC_BASE_URL origin (else the Host).
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && headers.origin
      && String(headers.cookie || '').includes(SESSION_COOKIE + '=')) {
      let originOk = false;
      try {
        const origin = new URL(headers.origin);
        if (env.PUBLIC_BASE_URL) originOk = origin.origin === new URL(env.PUBLIC_BASE_URL).origin;
        else originOk = !!headers.host && origin.host === headers.host;
      } catch { originOk = false; }
      if (!originOk)
        return fail(ctx, 403, 'origin_mismatch', 'Origin does not match this deployment.', 'Use the One Brain web app on its own origin.');
    }
    if (p === '/v1/health/detail' && method === 'GET') {
      const a = await authorize(ctx, headers, 'staff'); // staff in auth mode, open in local
      if (a.error) return a.error;
      return respond(ctx, 200, {
        ok: true, service: 'one-brain-api', phase: '2-5', mode,
        configured: flags, coreModules: coreModulesLoaded,
        ingestionPaused: isIngestionPaused(),
        vault: aggregateStatus(), storage: backend ? 'supabase-durable' : 'local-dev file vault (labelled, not production)',
        note: mode === 'local'
          ? 'Local mode: no auth env configured. Loopback only — do not expose beyond this machine.'
          : 'Auth configured. Activation state per flag above; a flag being true means env is set, not that the provider was live-verified.',
      });
    }
    if (p === '/metrics' && method === 'GET') {
      const a = await authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      return respond(ctx, 200, { metrics: metrics?.snapshot ? metrics.snapshot() : { counters: {}, observations: {} } });
    }
    if (p === '/v1/audit' && method === 'GET') {
      const a = await authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      const limit = Math.max(1, Math.min(Number(parsed.searchParams.get('limit')) || 100, 500));
      const rows = backend?.listAudit ? await backend.listAudit(limit) : (audit?.list ? audit.list(limit) : []);
      return respond(ctx, 200, { audit: rows });
    }
    if (p === '/.well-known/oauth-protected-resource' && method === 'GET') {
      const base = String(env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
      return respond(ctx, 200, {
        resource: env.MCP_AUDIENCE || (base ? `${base}/mcp` : '/mcp'),
        authorization_servers: env.OAUTH_AUTHORIZATION_SERVER ? [env.OAUTH_AUTHORIZATION_SERVER] : [],
        scopes_supported: ['read', 'capture'],
        bearer_methods_supported: ['header'],
        resource_documentation: '/docs/SECURITY.md',
        note: 'Personal access tokens (Settings → Tokens) are accepted as Bearer tokens. PATs carry no aud claim; audience checking applies to future OAuth access tokens.',
      });
    }
    // ---- remote MCP ---------------------------------------------------------
    if (p === '/mcp' && method === 'POST') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const msg = jsonBody(bodyText);
      // L4: a tools/call without an id is a notification — never execute it.
      if (msg?.method === 'tools/call' && (msg.id === undefined || msg.id === null))
        return { status: 202, headers: { 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId }, body: '' };
      const user = a.user;
      const canCapture = !user.accountDeleted && (user.via !== 'pat' || (user.scopes || []).includes('capture'))
        && !(backend && strictAccountWrites && user.via === 'session' && !user.generationVerified);
      const out = mcpHandle(S(user), msg, {
        authorize: (toolName) => toolScope(toolName) !== 'capture' || canCapture,
        onSave: (item) => enqueueUpsert(item, userIdOf(user), user.generation ?? null),
      });
      if (out === null) return { status: 202, headers: { 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId }, body: '' };
      auditRecord(userIdOf(user), 'mcp.' + (msg.method || 'unknown'), msg.params?.name || null);
      return respond(ctx, 200, out);
    }
    if (p === '/mcp') return fail(ctx, 405, 'method_not_allowed', 'Remote MCP is POST JSON-RPC only.', 'POST {jsonrpc:"2.0",method:"tools/list"} with a Bearer token.');
    // ---- auth: Google via Supabase -----------------------------------------
    if (p === '/auth/google' && method === 'GET') {
      if (!authState.google)
        return notConfigured(ctx, 'Google sign-in', 'Set SUPABASE_URL + SUPABASE_ANON_KEY + SESSION_SECRET and enable the Google provider in Supabase Auth (docs/ACTIVATION.md).');
      const pkce = core.pkcePair();
      const redirectTo = env.SUPABASE_AUTH_REDIRECT_URI
        || (env.PUBLIC_BASE_URL ? `${String(env.PUBLIC_BASE_URL).replace(/\/$/, '')}/auth/google/callback` : 'http://127.0.0.1:8787/auth/google/callback');
      const authorizeUrl = core.supabaseGoogleAuthorizeUrl({ supabaseUrl: env.SUPABASE_URL, redirectTo, challenge: pkce.challenge });
      return {
        status: 302,
        headers: {
          location: authorizeUrl, 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
          'set-cookie': [cookieString(VERIFIER_COOKIE, pkce.verifier, { maxAgeSec: 600, secure: secureCookies(headers) })],
        },
        body: '',
      };
    }
    if (p === '/auth/google/callback' && method === 'GET') {
      if (!authState.google)
        return notConfigured(ctx, 'Google sign-in', 'Set SUPABASE_URL + SUPABASE_ANON_KEY + SESSION_SECRET (docs/ACTIVATION.md).');
      const code = parsed.searchParams.get('code');
      if (!code) return fail(ctx, 400, 'oauth_code_missing', 'Supabase did not return a code.', 'Start again from /auth/google.');
      const cookies = core.parseCookies ? core.parseCookies(headers.cookie || '') : parseCookiesFallback(headers.cookie || '');
      let claims;
      try {
        const tokenJson = await core.exchangeSupabaseCode({
          fetchFn, supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY,
          code, verifier: cookies[VERIFIER_COOKIE],
        });
        claims = await core.verifySupabaseJwt(tokenJson.access_token, {
          fetchFn, supabaseUrl: env.SUPABASE_URL, jwtSecret: env.SUPABASE_JWT_SECRET || null,
        });
      } catch (e) {
        return upstreamFail(ctx, 401, e.code || 'oauth_exchange_failed', 'Google sign-in could not be verified.', 'Try signing in again from /auth/google.', e);
      }
      const gUser = core.userFromSupabaseClaims(claims);
      const payload = {
        sub: gUser.id, login: null, email: gUser.email, name: gUser.name,
        email_verified: gUser.emailVerified === true,
        provider: 'google', staff: isStaff(gUser),
      };
      try {
        // Stamp the account generation into the session: a session from
        // before a delete + re-register is stale and refused.
        const registered = backend?.upsertUser
          ? await backend.upsertUser({ ...gUser, provider: 'google' }) : null;
        if (registered?.generation != null) payload.gen = registered.generation;
        clearAccountTombstone(payload.sub);
      } catch (e) {
        if (e.code === 'account_deleting')
          return fail(ctx, 409, 'account_deleting', 'Account deletion is in progress.', 'Sign in again once it finishes to create a fresh account.');
        throw e;
      }
      const ttlSec = sessionTtlSec(env);
      const sessionToken = core.signSession ? core.signSession(payload, env.SESSION_SECRET, { ttlSec }) : fallbackSignSession(payload, env.SESSION_SECRET, ttlSec);
      auditRecord(payload.sub, 'auth.login.google', gUser.email);
      return {
        status: 302,
        headers: {
          location: '/#/onboarding', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
          'set-cookie': [
            cookieString(SESSION_COOKIE, sessionToken, { secure: secureCookies(headers), maxAgeSec: ttlSec }),
            cookieString(VERIFIER_COOKIE, '', { maxAgeSec: 0, secure: secureCookies(headers) }),
          ],
        },
        body: '',
      };
    }
    // ---- auth: GitHub OAuth -------------------------------------------------
    if (p === '/auth/github' && method === 'GET') {
      if (!authConfigured)
        return notConfigured(ctx, 'GitHub sign-in', 'Set GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET and SESSION_SECRET (docs/ACTIVATION.md), then restart.');
      const stateValue = core.createOAuthState ? core.createOAuthState() : randomBytes(32).toString('hex');
      const pkce = core.pkcePair ? core.pkcePair() : (() => {
        const verifier = b64url(randomBytes(32));
        return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
      })();
      const authorizeUrl = core.githubAuthorizeUrl
        ? core.githubAuthorizeUrl({ clientId: oauthClientId(env), redirectUri: redirectUri(), state: stateValue, challenge: pkce.challenge, scope: 'read:user user:email' })
        : `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(oauthClientId(env))}&redirect_uri=${encodeURIComponent(redirectUri())}&state=${stateValue}&code_challenge=${pkce.challenge}&code_challenge_method=S256&scope=${encodeURIComponent('read:user user:email')}`;
      const secure = secureCookies(headers);
      return {
        status: 302,
        headers: {
          location: authorizeUrl, 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
          'set-cookie': [
            cookieString(STATE_COOKIE, stateValue, { maxAgeSec: 600, secure }),
            cookieString(VERIFIER_COOKIE, pkce.verifier, { maxAgeSec: 600, secure }),
          ],
        },
        body: '',
      };
    }
    if (p === '/auth/github/callback' && method === 'GET') {
      if (!authConfigured)
        return notConfigured(ctx, 'GitHub sign-in', 'Set the GitHub OAuth env (docs/ACTIVATION.md), then restart.');
      const code = parsed.searchParams.get('code');
      const stateParam = parsed.searchParams.get('state');
      const cookies = core.parseCookies ? core.parseCookies(headers.cookie || '') : parseCookiesFallback(headers.cookie || '');
      if (!code) return fail(ctx, 400, 'oauth_code_missing', 'GitHub did not return a code.', 'Start again from /auth/github.');
      if (!timingSafeStringEqual(stateParam, cookies[STATE_COOKIE])) // M9 timing-safe state check
        return fail(ctx, 400, 'oauth_state_mismatch', 'OAuth state check failed. Sign-in was not completed.', 'Start again from /auth/github in the same browser.');
      let tokenJson;
      try {
        tokenJson = core.exchangeOAuthCode
          ? await core.exchangeOAuthCode({
              fetchFn, clientId: oauthClientId(env), clientSecret: oauthClientSecret(env),
              code, redirectUri: redirectUri(), verifier: cookies[VERIFIER_COOKIE],
            })
          : await (async () => {
              const res = await fetchFn('https://github.com/login/oauth/access_token', {
                method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({ client_id: oauthClientId(env), client_secret: oauthClientSecret(env), code, redirect_uri: redirectUri(), code_verifier: cookies[VERIFIER_COOKIE] }),
              });
              const json = await res.json().catch(() => null);
              if (!res.ok || !json?.access_token) throw Object.assign(new Error('oauth_exchange_failed'), { code: 'oauth_exchange_failed' });
              return json;
            })();
      } catch (e) {
        return upstreamFail(ctx, 502, e.code || 'oauth_exchange_failed', 'GitHub sign-in exchange failed.', 'Check the OAuth app client id/secret and callback URL (docs/ACTIVATION.md).', e);
      }
      const accessToken = tokenJson.access_token || tokenJson.accessToken || tokenJson.token;
      let ghUser = tokenJson.user || null;
      if (!ghUser) {
        try {
          const res = await fetchFn('https://api.github.com/user', {
            headers: { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json', 'user-agent': 'one-brain' },
          });
          if (res.ok) ghUser = await res.json();
        } catch { /* handled below */ }
      }
      if (!ghUser || !(ghUser.id || ghUser.login))
        return fail(ctx, 502, 'oauth_user_failed', 'Could not read your GitHub profile after sign-in.', 'Try signing in again; check the OAuth app scopes (read:user user:email).');
      const login = ghUser.login || null;
      // Verified primary email (staff-by-email requires it); /user email
      // alone is not proof of verification.
      let email = ghUser.email || null, emailVerified = false;
      try {
        const er = await fetchFn('https://api.github.com/user/emails', {
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json', 'user-agent': 'one-brain' },
        });
        if (er.ok) {
          const emails = await er.json();
          const primary = Array.isArray(emails) ? (emails.find(e => e.primary) || emails[0]) : null;
          if (primary?.email) { email = primary.email; emailVerified = primary.verified === true; }
        }
      } catch { /* email stays unverified */ }
      // Multi-tenant: any GitHub user gets their own isolated tenant.
      // Tenant id is gh:<github-id> so it can never collide with a Google
      // sub or local-dev id. (Pre-existing bare-id tenants are orphaned;
      // see docs/ACTIVATION.md migration note.)
      const payload = {
        sub: `gh:${ghUser.id ?? login}`, login, email, email_verified: emailVerified,
        name: ghUser.name || login, provider: 'github',
        staff: isStaff({ id: `gh:${ghUser.id ?? login}`, login, email, emailVerified }),
      };
      const ttlSec = sessionTtlSec(env);
      const secure = secureCookies(headers);
      try {
        const registered = backend?.upsertUser
          ? await backend.upsertUser({ id: payload.sub, email: payload.email, emailVerified, name: payload.name, login, provider: 'github' })
          : null;
        if (registered?.generation != null) payload.gen = registered.generation;
        clearAccountTombstone(payload.sub);
      } catch (e) {
        if (e.code === 'account_deleting')
          return fail(ctx, 409, 'account_deleting', 'Account deletion is in progress.', 'Sign in again once it finishes to create a fresh account.');
        throw e;
      }
      const sessionToken = core.signSession ? core.signSession(payload, env.SESSION_SECRET, { ttlSec }) : fallbackSignSession(payload, env.SESSION_SECRET, ttlSec);
      auditRecord(payload.sub, 'auth.login', login);
      return {
        status: 302,
        headers: {
          location: '/#/home', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
          'set-cookie': [
            cookieString(SESSION_COOKIE, sessionToken, { secure, maxAgeSec: ttlSec }),
            cookieString(STATE_COOKIE, '', { maxAgeSec: 0, secure }),
            cookieString(VERIFIER_COOKIE, '', { maxAgeSec: 0, secure }),
          ],
        },
        body: '',
      };
    }
    if (p === '/auth/logout' && method === 'POST') {
      const user = sessionUser(headers);
      if (user) auditRecord(user.id, 'auth.logout', user.login);
      return respond(ctx, 200, { ok: true }, {
        'set-cookie': cookieString(SESSION_COOKIE, '', { maxAgeSec: 0, secure: secureCookies(headers) }),
      });
    }
    if (p === '/v1/me' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const u = a.user;
      return respond(ctx, 200, {
        mode, authenticated: u.via !== 'local', via: u.via,
        user: u.via === 'local' ? null : { id: u.id, login: u.login, email: u.email || null, name: u.name || null, staff: !!u.staff, scopes: u.scopes || null },
        entitlement: await entitlementOf(userIdOf(u)),
      });
    }
    // ---- GitHub connect (auto-create private vault) --------------------------
    if (p === '/v1/vault/connect' && method === 'GET') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const mapping = backend?.getVaultMapping ? await backend.getVaultMapping(userIdOf(a.user)) : null;
      // Backend configured: DB mapping only, never the in-memory cache.
      const vault = backend?.getVaultMapping ? (mapping || null)
        : (stateFor(userIdOf(a.user)).vault || mapping || null);
      return respond(ctx, 200, {
        connected: !!vault, vault,
        connectUrl: '/auth/github/connect',
        fallback: core.VAULT_FALLBACK || null,
        steps: ['Sign in with Google', 'Connect GitHub', 'Vault ready'],
      });
    }
    if (p === '/auth/github/connect' && method === 'GET') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const clientId = env.GITHUB_APP_CLIENT_ID || oauthClientId(env);
      if (!clientId)
        return respond(ctx, 503, { ok: false, error: { code: 'not_configured', message: 'GitHub App is not configured on this deployment.' }, fallback: core.VAULT_FALLBACK || null });
      const stateValue = core.createOAuthState ? core.createOAuthState() : randomBytes(32).toString('hex');
      const pkce = core.pkcePair();
      const redirectUriConnect = env.GITHUB_CONNECT_REDIRECT_URI
        || (env.PUBLIC_BASE_URL ? `${String(env.PUBLIC_BASE_URL).replace(/\/$/, '')}/auth/github/connect/callback` : 'http://127.0.0.1:8787/auth/github/connect/callback');
      const authorizeUrl = core.githubAuthorizeUrl({ clientId, redirectUri: redirectUriConnect, state: stateValue, challenge: pkce.challenge });
      return {
        status: 302,
        headers: {
          location: authorizeUrl, 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
          'set-cookie': [
            cookieString('one_brain_connect_state', stateValue, { maxAgeSec: 600, secure: secureCookies(headers) }),
            cookieString('one_brain_connect_verifier', pkce.verifier, { maxAgeSec: 600, secure: secureCookies(headers) }),
          ],
        },
        body: '',
      };
    }
    if (p === '/auth/github/connect/callback' && method === 'GET') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const code = parsed.searchParams.get('code');
      const stateParam = parsed.searchParams.get('state');
      const cookies = core.parseCookies ? core.parseCookies(headers.cookie || '') : parseCookiesFallback(headers.cookie || '');
      if (!code) return fail(ctx, 400, 'oauth_code_missing', 'GitHub did not return a code.', 'Start again from Connect GitHub.');
      if (!timingSafeStringEqual(stateParam, cookies.one_brain_connect_state))
        return fail(ctx, 400, 'oauth_state_mismatch', 'OAuth state check failed. Connect was not completed.', 'Start again from Connect GitHub in the same browser.');
      const clientId = env.GITHUB_APP_CLIENT_ID || oauthClientId(env);
      const clientSecret = env.GITHUB_APP_CLIENT_SECRET || oauthClientSecret(env);
      let result;
      try {
        const tokenJson = await core.exchangeOAuthCode({
          fetchFn, clientId, clientSecret, code,
          redirectUri: env.GITHUB_CONNECT_REDIRECT_URI
            || (env.PUBLIC_BASE_URL ? `${String(env.PUBLIC_BASE_URL).replace(/\/$/, '')}/auth/github/connect/callback` : 'http://127.0.0.1:8787/auth/github/connect/callback'),
          verifier: cookies.one_brain_connect_verifier,
        });
        // User token used in-memory only inside connectGitHubVault; never stored.
        result = await core.connectGitHubVault({
          fetchFn, userToken: tokenJson.access_token,
          installationIdHint: parsed.searchParams.get('installation_id'),
        });
      } catch (e) {
        if (e.code === 'installation_not_owned' || e.code === 'vault_public')
          return upstreamFail(ctx, 403, e.code, e.message, 'Connect with your own GitHub account and a private one-brain-vault repo.', e);
        return upstreamFail(ctx, 502, e.code || 'github_connect_failed', 'GitHub connect failed.', 'Try Connect GitHub again, or use the manual fallback.', e);
      }
      if (!result.ok) {
        auditRecord(userIdOf(a.user), 'vault.connect_fallback', result.fallback?.reason || null);
        if (String(headers.accept || '').includes('text/html'))
          return { status: 302, headers: { location: '/#/onboarding?fallback=1', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId }, body: '' };
        return respond(ctx, 200, result);
      }
      // Durable mapping first; in-memory state only after the DB write.
      const storedVault = backend?.setVaultMapping
        ? await backend.setVaultMapping(userIdOf(a.user), result.vault, { generation: a.user.generation ?? null }) : result.vault;
      result.vault = storedVault?.fullName ? storedVault : result.vault;
      stateFor(userIdOf(a.user)).vault = result.vault;
      stateFor(userIdOf(a.user)).syncPaused = false;
      stateFor(userIdOf(a.user)).syncPauseReason = null;
      auditRecord(userIdOf(a.user), 'vault.connect', result.vault.fullName);
      if (String(headers.accept || '').includes('text/html'))
        return { status: 302, headers: { location: '/#/onboarding?connected=1', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId }, body: '' };
      return respond(ctx, 200, { ok: true, vault: result.vault, fallback: core.VAULT_FALLBACK || null });
    }
    // ---- PAT CRUD (session/local only) ---------------------------------------
    if (p === '/v1/tokens' && method === 'POST') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      const scopes = [].concat(b.scopes || ['read']).filter(s => ['read', 'capture'].includes(s));
      if (!scopes.length) return fail(ctx, 400, 'invalid_scope', 'Scopes must include read and/or capture.', 'Send {name, scopes:["read"]} or ["read","capture"].');
      let created;
      try {
        created = backend?.createToken ? await backend.createToken(userIdOf(a.user), { scopes, label: b.name || b.label || '', vaultId: vaultIdFor(userIdOf(a.user)), generation: a.user.generation ?? null })
          : await tokenStore.create({ userId: userIdOf(a.user), vaultId: vaultIdFor(userIdOf(a.user)), scopes, label: b.name || b.label || '' });
      } catch (e) { return upstreamFail(ctx, 400, e.code || 'token_create_failed', 'Token could not be created.', 'Check scopes and retry.', e); }
      auditRecord(userIdOf(a.user), 'token.create', created.id);
      return respond(ctx, 201, {
        token: created.token, // shown once — only the hash is stored
        record: { id: created.id, name: b.name || created.label || '', scopes: created.scopes || scopes },
        note: 'Copy this token now. It is shown once and cannot be recovered.',
      });
    }
    if (p === '/v1/tokens' && method === 'GET') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const rows = backend?.listTokens ? await backend.listTokens(userIdOf(a.user)) : (tokenStore.list ? await tokenStore.list(userIdOf(a.user)) : []);
      const tokens = rows.map(r => {
        const { hash, token_hash, token, ...rest } = r;
        return { ...rest, name: r.name ?? r.label ?? '' };
      });
      return respond(ctx, 200, { tokens });
    }
    const tokenMatch = p.match(/^\/v1\/tokens\/([^/]+)$/);
    if (tokenMatch && method === 'DELETE') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const id = decodeURIComponent(tokenMatch[1]);
      const ownedRows = backend?.listTokens ? await backend.listTokens(userIdOf(a.user)) : (tokenStore.list ? await tokenStore.list(userIdOf(a.user)) : []);
      if (!ownedRows.some(r => r.id === id)) return fail(ctx, 404, 'not_found', 'No token with that id for your account.');
      const revoked = backend?.revokeToken ? await backend.revokeToken(userIdOf(a.user), id) : (tokenStore.revoke ? await tokenStore.revoke(id) : false);
      auditRecord(userIdOf(a.user), 'token.revoke', id);
      return respond(ctx, 200, { ok: true, revoked: !!revoked, id });
    }
    // ---- vault: verify / sync / rebuild / status -----------------------------
    if (p === '/v1/vault/verify' && method === 'POST') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const uid = userIdOf(a.user);
      const b = jsonBody(bodyText);
      let owner = b.owner, repo = b.repo;
      const full = b.fullName || b.full_name || (repo && String(repo).includes('/') ? repo : null);
      if (full && (!owner || String(repo).includes('/'))) [owner, repo] = String(full).split('/');
      if (!owner || !repo) return fail(ctx, 400, 'vault_repo_missing', 'Send {owner, repo} or {fullName:"owner/repo"}.');
      const fullName = `${owner}/${repo}`;
      const claimedInstallation = b.installationId ?? b.installation_id ?? null;
      // Ownership (like the connect flow, never trust the claim alone):
      // the repo+installation must already be the caller's stored mapping
      // (set by Connect GitHub with a user token), or the legacy env repo
      // for the explicit local tenant, or a GitHub-login caller whose own
      // login owns the repo AND whose claimed installation can access it.
      const existing = await mappingFor(uid);
      const legacyLocal = uid === 'local' && !!existing?.legacyLocal
        && String(existing.fullName).toLowerCase() === fullName.toLowerCase()
        && (claimedInstallation == null || String(claimedInstallation) === String(existing.installationId ?? ''));
      const mappingOwned = !!existing && !existing.legacyLocal
        && String(existing.fullName).toLowerCase() === fullName.toLowerCase()
        && (claimedInstallation == null
          || String(claimedInstallation) === String(existing.installationId ?? ''));
      const loginOwned = !!a.user.login
        && String(a.user.login).toLowerCase() === String(owner).toLowerCase()
        && claimedInstallation != null;
      const installationId = mappingOwned || legacyLocal
        ? (existing.installationId ?? claimedInstallation) : claimedInstallation;
      let token = null;
      if (mappingOwned || legacyLocal || loginOwned) {
        try { token = await installationTokenFor(installationId, { legacyLocal }); }
        catch { /* verify below reports unreachable */ }
      }
      try {
        const info = core.verifyVaultRepo
          ? await core.verifyVaultRepo({ fetchFn, token, owner, repo })
          : await (async () => {
              const res = await fetchFn(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
                { headers: { accept: 'application/vnd.github+json', 'user-agent': 'one-brain', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
              const json = await res.json().catch(() => null);
              if (!res.ok || !json) throw Object.assign(new Error(`Could not read vault repo ${owner}/${repo} (HTTP ${res.status}).`), { code: 'vault_repo_unreachable' });
              if (json.private !== true) throw Object.assign(new Error(`Vault repo ${owner}/${repo} is not private. One Brain refuses to sync a brain into a public repository.`), { code: 'vault_public' });
              return json;
            })();
        if (!mappingOwned && !legacyLocal && !loginOwned)
          return fail(ctx, 403, 'vault_not_owned',
            'That repository/installation is not connected to your account. Refusing to claim it.',
            'Use Connect GitHub (which verifies ownership with your GitHub sign-in), then verify again.');
        // The claimed installation must actually access this repo.
        if (token) {
          let accessible = false;
          // Scan cap: 100 pages x 100 = 10,000 installation repositories
          // (documented in docs/SECURITY.md). total_count ends the scan
          // early; beyond the cap the vault must be the installation's
          // selected repo via Connect GitHub instead.
          let scanned = 0;
          for (let page = 1; page <= 100 && !accessible; page++) {
            const res = await fetchFn(
              `https://api.github.com/installation/repositories?per_page=100&page=${page}`,
              { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'one-brain' } });
            if (!res.ok) break;
            const json = await res.json().catch(() => null);
            const repos = json?.repositories || [];
            scanned += repos.length;
            accessible = repos.some(r => String(r.full_name).toLowerCase() === fullName.toLowerCase() && r.private === true);
            const total = Number(json?.total_count);
            if (!repos.length || repos.length < 100 || (Number.isFinite(total) && scanned >= total)) break;
          }
          if (!accessible)
            return fail(ctx, 403, 'vault_not_owned',
              'That GitHub App installation cannot access that private repository. Refusing to claim it.',
              'Install the One Brain GitHub App on your private one-brain-vault repo via Connect GitHub, then verify again.');
        }
        const vault = {
          owner, repo, fullName: fullName.toLowerCase(), private: true,
          installationId: installationId ?? existing?.installationId ?? null,
          repoId: info.id ?? existing?.repoId ?? null,
          verifiedAt: new Date().toISOString(),
        };
        // DB write first; in-memory state only after it succeeds.
        const stored = backend?.setVaultMapping ? await backend.setVaultMapping(uid, vault, { generation: a.user.generation ?? null }) : vault;
        const ust = stateFor(uid);
        ust.vault = stored?.fullName ? stored : vault;
        ust.syncPaused = false; ust.syncPauseReason = null;
        auditRecord(uid, 'vault.verify', ust.vault.fullName);
        return respond(ctx, 200, { ok: true, vault: ust.vault, defaultBranch: info.default_branch || null });
      } catch (e) {
        if (e.code === 'vault_public')
          return upstreamFail(ctx, 422, 'vault_public', 'That vault repository is not private. One Brain refuses to sync a brain into a public repository.', 'Make the repository private on GitHub, then verify again. One Brain will never write to a public vault.', e);
        if (!mappingOwned && !legacyLocal && !loginOwned && e.code === 'vault_repo_unreachable' && e.status === 404)
          return fail(ctx, 403, 'vault_not_owned',
            'That repository/installation is not connected to your account. Refusing to claim it.',
            'Use Connect GitHub (which verifies ownership with your GitHub sign-in), then verify again.');
        return upstreamFail(ctx, 502, e.code || 'vault_repo_unreachable', 'Could not verify the vault repository.', 'Check the GitHub App is installed on that repo with Contents read/write (docs/ACTIVATION.md).', e);
      }
    }
    if (p === '/v1/vault/sync' && method === 'POST') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const uid = userIdOf(a.user);
      if (stateFor(uid).syncPaused)
        return fail(ctx, 409, 'sync_paused', 'Vault sync is paused.', 'Fix the cause (repo private again / app reinstalled), verify the vault, then sync.');
      try {
        const result = await flushVaultSync(uid, a.user.generation ?? null);
        if (result.skipped === 'not_configured')
          return notConfigured(ctx, 'GitHub vault sync', 'Connect GitHub to create/link your private one-brain-vault repo (onboarding), or for the local tenant set ONE_BRAIN_VAULT_REPO + GitHub App env (docs/ACTIVATION.md). Local vault keeps working meanwhile.');
        if (result.skipped === 'paused')
          return fail(ctx, 409, 'sync_paused', 'Vault sync is paused.', 'Fix the cause (repo private again / app reinstalled), verify the vault, then sync.');
        stateFor(uid).lastSync = { at: new Date().toISOString(), result };
        auditRecord(uid, 'vault.sync', (await mappingFor(uid))?.fullName || null);
        return respond(ctx, 200, { ok: true, ...result });
      } catch (e) {
        if (e.code === 'vault_public') { const ust = stateFor(uid); ust.syncPaused = true; ust.syncPauseReason = 'vault repo is public'; }
        return upstreamFail(ctx, 502, e.code || 'sync_failed', 'Vault sync failed. Outbox rows are kept for retry.', 'Check the GitHub App installation, repo privacy and permissions, then retry.', e);
      }
    }
    if (p === '/v1/vault/rebuild' && method === 'POST') {
      const a = await authorize(ctx, headers, 'session', { allowDeleting: true });
      if (a.error) return a.error;
      const uid = userIdOf(a.user);
      try {
        const result = await rebuildUserVault(uid);
        if (result.rebuilt) {
          auditRecord(uid, 'vault.rebuild', result.repo);
          return respond(ctx, 200, { ok: true, ...result });
        }
      } catch (e) {
        return upstreamFail(ctx, 502, e.code || 'rebuild_failed', 'Vault rebuild failed.', 'Check the GitHub App installation, then retry.', e);
      }
      if (uid !== 'local')
        return notConfigured(ctx, 'GitHub vault rebuild', 'Connect GitHub first so One Brain knows your vault repo and installation (onboarding).');
      // Local tenant, no GitHub mapping: recount local Markdown honestly.
      const items = S(a.user).list ? S(a.user).list() : [];
      auditRecord(uid, 'vault.rebuild', 'local');
      return respond(ctx, 200, {
        ok: true, rebuilt: true, mode: 'local', items: items.length,
        note: 'GitHub rebuild not configured; local index recounted from vault Markdown. Set the GitHub App env (docs/ACTIVATION.md) for repo rebuild.',
      });
    }
    if (p === '/v1/vault/status' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const uid = userIdOf(a.user);
      const ust = stateFor(uid);
      const mapping = await mappingFor(uid);
      const sync = syncInstanceFor(uid, mapping);
      const paused = ust.syncPaused || !!sync?.paused;
      return respond(ctx, 200, {
        ...(S(a.user).status ? S(a.user).status() : {}),
        storage: backend ? 'supabase-durable' : 'local-dev file vault (labelled, not production)',
        mode,
        sync: sync ? (paused ? 'paused' : 'configured') : 'local vault only; GitHub sync not configured',
        syncState: paused ? 'paused' : sync ? 'ready' : 'not_configured',
        syncPauseReason: ust.syncPauseReason || sync?.pausedReason || null,
        pendingOutbox: await pendingOutbox(uid),
        vault: mapping || null,
        lastSync: ust.lastSync,
      });
    }
    // ---- graph / exports (per-user, from Markdown items) ---------------------
    if (p === '/v1/graph' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { graph: core.buildGraph(S(a.user).list ? S(a.user).list() : []) });
    }
    if (p === '/v1/graph.svg' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const svg = core.graphToSvg(core.buildGraph(S(a.user).list ? S(a.user).list() : []));
      auditRecord(userIdOf(a.user), 'graph.svg', null);
      return {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'content-disposition': 'attachment; filename="one-brain-graph.svg"',
          'x-content-type-options': 'nosniff', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
        },
        body: svg,
      };
    }
    if (p === '/v1/graph.mermaid' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': 'attachment; filename="one-brain-graph.mmd"',
          'x-content-type-options': 'nosniff', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
        },
        body: core.graphToMermaid(core.buildGraph(S(a.user).list ? S(a.user).list() : [])),
      };
    }
    if (p === '/v1/export.json' && method === 'GET') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const items = S(a.user).list ? S(a.user).list() : [];
      auditRecord(userIdOf(a.user), 'account.export.json', String(items.length));
      return respond(ctx, 200, {
        exportedAt: new Date().toISOString(), userId: userIdOf(a.user),
        items, projects: S(a.user).projects ? S(a.user).projects() : [],
        graph: core.buildGraph(items),
      });
    }
    // ---- export / account deletion -------------------------------------------
    if (p === '/v1/export' && method === 'GET') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const items = S(a.user).list ? S(a.user).list() : [];
      const files = items.map(item => ({
        name: item.path || `knowledge/${item.id}.md`,
        content: core.renderMarkdown ? core.renderMarkdown(item) : `# ${item.title}\n\n${item.body || ''}\n`,
      }));
      files.push({
        name: 'README-export.md',
        content: `# One Brain export\n\nExported ${new Date().toISOString()}. ${items.length} Markdown items, exactly as stored in your vault.\nYour vault is yours: this archive plus your private GitHub repo is the complete copy.\n`,
      });
      auditRecord(userIdOf(a.user), 'account.export', String(items.length));
      return {
        status: 200,
        headers: {
          'content-type': 'application/x-tar',
          'content-disposition': 'attachment; filename="one-brain-vault.tar"',
          'x-content-type-options': 'nosniff', 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId,
        },
        body: buildTar(files),
      };
    }
    if (p === '/v1/account/delete' && method === 'POST') {
      const a = await authorize(ctx, headers, 'session', { allowDeleting: true });
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (b.confirm !== 'DELETE')
        return fail(ctx, 400, 'confirm_required', 'Account deletion needs explicit confirmation.', 'Send {confirm:"DELETE"}. Export first via GET /v1/export if you want a copy.');
      const uid = userIdOf(a.user);
      // Tombstone FIRST (handler + backend): from here, new durable writes
      // and job completions for this uid are refused/skipped, while other
      // tenants keep working. Then land every already-issued tagged write
      // for this uid so a concurrent save lands BEFORE the sweep and is
      // swept with everything else — never after it.
      markAccountDeleting(uid);
      let deletedItems = 0;
      let revokedTokens = 0;
      try {
        await awaitPendingWritesForUser(uid);
        const tokenRows = backend?.listTokens ? await backend.listTokens(uid) : (tokenStore.list ? await tokenStore.list(uid) : []);
        revokedTokens = tokenRows.filter(r => !r.revokedAt).length;
        if (backend?.deleteUserData) {
          // Durable sweep deletes every row (items, tokens, jobs, usage,
          // billing, audit, outbox, mapping, user) in one pass; per-item
          // deletes/revokes would be writes the tombstone rightly refuses.
          const items = backend.listItems ? await backend.listItems(uid)
            : (S(a.user).list ? S(a.user).list() : []);
          deletedItems = items.length;
          await backend.deleteUserData(uid, { expectedGeneration: a.user.generation ?? null });
        } else {
          const items = S(a.user).list ? S(a.user).list() : [];
          for (const item of items) if (deleteLocalItem(item.id, a.user)) deletedItems++;
          for (const row of tokenRows) if (!row.revokedAt) tokenStore.revoke?.(row.id);
          // Land this request's writes (outbox delete rows) before finishing.
          await flushRequestWrites();
        }
      } catch (e) {
        cancelAccountDeletion(uid); // sweep failed: deletion may be retried
        throw e;
      }
      for (const [jid, j] of jobs) if (String(j.userId || 'local') === uid) jobs.delete(jid);
      clearUserCaches(uid);
      finishAccountDeletion(uid); // tombstone retained until re-login
      // No post-delete audit row identifying the deleted user (their
      // audit_log rows were just deleted): anonymized system record only.
      auditRecord('system', 'account.delete', String(deletedItems));
      return respond(ctx, 200, {
        ok: true, deleted: { items: deletedItems, tokens: revokedTokens },
        remains: [
          'Your private GitHub vault repository is yours and is NOT deleted by One Brain — delete it on GitHub yourself if you want it gone.',
          'Git history inside that repo still contains past item versions (delete is not purge). Purging history is a manual GitHub-side operation; see docs/SECURITY.md.',
          'One Brain billing_events and audit_log rows for your account are deleted with the account.',
          'Billing records held by the Merchant of Record (Dodo/Paddle) are retained by them under their legal obligations.',
        ],
      }, { 'set-cookie': cookieString(SESSION_COOKIE, '', { maxAgeSec: 0, secure: secureCookies(headers) }) });
    }
    // ---- ingestion -------------------------------------------------------------
    if (p === '/v1/ingestions' && method === 'POST') {
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const result = await runIngestion(ctx, a.user, jsonBody(bodyText));
      if (result.error) return result.error;
      return respond(ctx, result.status, result.payload);
    }
    const ingestionMatch = p.match(/^\/v1\/ingestions\/([^/]+)(\/retry)?$/);
    if (ingestionMatch && method === 'GET' && !ingestionMatch[2]) {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const job = await getJob(decodeURIComponent(ingestionMatch[1]), a.user);
      return job ? respond(ctx, 200, { ingestion: job })
        : fail(ctx, 404, 'not_found', 'No ingestion job with that id.', 'The saved item itself is in search/inbox.');
    }
    if (ingestionMatch && method === 'POST' && ingestionMatch[2]) {
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      if (isIngestionPaused())
        return fail(ctx, 503, 'ingestion_paused', 'Ingestion is paused by the operator.', 'Try again later.');
      const id = decodeURIComponent(ingestionMatch[1]);
      const ownedJob = await getJob(id, a.user);
      if (!ownedJob) return fail(ctx, 404, 'not_found', 'No ingestion job with that id.');
      if (ownedJob.generation != null && a.user.generation != null
        && Number(ownedJob.generation) !== Number(a.user.generation))
        return fail(ctx, 409, 'account_deleting', 'This job belongs to a deleted account generation.', 'Capture it again in the fresh account.');
      if (backend && strictAccountWrites && ownedJob.generation == null)
        return fail(ctx, 409, 'account_deleting', 'This job predates account-generation stamping.', 'Capture it again in the fresh account.');
      if (ingestion?.retry && ingestion.getJob?.(id)) {
        try {
          const job = publicJob(await ingestion.retry(id));
          if (isAccountDeleting(userIdOf(a.user)))
            return fail(ctx, 409, 'account_deleting', 'This account is being deleted.', 'Sign in again to create a fresh account once deletion finishes.');
          if (job.status === 'failed' && job.error?.code === 'quota_exceeded')
            return fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.', 'Upgrade the plan or wait for the next period.');
          if (job.status === 'ready' && !job.deduped && !job.duplicate) void recordUsageOnce(a.user, job, 0, a.user.generation ?? null).catch(() => {});
          return respond(ctx, 200, { ingestion: job, item: job.itemId ? S(a.user).get(job.itemId) : null });
        } catch (e) {
          if (e.code === 'job_not_found') return fail(ctx, 404, 'not_found', 'No ingestion job with that id.');
          if (e.code === 'ingestion_paused') return fail(ctx, 503, 'ingestion_paused', 'Ingestion is paused by the operator.');
          if (e.code === 'quota_exceeded') return fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.');
          throw e;
        }
      }
      const local = jobs.get(id);
      if (!local || String(local.userId || 'local') !== userIdOf(a.user)) return fail(ctx, 404, 'not_found', 'No ingestion job with that id.');
      const result = await runIngestion(ctx, a.user, local._input || {});
      if (result.error) return result.error;
      return respond(ctx, 200, result.payload);
    }
    if (p === '/v1/capture/telegram' && method === 'POST') {
      if (!env.TELEGRAM_WEBHOOK_SECRET)
        return notConfigured(ctx, 'Telegram capture', 'Create a bot with @BotFather and set TELEGRAM_WEBHOOK_SECRET + TELEGRAM_BOT_TOKEN (docs/ACTIVATION.md).');
      const allowed = String(env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
      // M3: secret without a chat allowlist would let anyone who finds the
      // bot capture into the vault — fail closed.
      if (!allowed.length)
        return fail(ctx, 503, 'telegram_not_configured', 'Telegram capture is not fully configured: TELEGRAM_ALLOWED_CHAT_IDS is required when TELEGRAM_WEBHOOK_SECRET is set.', 'Set TELEGRAM_ALLOWED_CHAT_IDS to your chat id(s) (docs/ACTIVATION.md).');
      // Captures must belong to ONE explicitly configured tenant. Without
      // TELEGRAM_USER_ID there is no safe owner — fail closed, never a
      // guessed/shared bucket.
      if (!env.TELEGRAM_USER_ID && !env.TELEGRAM_OWNER_USER_ID)
        return fail(ctx, 503, 'telegram_not_configured', 'Telegram capture is not fully configured: TELEGRAM_USER_ID is required when TELEGRAM_WEBHOOK_SECRET is set.', 'Set TELEGRAM_USER_ID to the One Brain user id captures belong to (docs/ACTIVATION.md).');
      if (!timingSafeStringEqual(headers['x-telegram-bot-api-secret-token'] || '', env.TELEGRAM_WEBHOOK_SECRET))
        return fail(ctx, 401, 'invalid_webhook_secret', 'Telegram webhook secret check failed.');
      const update = jsonBody(bodyText);
      // M3: dedupe redelivered updates, but MARK only after successful
      // processing (same rule as the GitHub webhook): a failed capture
      // (quota, paused, provider failure) must reprocess on redelivery,
      // never be swallowed as a duplicate.
      const updateId = update.update_id;
      const updateKey = (updateId === undefined || updateId === null) ? null : String(updateId);
      if (updateKey !== null && (seenTelegramUpdates.has(updateKey)
        || (backend?.dedupeSeen && await backend.dedupeSeen('telegram', updateKey))))
        return respond(ctx, 200, { ok: true, deduped: true });
      const markTelegramSeen = () => {
        if (updateKey === null) return;
        seenTelegramUpdates.add(updateKey);
        if (seenTelegramUpdates.size > 10000) seenTelegramUpdates.delete(seenTelegramUpdates.values().next().value);
        if (backend?.dedupeMark) trackWrite(backend.dedupeMark('telegram', updateKey), { userId: 'system' });
      };
      const message = update.message || update.edited_message || {};
      const chatId = message.chat?.id;
      if (!allowed.includes(String(chatId))) {
        markTelegramSeen(); // terminal ignore: handled successfully
        return respond(ctx, 200, { ok: true, ignored: 'chat_not_allowlisted' });
      }
      const text = String(message.text || message.caption || '').trim();
      if (!text) {
        markTelegramSeen();
        return respond(ctx, 200, { ok: true, ignored: 'no_text' });
      }
      const urlMatch = text.match(/https?:\/\/\S+/);
      // Telegram captures belong to ONE explicitly configured tenant:
      // TELEGRAM_USER_ID (legacy alias TELEGRAM_OWNER_USER_ID), required
      // above. Never guessed from other config.
      const user = { id: env.TELEGRAM_USER_ID || env.TELEGRAM_OWNER_USER_ID, via: 'telegram' };
      await readyUser(user.id);
      const result = await runIngestion(ctx, user, urlMatch
        ? { url: urlMatch[0], note: text.replace(urlMatch[0], '').trim() }
        : { note: text });
      if (result.error) return result.error; // not marked: redelivery retries
      const jobStatus = result.payload?.ingestion?.status;
      if (jobStatus === 'failed' || jobStatus === 'needs_review') {
        // Processing did not commit anything: leave unmarked so a
        // redelivery reprocesses instead of deduping the failure away.
        return respond(ctx, 200, { ok: true, ...result.payload });
      }
      markTelegramSeen();
      auditRecord(user.id, 'capture.telegram', result.payload.ingestion.id);
      return respond(ctx, 200, { ok: true, ...result.payload });
    }
    if (p === '/v1/capture/shortcut' && method === 'POST') {
      // iOS Shortcut capture: PAT with capture scope (session/local also work;
      // a read-only PAT is refused by authorize()).
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      const result = await runIngestion(ctx, a.user, { url: b.url, note: b.note || b.text, title: b.title, project: b.project });
      if (result.error) return result.error;
      auditRecord(userIdOf(a.user), 'capture.shortcut', result.payload.ingestion.id);
      return respond(ctx, result.status, result.payload);
    }
    // ---- billing ----------------------------------------------------------------
    if (p === '/v1/billing/plans' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { plans: plansList(), billingConfigured: flags.billing, provider: env.BILLING_PROVIDER || 'dodo' });
    }
    if (p === '/v1/usage' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const userId = userIdOf(a.user);
      const entitlement = await entitlementOf(userId);
      const plan = plansList().find(x => x.id === entitlement.plan) || plansList()[0];
      let usage;
      try { usage = await usageSummaryOf(userId); } catch { usage = null; }
      return respond(ctx, 200, {
        plan: entitlement.plan, status: entitlement.status, graceUntil: entitlement.graceUntil || null,
        limits: plan.limits, usage: usage || { events: 0, units: 0, byKind: {} },
        note: 'Limits gate new processing only; existing data stays readable on every plan.',
      });
    }
    if (p === '/v1/billing/checkout' && method === 'POST') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      const plan = b.plan || 'plus';
      if (!plansList().some(x => x.id === plan) || plan === 'free')
        return fail(ctx, 400, 'invalid_plan', 'Checkout needs a paid plan: plus or pro.', 'Send {plan:"plus"} or {plan:"pro"}.');
      // L3: successUrl must stay on our origin (or be relative) — no open
      // redirect through the payment provider.
      if (b.successUrl) {
        const rawUrl = String(b.successUrl);
        let okUrl = rawUrl.startsWith('/') && !rawUrl.startsWith('//');
        if (!okUrl && env.PUBLIC_BASE_URL) {
          try { okUrl = new URL(rawUrl).origin === new URL(env.PUBLIC_BASE_URL).origin; } catch { okUrl = false; }
        }
        if (!okUrl) return fail(ctx, 400, 'invalid_success_url', 'successUrl must be relative or on the PUBLIC_BASE_URL origin.', 'Send a relative path like /#/usage.');
      }
      const provider = env.BILLING_PROVIDER || 'dodo';
      const apiKey = provider === 'paddle' ? env.PADDLE_API_KEY : (env.DODO_API_KEY || env.BILLING_API_KEY);
      if (!apiKey || !core.createCheckout)
        return notConfigured(ctx, 'Billing checkout', 'Create a Dodo Payments (or Paddle) account and set DODO_API_KEY + product ids (docs/ACTIVATION.md).');
      try {
        const checkout = await core.createCheckout({
          fetchFn, provider, apiKey, plan, userId: userIdOf(a.user),
          successUrl: b.successUrl || (env.PUBLIC_BASE_URL ? `${String(env.PUBLIC_BASE_URL).replace(/\/$/, '')}/#/usage` : undefined),
          productId: plan === 'pro' ? env.BILLING_PRODUCT_PRO : env.BILLING_PRODUCT_PLUS,
        });
        auditRecord(userIdOf(a.user), 'billing.checkout', plan);
        return respond(ctx, 200, { ok: true, url: checkout.url, provider, plan });
      } catch (e) {
        if (e.code === 'billing_not_configured') return notConfigured(ctx, 'Billing checkout');
        return upstreamFail(ctx, 502, e.code || 'checkout_failed', 'Checkout could not be created.', 'Check the billing provider key and product ids (docs/ACTIVATION.md).', e);
      }
    }
    if (p === '/v1/webhooks/billing' && method === 'POST') {
      const secret = env.BILLING_WEBHOOK_SECRET || env.DODO_WEBHOOK_SECRET || env.PADDLE_WEBHOOK_SECRET;
      if (!secret) return notConfigured(ctx, 'Billing webhook', 'Set BILLING_WEBHOOK_SECRET from your Dodo/Paddle webhook settings (docs/ACTIVATION.md).');
      const signature = headers['x-billing-signature'] || headers['x-signature'] || headers['paddle-signature'] || headers['webhook-signature'] || '';
      // M2: provider-specific verification when core provides it (Dodo
      // standard-webhooks / Paddle ts;h1), else the generic HMAC fallback.
      const provider = String(env.BILLING_PROVIDER || 'dodo').toLowerCase();
      const providerVerify = provider === 'paddle' ? core.verifyPaddleWebhook : core.verifyDodoWebhook;
      let valid = false;
      try {
        valid = providerVerify
          ? await providerVerify({ secret, payload: bodyText, signature, headers })
          : core.verifyBillingSignature
            ? core.verifyBillingSignature({ secret, payload: bodyText, signature, headers })
            : fallbackVerifySignature(secret, bodyText, signature, false);
      } catch (e) {
        log('error', 'billing_webhook_verify_failed', { code: e.code || 'verify_failed', detail: String(e.message || e) });
        valid = false;
      }
      if (!valid) return fail(ctx, 401, 'invalid_signature', 'Billing webhook signature check failed.');
      const raw = jsonBody(bodyText);
      const event = normaliseBillingEvent(raw);
      if (!event.id) return fail(ctx, 400, 'event_id_required', 'Billing event has no id; cannot apply idempotently.');
      let result;
      try {
        result = (event.userId && isAccountDeleting(event.userId))
          ? { applied: false, duplicate: false, ignored: 'account_deleting' }
          : backend?.applyBillingEvent ? await backend.applyBillingEvent(event) : await billingStore.applyEvent(event);
      }
      catch (e) { return upstreamFail(ctx, 400, e.code || 'billing_event_invalid', 'Billing event could not be applied.', 'Check the event shape and user metadata.', e); }
      auditRecord(event.userId || 'billing', 'billing.webhook', event.type);
      metricInc('billing_webhooks_total', { type: event.type || 'unknown' });
      return respond(ctx, 200, { ok: true, ...result });
    }
    if (p === '/v1/webhooks/github' && method === 'POST') {
      const secret = env.GITHUB_WEBHOOK_SECRET;
      if (!secret) return notConfigured(ctx, 'GitHub webhook', 'Set GITHUB_WEBHOOK_SECRET to the secret configured on the GitHub App (docs/ACTIVATION.md).');
      const signature = headers['x-hub-signature-256'] || '';
      const valid = core.verifyWebhookSignature
        ? core.verifyWebhookSignature({ secret, payload: bodyText, signature })
        : fallbackVerifySignature(secret, bodyText, signature, true);
      if (!valid) return fail(ctx, 401, 'invalid_signature', 'GitHub webhook signature check failed.');
      // M1 fail-closed: a webhook secret without ONE_BRAIN_VAULT_REPO means
      // we cannot tell our vault repo from any other repo the App is
      // installed on. Refuse (503, no reindex, no sync-state change)
      // instead of trusting the payload. Set both together (ACTIVATION).
      const delivery = headers['x-github-delivery'] || null;
      const payload = jsonBody(bodyText);
      const event = headers['x-github-event'] || payload.event || 'unknown';
      const repoFull = payload.repository?.full_name || null;
      const installationId = payload.installation?.id;
      // Resolve the tenant from the stored vault mapping (repo/installation),
      // never from the payload alone. Legacy env vault = local tenant.
      let webhookUserId = null;
      let webhookMapping = null;
      if (backend?.findVaultMapping && (repoFull || installationId != null)) {
        webhookMapping = await backend.findVaultMapping({ fullName: repoFull, installationId });
        if (webhookMapping) webhookUserId = webhookMapping.userId;
      }
      if (!webhookUserId && env.ONE_BRAIN_VAULT_REPO && repoFull
        && String(repoFull).toLowerCase() === String(env.ONE_BRAIN_VAULT_REPO).toLowerCase()) {
        // Legacy env repo = explicit local tenant ONLY, and only when no
        // tenant mapping exists for that repo (a mismatched installation
        // for a tenant's repo must never fall through to local).
        const repoMapping = backend?.findVaultMapping
          ? await backend.findVaultMapping({ fullName: repoFull }) : null;
        if (!repoMapping) webhookUserId = 'local';
      }
      if (!webhookUserId) {
        if (!env.ONE_BRAIN_VAULT_REPO && !backend) {
          auditRecord('github', 'webhook.not_configured', headers['x-github-event'] || null);
          return fail(ctx, 503, 'webhook_not_configured',
            'GitHub webhook is not fully configured: ONE_BRAIN_VAULT_REPO is required when GITHUB_WEBHOOK_SECRET is set.',
            'Set ONE_BRAIN_VAULT_REPO=owner/repo to your private vault repo (docs/ACTIVATION.md), then redeliver.');
        }
        return respond(ctx, 202, { ok: true, event, ignored: 'repo_mismatch' });
      }
      if (env.GITHUB_APP_INSTALLATION_ID && webhookUserId === 'local' && installationId !== undefined && installationId !== null
        && String(installationId) !== String(env.GITHUB_APP_INSTALLATION_ID))
        return respond(ctx, 202, { ok: true, event, ignored: 'installation_mismatch' });
      if (isAccountDeleting(webhookUserId))
        return respond(ctx, 202, { ok: true, event, ignored: 'account_deleting' });
      // Resolve the account generation fresh: reindex writes are stamped
      // with it, and an unknown/absent/deleted account in strict mode
      // never reindexes unstamped into a re-registered tenant.
      let webhookGeneration = null;
      if (backend) {
        let acct = null;
        try { acct = await accountStateOf(webhookUserId, { fresh: true }); } catch { acct = null; }
        if (acct?.deleted || (strictAccountWrites && (!acct || !acct.exists)))
          return respond(ctx, 202, { ok: true, event, ignored: 'account_deleting' });
        webhookGeneration = acct?.exists ? acct.generation : null;
      }
      await readyUser(webhookUserId, webhookGeneration);
      const webhookState = stateFor(webhookUserId);
      // M1: dedupe is checked now but MARKED only after successful
      // processing, so a failed reindex redelivery is reprocessed.
      const alreadySeen = delivery
        ? ((dedupe?.seen ? dedupe.seen(delivery) : seenDeliveries.has(delivery))
          || (backend?.dedupeSeen ? await backend.dedupeSeen('github', delivery) : false))
        : false;
      if (alreadySeen) return respond(ctx, 200, { ok: true, event, deduped: true });
      metricInc('github_webhooks_total', { event });
      let action = 'ignored';
      let reindex = null;
      const pauseSync = (reason) => {
        webhookState.syncPaused = true; webhookState.syncPauseReason = reason;
        // Pause only THIS tenant's sync instance, never a global one.
        try {
          const m = webhookMapping || (backend ? null : webhookState.vault);
          if (m) syncInstanceFor(webhookUserId, m)?.pause?.(reason);
          else if (webhookUserId === 'local') vaultSync?.pause?.(reason);
        } catch { /* ignore */ }
        auditRecord('github', 'vault.sync_paused', repoFull || reason);
        action = 'sync_paused';
      };
      let dedupeMarkable = true;
      if (event === 'push') {
        action = 'push';
        // No installation.id in the payload: reindex safely with the
        // STORED mapping's installation (repo already resolved to that
        // mapping; signature already verified). Only when no installation
        // is known at all do we skip — and then we must NOT mark dedupe,
        // so a redelivery carrying installation.id still reprocesses.
        const instId = installationId ?? webhookMapping?.installationId
          ?? (webhookUserId === 'local' ? env.GITHUB_APP_INSTALLATION_ID : null);
        if (core.reindexFromPush && repoFull && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && instId) {
          try {
            const [owner, repo] = repoFull.split('/');
            const { token } = await core.installationToken({
              fetchFn, appId: env.GITHUB_APP_ID,
              privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
              installationId: instId,
            });
            reindex = await withOutboxSuppressed(webhookUserId, () => core.reindexFromPush({ payload, fetchFn, token, owner, repo, store: storeFor(webhookUserId, webhookGeneration) }));
            action = 'reindexed';
          } catch (e) {
            log('error', 'github_reindex_failed', { code: e.code || 'reindex_failed', detail: String(e.message || e) });
            // Not marked deduped: GitHub redelivery must reprocess (M1).
            return fail(ctx, 502, e.code || 'reindex_failed', 'Vault re-index failed; redeliver this webhook to retry.', 'Check the GitHub App installation, then redeliver from GitHub webhook settings.');
          }
        } else {
          dedupeMarkable = false;
          reindex = { skipped: 'not_configured', note: 'Push received; re-index needs the GitHub App env + a known installation (docs/ACTIVATION.md). Not dedupe-marked: redeliver after configuring.' };
        }
      } else if (event === 'repository' && (payload.action === 'publicized' || payload.repository?.private === false)) {
        pauseSync('vault repo became public');
      } else if (event === 'repository' && payload.action === 'deleted') {
        pauseSync('vault repo deleted');
      } else if (event === 'installation' && ['deleted', 'suspend'].includes(payload.action)) {
        pauseSync('GitHub App installation revoked');
      } else if (event === 'installation_repositories' && (payload.repositories_removed || []).length) {
        pauseSync('vault repo removed from GitHub App installation');
      }
      if (delivery && dedupeMarkable) {
        if (dedupe?.mark) dedupe.mark(delivery); else seenDeliveries.add(delivery);
        if (backend?.dedupeMark) trackWrite(backend.dedupeMark('github', delivery), { userId: 'system' });
      }
      auditRecord(webhookUserId, 'webhook.' + event, repoFull);
      return respond(ctx, 200, { ok: true, event, action, deduped: false, syncPaused: webhookState.syncPaused, reindex });
    }
    // ---- digest / admin ------------------------------------------------------------
    if (p === '/v1/digest/weekly' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { digest: weeklyDigest(S(a.user).list ? S(a.user).list() : []) });
    }
    if (p === '/v1/admin/overview' && method === 'GET') {
      const a = await authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      // Staff metadata only: aggregate counts across tenants, never titles,
      // bodies or source URLs (and no per-tenant content breakdown).
      const agg = backend?.aggregateCounts ? await backend.aggregateCounts() : aggregateStatus();
      return respond(ctx, 200, {
        overview: {
          mode, configured: flags, ingestionPaused: isIngestionPaused(),
          items: agg.items, projects: agg.projects, tenants: agg.tenants ?? null,
          inbox: agg.inbox, decisions: agg.decisions,
          pendingOutbox: await pendingOutbox(userIdOf(a.user)),
          syncState: (await mappingFor(userIdOf(a.user))) ? 'ready' : 'not_configured',
          tokens: tokenStore.byId ? tokenStore.byId.size : null,
          auditEvents: audit?.rows ? audit.rows.length : null,
        },
      });
    }
    // ---- knowledge (Phase 0+1 routes, now scope-checked) ------------------------
    if (p === '/v1/knowledge' && method === 'POST') {
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.title && !b.body) return fail(ctx, 400, 'missing_content', 'A title or body is required.', 'Send {title, body}.');
      let source_url = null, platform = b.platform || null;
      if (b.source_url) {
        const c = core.classifyUrl(b.source_url);
        if (!c.ok) return fail(ctx, 400, c.code, c.message, c.fix);
        source_url = c.url; platform = platform || c.platform;
      }
      return respond(ctx, 201, { item: S(a.user).save({ kind: b.kind || 'note', title: b.title || 'Untitled note', body: b.body || '', projects: b.projects, project: b.project, topics: b.topics, status: b.status, supersedes: b.supersedes || null, source_url, platform }) });
    }
    if (p === '/v1/notes' && method === 'POST') {
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.body && !b.title) return fail(ctx, 400, 'missing_content', 'Note text is required.', 'Send {title, body}.');
      return respond(ctx, 201, { item: S(a.user).save({ kind: 'note', title: b.title || String(b.body).slice(0, 60), body: b.body || '', project: b.project }) });
    }
    if (p === '/v1/knowledge/search' && (method === 'POST' || method === 'GET')) {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const b = method === 'POST' ? jsonBody(bodyText)
        : { query: parsed.searchParams.get('q') || '', project: parsed.searchParams.get('project') };
      const results = S(a.user).search(b.query || '', { project: b.project || null, kind: b.kind || null, limit: b.limit || 20 });
      metricInc('searches_total', {});
      return respond(ctx, 200, {
        results: results.map(r => ({
          id: r.item.id, title: r.item.title, kind: r.item.kind, status: r.item.status,
          projects: r.item.projects, source_url: r.item.source_url,
          score: Number(r.score.toFixed(3)), why: r.why, snippet: (r.item.body || '').slice(0, 240),
        })),
        embedding: core.EMBEDDING_LABEL || 'local-hash-embedding-fallback',
      });
    }
    const linkMatch = p.match(/^\/v1\/knowledge\/([^/]+)\/links$/);
    if (linkMatch && method === 'POST') {
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.project) return fail(ctx, 400, 'missing_project', 'Project slug required.');
      const item = S(a.user).linkToProject(decodeURIComponent(linkMatch[1]), b.project);
      return item ? respond(ctx, 200, { item }) : fail(ctx, 404, 'not_found', 'No item with that id.');
    }
    const itemMatch = p.match(/^\/v1\/(?:knowledge|sources)\/([^/]+)$/);
    if (itemMatch && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const item = S(a.user).get(decodeURIComponent(itemMatch[1]));
      return item ? respond(ctx, 200, { item })
        : fail(ctx, 404, 'not_found', 'No item with that id.', 'Search first, then open a result id.');
    }
    if (itemMatch && method === 'DELETE') {
      const a = await authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const id = decodeURIComponent(itemMatch[1]);
      const deleted = deleteLocalItem(id, a.user);
      if (!deleted) return fail(ctx, 404, 'not_found', 'No item with that id.');
      auditRecord(userIdOf(a.user), 'knowledge.delete', id);
      return respond(ctx, 200, {
        ok: true, deleted: true, id,
        purge: 'Delete removes the item from the vault and index (and enqueues the repo file delete when sync is configured). '
          + 'Git history in your private repo still contains past versions — purge (history rewrite) is documented in docs/SECURITY.md and is not automated.',
      });
    }
    if (p === '/v1/projects' && method === 'GET') {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { projects: S(a.user).projects() });
    }
    if (p === '/v1/projects' && method === 'POST') {
      const a = await authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.name) return fail(ctx, 400, 'missing_name', 'Project name required.');
      return respond(ctx, 201, { item: S(a.user).save({ kind: 'project', title: b.name, body: b.goal || '', status: 'ready' }) });
    }
    const ctxMatch = p.match(/^\/v1\/projects\/([^/]+)\/context$/);
    if (ctxMatch && (method === 'POST' || method === 'GET')) {
      const a = await authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const b = method === 'POST' ? jsonBody(bodyText) : {};
      return respond(ctx, 200, { pack: S(a.user).context({ project: core.slugify(decodeURIComponent(ctxMatch[1])), query: b.query || '', tokenBudget: b.tokenBudget || 2000 }) });
    }
    if (p === '/v1/collect/entire' && method === 'POST') {
      // Staff-only: reads operator filesystem paths from the allowlist.
      const a = await authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      // Restricted: only repos explicitly allowlisted by the operator.
      const allow = String(env.ONE_BRAIN_ENTIRE_REPOS || '').split(',').map(s => s.trim()).filter(Boolean).map(s => resolve(s));
      const b = jsonBody(bodyText);
      if (!allow.length)
        return fail(ctx, 403, 'entire_not_configured', 'Entire collection over HTTP is disabled.', 'Set ONE_BRAIN_ENTIRE_REPOS to a comma-separated allowlist of exact repo paths, or use the local CLI.');
      if (!b.repoPath || !allow.includes(resolve(b.repoPath)))
        return fail(ctx, 403, 'entire_repo_not_allowed', 'That repository is not in the operator allowlist.', 'Add its exact path to ONE_BRAIN_ENTIRE_REPOS.');
      if (backend && strictAccountWrites && a.user.generation == null)
        return fail(ctx, 409, 'account_deleting', 'No registered account for this session.', 'Sign in again, then retry.');
      const result = core.collectEntire(b.repoPath, { project: b.project, tool: b.tool });
      const saved = result.notes.map(n => S(a.user).save(n));
      return respond(ctx, 200, { ok: result.ok, present: result.present, message: result.message, saved: saved.map(s => s.id) });
    }
    if (p.startsWith('/v1/') || p.startsWith('/auth/'))
      return fail(ctx, 404, 'not_found', 'Unknown API route.', 'See README API list.');
    return null; // not an API route: caller serves static web / 404
  }

  // Shared authorize for the Worker queue path (H3): same token store,
  // owner/vault/scope checks as HTTP routes. Returns {user} or {error}.
  handle.authorize = (headers, kind = 'capture') =>
    authorize({ requestId: 'req_' + randomBytes(8).toString('hex') }, headers || {}, kind);
  handle.vaultId = vaultId;
  handle.vaultIdFor = vaultIdFor;
  handle.mode = mode;
  handle.authState = authState;
  handle.store = storeFor('local');
  handle.storeFor = storeFor;
  handle.readyUser = readyUser;
  handle.backend = backend;
  handle.outbox = outbox;
  handle.vaultSync = vaultSync;
  handle.enqueueUpsert = enqueueUpsert;
  handle.quotaFor = quotaFor;
  handle.usageMeter = usageMeter;
  handle.recordUsageOnce = recordUsageOnce;
  handle.flushVaultSync = flushVaultSync;
  handle.rebuildUserVault = rebuildUserVault;
  handle.mappingFor = mappingFor;
  handle.isAccountDeleting = isAccountDeleting;
  handle.refreshAccountTombstone = refreshAccountTombstone;
  handle.accountState = accountStateOf;
  handle.accountGeneration = accountGenerationOf;
  handle.registerJob = async (userId, job) => {
    const uid = String(userId || 'local');
    // Recheck a stale completed-deletion tombstone first (fresh account in
    // another isolate clears it), then skip job completions for a
    // deleting/deleted uid so a queued ingestion finishing late recreates
    // no job row or cache entry. The backend guard additionally skips
    // stale-generation completions after delete+re-register.
    await refreshAccountTombstone(uid).catch(() => null);
    if (isAccountDeleting(uid)) return { ...job, userId: uid, status: 'skipped', skipped: true };
    jobs.set(job.id, { ...job, userId: uid });
    if (backend?.saveJob) {
      const saved = await backend.saveJob(uid, { ...job, userId: uid });
      if (saved?.skipped) {
        jobs.delete(job.id);
        return { ...job, userId: uid, status: 'skipped', skipped: true };
      }
    }
    return job;
  };
  handle.saveJobFor = handle.registerJob;
  handle.getJobFor = (userId, id) => getJob(id, { id: String(userId || 'local') });
  handle.drainFileOutbox = drainFileOutbox;
  handle.pendingOutbox = pendingOutbox;
  handle.flushPersistence = flushPersistence;
  return handle;
}

// Normalise Dodo/Paddle-shaped webhook payloads to the core BillingStore
// event shape {id, type, userId, plan}. Unknown types pass through and are
// ignored (but still idempotency-recorded) by the store.
export function normaliseBillingEvent(raw = {}) {
  const data = raw.data || raw;
  const metadata = data.metadata || data.custom_data || raw.metadata || {};
  const typeMap = {
    'subscription.active': 'subscription.active', 'subscription.activated': 'subscription.active',
    'subscription.renewed': 'subscription.renewed', 'subscription.updated': 'subscription.renewed',
    'payment.failed': 'payment.failed', 'payment_failure': 'payment.failed',
    'subscription.cancelled': 'subscription.cancelled', 'subscription.canceled': 'subscription.cancelled',
    'refund': 'refund', 'payment.refunded': 'refund',
    // adjustment.created is mapped below only for refund/chargeback types.
  };
  const rawType = raw.type || raw.event_type || data.type || '';
  let type = typeMap[rawType] || rawType;
  if (rawType === 'adjustment.created') {
    const adjType = String(data.action || data.adjustment_type || data.type_detail || raw.action || '').toLowerCase();
    type = /refund|chargeback/.test(adjType) ? 'refund' : 'adjustment.ignored';
  }
  return {
    id: raw.id || raw.event_id || data.id || null,
    type,
    userId: metadata.user_id || metadata.userId || data.userId || raw.userId || null,
    plan: metadata.plan || data.plan || null,
    periodEnd: data.current_period_end || data.periodEnd || null,
    at: raw.created_at || raw.occurred_at || null,
  };
}

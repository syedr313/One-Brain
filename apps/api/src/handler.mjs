// One Brain HTTP route logic, transport-agnostic: createHandler(store, options)
// returns async ({method, url, headers, bodyText}) -> {status, headers, body}.
// apps/api/src/server.mjs wraps it in node:http (+ static PWA files);
// apps/worker/src/worker.mjs wraps it in a Cloudflare fetch handler.
//
// Auth model (Phases 2-5, hardened):
// - Auth fully configured (OAuth client id + client secret + SESSION_SECRET
//   + ONE_BRAIN_OWNER_GITHUB_LOGINS): single-tenant. Only allowlisted owner
//   logins get a session; /v1/* and /mcp require that session or a Bearer
//   PAT bound to this vault, except signed webhooks, /health, public pages.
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

// Builder A core modules: merge direct imports over the index so this works
// whether or not packages/core/src/index.mjs re-exports them yet. Missing
// modules degrade to the local fallbacks below (noted in /health flags).
const core = { ...coreIndex };
for (const mod of ['auth', 'github-sync', 'supabase', 'providers', 'ingestion', 'billing', 'observability']) {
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
export function ownerLogins(env) {
  return String(env.ONE_BRAIN_OWNER_GITHUB_LOGINS || '').split(',')
    .map(x => x.trim().toLowerCase()).filter(Boolean);
}
// Auth is "configured" only when ALL of client id, client secret and
// SESSION_SECRET are set. Any subset is a misconfiguration that must fail
// closed (H2) instead of silently dropping into open local mode.
export function authConfigState(env) {
  const parts = {
    GITHUB_OAUTH_CLIENT_ID: !!oauthClientId(env),
    GITHUB_OAUTH_CLIENT_SECRET: !!oauthClientSecret(env),
    SESSION_SECRET: !!env.SESSION_SECRET,
  };
  const present = Object.values(parts).filter(Boolean).length;
  return {
    configured: present === 3,
    partial: present > 0 && present < 3,
    any: present > 0,
    missing: Object.entries(parts).filter(([, v]) => !v).map(([k]) => k),
    ownerAllowlistSet: ownerLogins(env).length > 0,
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
  const owners = ownerLogins(env);
  const vaultId = options.vaultId || env.ONE_BRAIN_VAULT_ID || 'local';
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
  const jobs = new Map(); // local-mode ingestion jobs (engine keeps its own)
  const state = { syncPaused: false, syncPauseReason: null, vault: null, lastSync: null };
  const ingestionInjected = options.ingestion !== undefined;

  // Vault sync + outbox first: every save path below enqueues through the
  // wrapped store (M6), and flush re-verifies the repo is still private
  // before writing (H4: verifyRepo passed to VaultSync).
  let vaultSync = options.vaultSync || null;
  const outbox = options.outbox || vaultSync?.outbox || (core.Outbox ? new core.Outbox() : null);
  const outboxConfigured = options.outboxConfigured !== undefined
    ? !!options.outboxConfigured
    : !!(options.outbox || options.vaultSync
      || (env.ONE_BRAIN_VAULT_REPO && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY));
  async function githubAppToken() {
    if (env.GITHUB_APP_INSTALLATION_TOKEN) return env.GITHUB_APP_INSTALLATION_TOKEN;
    if (!core.installationToken || !env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY
      || !env.GITHUB_APP_INSTALLATION_ID) return null;
    const r = await core.installationToken({
      fetchFn, appId: env.GITHUB_APP_ID,
      privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
      installationId: env.GITHUB_APP_INSTALLATION_ID,
    });
    return r.token;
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
  if (!vaultSync && core.VaultSync && env.ONE_BRAIN_VAULT_REPO && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY) {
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

  let suppressOutbox = 0; // rebuild/reindex saves come FROM the repo: no echo back
  async function withOutboxSuppressed(fn) { suppressOutbox++; try { return await fn(); } finally { suppressOutbox--; } }
  function enqueueUpsert(item) {
    if (suppressOutbox || !outboxConfigured || !outbox?.enqueue || !item?.id || item.deduped) return;
    try {
      const path = item.path || (core.itemPath ? core.itemPath(item) : `knowledge/${item.id}.md`);
      const content = core.renderMarkdown ? core.renderMarkdown(item)
        : `# ${item.title || item.id}\n\n${item.body || ''}\n`;
      // Skip an identical already-pending row (engine save + handler echo).
      try {
        const pending = outbox.pending ? outbox.pending(vaultId) : [];
        if (Array.isArray(pending) && pending.some(r => r.path === path && r.action === 'upsert' && r.content === content)) return;
      } catch { /* pending() shape differs: enqueue anyway (core coalesces) */ }
      outbox.enqueue({ vaultId, path, content, action: 'upsert' });
    } catch (e) {
      log('error', 'outbox_enqueue_failed', { code: e.code || 'unknown', detail: String(e.message || e) });
    }
  }
  // Wrap store.save/linkToProject so notes, knowledge, projects, links,
  // decisions (incl. MCP tools, which receive this wrapped store) and
  // ingestion items all enqueue a vault upsert (M6). Other methods are
  // bound to the raw store (private-method brand checks stay intact).
  const rawStore = store;
  if (rawStore && !rawStore.__oneBrainWrapped) {
    const wrapped = Object.create(rawStore);
    wrapped.__oneBrainWrapped = true;
    for (let proto = rawStore; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor' || key === 'save' || key === 'linkToProject') continue;
        try {
          const v = rawStore[key];
          if (typeof v === 'function' && !Object.prototype.hasOwnProperty.call(wrapped, key)) wrapped[key] = v.bind(rawStore);
        } catch { /* getter threw: delegation still covers it */ }
      }
    }
    if (typeof rawStore.save === 'function') {
      wrapped.save = (input) => {
        const item = rawStore.save(input);
        enqueueUpsert(item);
        if (item?.supersedes) { const old = rawStore.get?.(item.supersedes); if (old) enqueueUpsert(old); }
        return item;
      };
    }
    if (typeof rawStore.linkToProject === 'function') {
      wrapped.linkToProject = (id, project) => {
        const item = rawStore.linkToProject(id, project);
        if (item) enqueueUpsert(item);
        return item;
      };
    }
    store = wrapped;
  }

  let ingestion = options.ingestion;
  if (ingestion === undefined && core.IngestionEngine) {
    try {
      ingestion = new core.IngestionEngine({
        store, // wrapped: engine saves enqueue vault upserts (M6)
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
    try { audit?.record?.({ actor: actor || 'system', action, target: target ?? null }); } catch { /* ignore */ }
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
      : 'Auth is configured but ONE_BRAIN_OWNER_GITHUB_LOGINS is empty. This is a single-tenant deployment: set it to the owner GitHub login(s).',
    'Set GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET, SESSION_SECRET and ONE_BRAIN_OWNER_GITHUB_LOGINS together (docs/ACTIVATION.md), or unset all auth env for loopback local mode.');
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
    return { id: String(payload.sub ?? payload.id ?? ''), login: payload.login || null, email: payload.email || null, name: payload.name || null, staff: !!payload.staff, via: 'session' };
  }
  function bearerToken(headers) {
    const m = String(headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    return m ? m[1].trim() : null;
  }
  // Returns {user} or {error: response}. kind: 'read' | 'capture' | 'session' | 'staff'
  function authorize(ctx, headers, kind) {
    if (authState.partial) return { error: authNotConfigured(ctx) };
    if (authConfigured && !owners.length) return { error: authNotConfigured(ctx) };
    const session = sessionUser(headers);
    const pat = bearerToken(headers);
    if (pat) {
      // Audience stub: PATs carry no aud claim. If MCP_AUDIENCE is set we can
      // only check tokens that carry one (future OAuth access tokens); a PAT
      // is accepted and this limitation is documented in docs/SECURITY.md.
      const record = tokenStore.verify ? tokenStore.verify(pat) : null;
      if (!record) return { error: fail(ctx, 401, 'invalid_token', 'That personal access token is not valid or was revoked.', 'Create a new token in Settings → Tokens.') };
      // H1: a PAT is bound to one vault; a token minted for another vault
      // (or with no vault binding) is not valid here.
      if (String(record.vaultId ?? '') !== String(vaultId))
        return { error: fail(ctx, 401, 'invalid_token', 'That personal access token is not valid for this vault.', 'Create a new token in Settings → Tokens on this deployment.') };
      if (env.MCP_AUDIENCE && record.aud && record.aud !== env.MCP_AUDIENCE)
        return { error: fail(ctx, 401, 'invalid_audience', 'Token audience does not match this resource.', 'Use a token issued for this One Brain deployment.') };
      const scopes = [].concat(record.scopes || []);
      const user = { id: String(record.userId ?? ''), login: null, staff: false, via: 'pat', scopes, tokenId: record.id };
      if (kind === 'session' || kind === 'staff')
        return { error: fail(ctx, 403, 'forbidden_scope', 'This action needs a signed-in session, not a personal access token.', 'Sign in with GitHub in the web app.') };
      if (kind === 'capture' && !scopes.includes('capture'))
        return { error: fail(ctx, 403, 'forbidden_scope', 'This token has read scope only; capture scope is required to write.', 'Create a token with capture scope in Settings → Tokens.') };
      if (kind === 'read' && !scopes.includes('read') && !scopes.includes('capture'))
        return { error: fail(ctx, 403, 'forbidden_scope', 'This token lacks read scope.', 'Create a token with read scope in Settings → Tokens.') };
      return { user };
    }
    if (session) {
      // H1: single-tenant owner binding on every session use, not just login
      // (covers sessions minted before the allowlist changed).
      if (authConfigured && !owners.includes(String(session.login || '').toLowerCase()))
        return { error: fail(ctx, 403, 'not_owner', 'This GitHub account is not the owner of this One Brain deployment.', 'Sign in with the owner GitHub account (ONE_BRAIN_OWNER_GITHUB_LOGINS).') };
      if (kind === 'staff' && !session.staff && authConfigured)
        return { error: fail(ctx, 403, 'forbidden', 'Staff only.', 'Sign in with a staff GitHub account (STAFF_GITHUB_LOGINS).') };
      return { user: session };
    }
    if (!authConfigured) return { user: { id: 'local', login: 'local', staff: true, via: 'local', scopes: ['read', 'capture'] } };
    return { error: fail(ctx, 401, 'unauthenticated', 'Sign in with GitHub or send a Bearer personal access token.', 'Open /auth/github, or create a token in Settings → Tokens.') };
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
  function quotaFor(userId) {
    const entitlement = entitlementOf(userId);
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
  function entitlementOf(userId) {
    try { return billingStore.entitlement ? billingStore.entitlement(userId) : { plan: 'free', status: 'free' }; }
    catch { return { plan: 'free', status: 'free' }; }
  }
  function pendingOutbox() {
    let n = 0;
    try {
      const rows = outbox?.pending ? outbox.pending(vaultId) : outbox?.pending?.();
      n = Array.isArray(rows) ? rows.length : 0;
    } catch { n = 0; }
    // CLI / MCP-stdio saves waiting in the file outbox count as pending too.
    try { n += core.countFileOutbox ? core.countFileOutbox(fileOutboxRoot()) : 0; } catch { /* ignore */ }
    return n;
  }
  // M6 residual: CLI + MCP-stdio saves append to <vault>/.onebrain-outbox.jsonl;
  // the next vault sync drains that file into the shared in-memory outbox.
  function fileOutboxRoot() {
    return options.vaultRoot || rawStore?.root || store?.root || null;
  }
  function drainFileOutbox() {
    if (!core.drainFileOutbox || !outbox) return { drained: 0, malformed: 0, failed: 0 };
    try { return core.drainFileOutbox(fileOutboxRoot(), outbox, vaultId); }
    catch (e) { log('error', 'file_outbox_drain_failed', { code: e.code || 'unknown' }); return { drained: 0, malformed: 0, failed: 0 }; }
  }
  async function flushVaultSync() {
    if (!vaultSync) return { skipped: 'not_configured', pendingOutbox: pendingOutbox() };
    if (state.syncPaused || vaultSync.paused)
      return { skipped: 'paused', reason: state.syncPauseReason || vaultSync.pausedReason || 'paused', pendingOutbox: pendingOutbox() };
    const drained = drainFileOutbox();
    const result = await vaultSync.flush(vaultId);
    return { ...result, fileOutboxDrained: drained.drained };
  }
  function deleteLocalItem(id) {
    const item = store.get(id);
    if (!item) return null;
    // Enqueue the vault-repo file delete when sync is wired (delete != purge:
    // git history keeps the content; purge is documented, not automated).
    if (core.deleteItem && outboxConfigured && outbox && item.path) {
      try { core.deleteItem(outbox, vaultId, item.path); } catch { /* local delete still proceeds */ }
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
  function recordUsageOnce(user, job, mediaMinutes = 0) {
    // H6: usage is recorded only when a job commits (ready), once per job —
    // never for failures, duplicates or needs_input link cards.
    const key = job?.id || job?.itemId;
    if (key && usageRecordedJobs.has(key)) return;
    if (key) usageRecordedJobs.add(key);
    try { usageMeter.record?.(userIdOf(user), { kind: 'item', units: 1 }); } catch { /* metering never blocks capture */ }
    if (mediaMinutes > 0) {
      try { usageMeter.record?.(userIdOf(user), { kind: 'mediaMinutes', units: mediaMinutes }); } catch { /* ignore */ }
    }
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
    const quota = quotaFor(userIdOf(user));
    const mediaMinutes = mediaMinutesOf(input);
    const needsProcessing = !classified?.needsInput;
    if (needsProcessing) {
      let summary = null;
      try { summary = usageMeter.summary?.(userIdOf(user), monthStartISO()); } catch { summary = null; }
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
          userId: userIdOf(user), vaultId, url: url || null,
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
      const pub = publicJob(job);
      if (pub.status === 'failed' && pub.error?.code === 'quota_exceeded')
        return { error: fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.', 'Upgrade the plan or wait for the next period.') };
      const item = pub.itemId ? store.get(pub.itemId) : null;
      if (pub.status === 'ready' && !pub.deduped && !pub.duplicate) recordUsageOnce(user, pub, mediaMinutes);
      // Injected engines may save outside the wrapped store; echo the upsert
      // (identical pending rows are skipped in enqueueUpsert).
      if (ingestionInjected && item && pub.status !== 'failed') enqueueUpsert(item);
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
      const job = { id: item.id, status: 'needs_input', itemId: item.id, platform: classified.platform, createdAt: new Date().toISOString(), _input: input };
      jobs.set(job.id, job);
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
      recordUsageOnce(user, { id: item.id }, mediaMinutes);
      const job = { id: item.id, status: 'inbox', itemId: item.id, platform: 'upload', createdAt: new Date().toISOString(), _input: input };
      jobs.set(job.id, job);
      return { status: 201, payload: { ingestion: { id: item.id, status: 'inbox', itemId: item.id, platform: 'upload', message: 'File note saved to inbox. Extraction is not configured here.' }, item } };
    }
    const item = store.save({ kind: 'note', title: title || 'Captured note', body: note || body, project });
    recordUsageOnce(user, { id: item.id }, mediaMinutes);
    const job = { id: item.id, status: 'inbox', itemId: item.id, platform: 'note', createdAt: new Date().toISOString(), _input: input };
    jobs.set(job.id, job);
    return { status: 201, payload: { ingestion: { id: item.id, status: 'inbox', itemId: item.id, platform: 'note', message: 'Saved to inbox.' }, item } };
  }
  function getJob(id) {
    if (ingestion?.getJob) { const j = ingestion.getJob(id); if (j) return publicJob(j); }
    if (jobs.has(id)) return publicJob(jobs.get(id));
    const item = store.get(id);
    if (item) return { id: item.id, status: item.status === 'needs_input' ? 'needs_input' : item.status, itemId: item.id, platform: item.platform || null };
    return null;
  }
  function secureCookies() {
    return env.COOKIE_SECURE === '1' || String(env.PUBLIC_BASE_URL || '').startsWith('https://');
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
    try {
      response = await route(ctx, method.toUpperCase(), p, parsed, headers, bodyText);
    } catch (e) {
      if (e.code === 'too_large') response = fail(ctx, 413, 'too_large', 'Request body too large.');
      else if (e.code === 'malformed_json') response = fail(ctx, 400, 'malformed_json', 'Request body is not valid JSON.', 'Send valid JSON.');
      else if (['invalid_id', 'supersedes_not_found', 'duplicate_project', 'path_outside_vault', 'symlink_outside_vault'].includes(e.code)) {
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
    // H2 fail closed: partial auth env never falls back to local mode.
    if (authState.partial && (p.startsWith('/v1/') || p === '/mcp' || p.startsWith('/auth/') || p === '/metrics'))
      return authNotConfigured(ctx);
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
      const a = authorize(ctx, headers, 'staff'); // staff in auth mode, open in local
      if (a.error) return a.error;
      return respond(ctx, 200, {
        ok: true, service: 'one-brain-api', phase: '2-5', mode,
        configured: flags, coreModules: coreModulesLoaded,
        ingestionPaused: isIngestionPaused(),
        vault: store.status ? store.status() : null,
        note: mode === 'local'
          ? 'Local mode: no auth env configured. Loopback only — do not expose beyond this machine.'
          : 'Auth configured. Activation state per flag above; a flag being true means env is set, not that the provider was live-verified.',
      });
    }
    if (p === '/metrics' && method === 'GET') {
      const a = authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      return respond(ctx, 200, { metrics: metrics?.snapshot ? metrics.snapshot() : { counters: {}, observations: {} } });
    }
    if (p === '/v1/audit' && method === 'GET') {
      const a = authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      const limit = Math.max(1, Math.min(Number(parsed.searchParams.get('limit')) || 100, 500));
      return respond(ctx, 200, { audit: audit?.list ? audit.list(limit) : [] });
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
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const msg = jsonBody(bodyText);
      // L4: a tools/call without an id is a notification — never execute it.
      if (msg?.method === 'tools/call' && (msg.id === undefined || msg.id === null))
        return { status: 202, headers: { 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId }, body: '' };
      const user = a.user;
      const canCapture = user.via !== 'pat' || (user.scopes || []).includes('capture');
      const out = mcpHandle(store, msg, {
        authorize: (toolName) => toolScope(toolName) !== 'capture' || canCapture,
        onSave: enqueueUpsert, // M6: MCP writes enqueue vault upserts too
      });
      if (out === null) return { status: 202, headers: { 'x-one-brain-mode': mode, 'x-request-id': ctx.requestId }, body: '' };
      auditRecord(userIdOf(user), 'mcp.' + (msg.method || 'unknown'), msg.params?.name || null);
      return respond(ctx, 200, out);
    }
    if (p === '/mcp') return fail(ctx, 405, 'method_not_allowed', 'Remote MCP is POST JSON-RPC only.', 'POST {jsonrpc:"2.0",method:"tools/list"} with a Bearer token.');
    // ---- auth: GitHub OAuth -------------------------------------------------
    if (p === '/auth/github' && method === 'GET') {
      if (!authConfigured)
        return notConfigured(ctx, 'GitHub sign-in', 'Set GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET and SESSION_SECRET (docs/ACTIVATION.md), then restart.');
      if (!owners.length) return authNotConfigured(ctx);
      const stateValue = core.createOAuthState ? core.createOAuthState() : randomBytes(32).toString('hex');
      const pkce = core.pkcePair ? core.pkcePair() : (() => {
        const verifier = b64url(randomBytes(32));
        return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
      })();
      const authorizeUrl = core.githubAuthorizeUrl
        ? core.githubAuthorizeUrl({ clientId: oauthClientId(env), redirectUri: redirectUri(), state: stateValue, challenge: pkce.challenge, scope: 'read:user user:email' })
        : `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(oauthClientId(env))}&redirect_uri=${encodeURIComponent(redirectUri())}&state=${stateValue}&code_challenge=${pkce.challenge}&code_challenge_method=S256&scope=${encodeURIComponent('read:user user:email')}`;
      const secure = secureCookies();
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
      if (!owners.length) return authNotConfigured(ctx);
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
      // H1: single-tenant — only allowlisted owner logins get a session.
      if (!login || !owners.includes(String(login).toLowerCase())) {
        auditRecord(String(ghUser.id ?? login ?? 'unknown'), 'auth.not_owner', login);
        return fail(ctx, 403, 'not_owner', 'This GitHub account is not the owner of this One Brain deployment.', 'Sign in with the owner GitHub account (ONE_BRAIN_OWNER_GITHUB_LOGINS).');
      }
      const payload = {
        sub: String(ghUser.id ?? login), login, email: ghUser.email || null,
        name: ghUser.name || login, staff: !!login && staffLogins().includes(String(login).toLowerCase()),
      };
      const ttlSec = sessionTtlSec(env);
      const sessionToken = core.signSession ? core.signSession(payload, env.SESSION_SECRET, { ttlSec }) : fallbackSignSession(payload, env.SESSION_SECRET, ttlSec);
      const secure = secureCookies();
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
        'set-cookie': cookieString(SESSION_COOKIE, '', { maxAgeSec: 0, secure: secureCookies() }),
      });
    }
    if (p === '/v1/me' && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const u = a.user;
      return respond(ctx, 200, {
        mode, authenticated: u.via !== 'local', via: u.via,
        user: u.via === 'local' ? null : { id: u.id, login: u.login, email: u.email || null, name: u.name || null, staff: !!u.staff, scopes: u.scopes || null },
        entitlement: entitlementOf(userIdOf(u)),
      });
    }
    // ---- PAT CRUD (session/local only) ---------------------------------------
    if (p === '/v1/tokens' && method === 'POST') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      const scopes = [].concat(b.scopes || ['read']).filter(s => ['read', 'capture'].includes(s));
      if (!scopes.length) return fail(ctx, 400, 'invalid_scope', 'Scopes must include read and/or capture.', 'Send {name, scopes:["read"]} or ["read","capture"].');
      let created;
      try {
        created = tokenStore.create({ userId: userIdOf(a.user), vaultId, scopes, label: b.name || b.label || '' });
      } catch (e) { return upstreamFail(ctx, 400, e.code || 'token_create_failed', 'Token could not be created.', 'Check scopes and retry.', e); }
      auditRecord(userIdOf(a.user), 'token.create', created.id);
      return respond(ctx, 201, {
        token: created.token, // shown once — only the hash is stored
        record: { id: created.id, name: b.name || created.label || '', scopes: created.scopes || scopes },
        note: 'Copy this token now. It is shown once and cannot be recovered.',
      });
    }
    if (p === '/v1/tokens' && method === 'GET') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const rows = tokenStore.list ? tokenStore.list(userIdOf(a.user)) : [];
      const tokens = rows.map(r => {
        const { hash, token_hash, token, ...rest } = r;
        return { ...rest, name: r.name ?? r.label ?? '' };
      });
      return respond(ctx, 200, { tokens });
    }
    const tokenMatch = p.match(/^\/v1\/tokens\/([^/]+)$/);
    if (tokenMatch && method === 'DELETE') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const id = decodeURIComponent(tokenMatch[1]);
      const owned = (tokenStore.list ? tokenStore.list(userIdOf(a.user)) : []).some(r => r.id === id);
      if (!owned) return fail(ctx, 404, 'not_found', 'No token with that id for your account.');
      const revoked = tokenStore.revoke ? tokenStore.revoke(id) : false;
      auditRecord(userIdOf(a.user), 'token.revoke', id);
      return respond(ctx, 200, { ok: true, revoked: !!revoked, id });
    }
    // ---- vault: verify / sync / rebuild / status -----------------------------
    if (p === '/v1/vault/verify' && method === 'POST') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      let owner = b.owner, repo = b.repo;
      const full = b.fullName || b.full_name || (repo && String(repo).includes('/') ? repo : null);
      if (full && (!owner || String(repo).includes('/'))) [owner, repo] = String(full).split('/');
      if (!owner || !repo) return fail(ctx, 400, 'vault_repo_missing', 'Send {owner, repo} or {fullName:"owner/repo"}.');
      let token = env.GITHUB_APP_INSTALLATION_TOKEN || null;
      if (!token && core.installationToken && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_INSTALLATION_ID) {
        try {
          const r = await core.installationToken({
            fetchFn, appId: env.GITHUB_APP_ID,
            privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
            installationId: env.GITHUB_APP_INSTALLATION_ID,
          });
          token = r.token;
        } catch { /* verify below reports unreachable */ }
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
        state.vault = { owner, repo, fullName: `${owner}/${repo}`, private: true, verifiedAt: new Date().toISOString() };
        state.syncPaused = false; state.syncPauseReason = null; // verified private again: unpause
        try { vaultSync?.resume?.(); } catch { /* ignore */ }
        auditRecord(userIdOf(a.user), 'vault.verify', state.vault.fullName);
        return respond(ctx, 200, { ok: true, vault: state.vault, defaultBranch: info.default_branch || null });
      } catch (e) {
        if (e.code === 'vault_public')
          return upstreamFail(ctx, 422, 'vault_public', 'That vault repository is not private. One Brain refuses to sync a brain into a public repository.', 'Make the repository private on GitHub, then verify again. One Brain will never write to a public vault.', e);
        return upstreamFail(ctx, 502, e.code || 'vault_repo_unreachable', 'Could not verify the vault repository.', 'Check the GitHub App is installed on that repo with Contents read/write (docs/ACTIVATION.md).', e);
      }
    }
    if (p === '/v1/vault/sync' && method === 'POST') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      if (state.syncPaused || vaultSync?.paused)
        return fail(ctx, 409, 'sync_paused', 'Vault sync is paused.', 'Fix the cause (repo private again / app reinstalled), verify the vault, then sync.');
      if (!vaultSync)
        return notConfigured(ctx, 'GitHub vault sync', 'Set ONE_BRAIN_VAULT_REPO, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY and GITHUB_APP_INSTALLATION_ID (docs/ACTIVATION.md). Local vault keeps working meanwhile.');
      try {
        const result = await flushVaultSync();
        state.lastSync = { at: new Date().toISOString(), result };
        auditRecord(userIdOf(a.user), 'vault.sync', state.vault?.fullName || env.ONE_BRAIN_VAULT_REPO || null);
        return respond(ctx, 200, { ok: true, ...result, pendingOutbox: pendingOutbox() });
      } catch (e) {
        if (e.code === 'vault_public') { state.syncPaused = true; state.syncPauseReason = 'vault repo is public'; try { vaultSync?.pause?.(state.syncPauseReason); } catch { /* ignore */ } }
        return upstreamFail(ctx, 502, e.code || 'sync_failed', 'Vault sync failed. Outbox rows are kept for retry.', 'Check the GitHub App installation, repo privacy and permissions, then retry.', e);
      }
    }
    if (p === '/v1/vault/rebuild' && method === 'POST') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const repoFull = state.vault?.fullName || env.ONE_BRAIN_VAULT_REPO || null;
      if (core.rebuildIndex && repoFull && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_INSTALLATION_ID) {
        try {
          const [owner, repo] = repoFull.split('/');
          const { token } = await core.installationToken({
            fetchFn, appId: env.GITHUB_APP_ID,
            privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
            installationId: env.GITHUB_APP_INSTALLATION_ID,
          });
          const count = await withOutboxSuppressed(() => core.rebuildIndex({ fetchFn, token, owner, repo, store }));
          auditRecord(userIdOf(a.user), 'vault.rebuild', repoFull);
          return respond(ctx, 200, { ok: true, rebuilt: true, mode: 'github', items: count });
        } catch (e) {
          return upstreamFail(ctx, 502, e.code || 'rebuild_failed', 'Vault rebuild failed.', 'Check the GitHub App installation, then retry.', e);
        }
      }
      // Local rebuild: the index is derived from Markdown, so recounting the
      // vault is the honest local equivalent.
      const items = store.list ? store.list() : [];
      auditRecord(userIdOf(a.user), 'vault.rebuild', 'local');
      return respond(ctx, 200, {
        ok: true, rebuilt: true, mode: 'local', items: items.length,
        note: 'GitHub rebuild not configured; local index recounted from vault Markdown. Set the GitHub App env (docs/ACTIVATION.md) for repo rebuild.',
      });
    }
    if (p === '/v1/vault/status' && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const paused = state.syncPaused || !!vaultSync?.paused;
      return respond(ctx, 200, {
        ...(store.status ? store.status() : {}),
        mode,
        sync: vaultSync ? (paused ? 'paused' : 'configured') : 'local vault only; GitHub sync not configured',
        syncState: paused ? 'paused' : vaultSync ? 'ready' : 'not_configured',
        syncPauseReason: state.syncPauseReason || vaultSync?.pausedReason || null,
        pendingOutbox: pendingOutbox(),
        vault: state.vault || (env.ONE_BRAIN_VAULT_REPO ? { fullName: env.ONE_BRAIN_VAULT_REPO, verifiedAt: null } : null),
        lastSync: state.lastSync,
      });
    }
    // ---- export / account deletion -------------------------------------------
    if (p === '/v1/export' && method === 'GET') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const items = store.list ? store.list() : [];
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
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (b.confirm !== 'DELETE')
        return fail(ctx, 400, 'confirm_required', 'Account deletion needs explicit confirmation.', 'Send {confirm:"DELETE"}. Export first via GET /v1/export if you want a copy.');
      const items = store.list ? store.list() : [];
      let deletedItems = 0;
      for (const item of items) if (deleteLocalItem(item.id)) deletedItems++;
      let revokedTokens = 0;
      for (const row of (tokenStore.list ? tokenStore.list(userIdOf(a.user)) : []))
        if (!row.revokedAt && tokenStore.revoke?.(row.id)) revokedTokens++;
      jobs.clear();
      auditRecord(userIdOf(a.user), 'account.delete', String(deletedItems));
      return respond(ctx, 200, {
        ok: true, deleted: { items: deletedItems, tokens: revokedTokens },
        remains: [
          'Your private GitHub vault repository is yours and is NOT deleted by One Brain — delete it on GitHub yourself if you want it gone.',
          'Git history inside that repo still contains past item versions (delete is not purge). Purging history is a manual GitHub-side operation; see docs/SECURITY.md.',
          'Billing records held by the Merchant of Record (Dodo/Paddle) are retained by them under their legal obligations.',
        ],
      }, { 'set-cookie': cookieString(SESSION_COOKIE, '', { maxAgeSec: 0, secure: secureCookies() }) });
    }
    // ---- ingestion -------------------------------------------------------------
    if (p === '/v1/ingestions' && method === 'POST') {
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const result = await runIngestion(ctx, a.user, jsonBody(bodyText));
      if (result.error) return result.error;
      return respond(ctx, result.status, result.payload);
    }
    const ingestionMatch = p.match(/^\/v1\/ingestions\/([^/]+)(\/retry)?$/);
    if (ingestionMatch && method === 'GET' && !ingestionMatch[2]) {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const job = getJob(decodeURIComponent(ingestionMatch[1]));
      return job ? respond(ctx, 200, { ingestion: job })
        : fail(ctx, 404, 'not_found', 'No ingestion job with that id.', 'Jobs are kept in memory on this deployment; the saved item itself is in search/inbox.');
    }
    if (ingestionMatch && method === 'POST' && ingestionMatch[2]) {
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      if (isIngestionPaused())
        return fail(ctx, 503, 'ingestion_paused', 'Ingestion is paused by the operator.', 'Try again later.');
      const id = decodeURIComponent(ingestionMatch[1]);
      if (ingestion?.retry) {
        try {
          const job = publicJob(await ingestion.retry(id));
          if (job.status === 'failed' && job.error?.code === 'quota_exceeded')
            return fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.', 'Upgrade the plan or wait for the next period.');
          if (job.status === 'ready' && !job.deduped && !job.duplicate) recordUsageOnce(a.user, job);
          return respond(ctx, 200, { ingestion: job, item: job.itemId ? store.get(job.itemId) : null });
        } catch (e) {
          if (e.code === 'job_not_found') return fail(ctx, 404, 'not_found', 'No ingestion job with that id.');
          if (e.code === 'ingestion_paused') return fail(ctx, 503, 'ingestion_paused', 'Ingestion is paused by the operator.');
          if (e.code === 'quota_exceeded') return fail(ctx, 429, 'quota_exceeded', 'Monthly plan quota reached. Existing data stays readable and exportable.');
          throw e;
        }
      }
      const local = jobs.get(id);
      if (!local) return fail(ctx, 404, 'not_found', 'No ingestion job with that id.');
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
      if (!timingSafeStringEqual(headers['x-telegram-bot-api-secret-token'] || '', env.TELEGRAM_WEBHOOK_SECRET))
        return fail(ctx, 401, 'invalid_webhook_secret', 'Telegram webhook secret check failed.');
      const update = jsonBody(bodyText);
      // M3: dedupe redelivered updates, but MARK only after successful
      // processing (same rule as the GitHub webhook): a failed capture
      // (quota, paused, provider failure) must reprocess on redelivery,
      // never be swallowed as a duplicate.
      const updateId = update.update_id;
      const updateKey = (updateId === undefined || updateId === null) ? null : String(updateId);
      if (updateKey !== null && seenTelegramUpdates.has(updateKey))
        return respond(ctx, 200, { ok: true, deduped: true });
      const markTelegramSeen = () => {
        if (updateKey === null) return;
        seenTelegramUpdates.add(updateKey);
        if (seenTelegramUpdates.size > 10000) seenTelegramUpdates.delete(seenTelegramUpdates.values().next().value);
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
      // Owner bucket: Telegram captures count against the owner's plan /
      // entitlement. Default is the first ONE_BRAIN_OWNER_GITHUB_LOGINS
      // login; TELEGRAM_OWNER_USER_ID overrides (e.g. to match a billing
      // user_id). 'telegram-owner' only when neither is configured.
      const user = { id: env.TELEGRAM_OWNER_USER_ID || owners[0] || 'telegram-owner', via: 'telegram' };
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
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      const result = await runIngestion(ctx, a.user, { url: b.url, note: b.note || b.text, title: b.title, project: b.project });
      if (result.error) return result.error;
      auditRecord(userIdOf(a.user), 'capture.shortcut', result.payload.ingestion.id);
      return respond(ctx, result.status, result.payload);
    }
    // ---- billing ----------------------------------------------------------------
    if (p === '/v1/billing/plans' && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { plans: plansList(), billingConfigured: flags.billing, provider: env.BILLING_PROVIDER || 'dodo' });
    }
    if (p === '/v1/usage' && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const userId = userIdOf(a.user);
      const entitlement = entitlementOf(userId);
      const plan = plansList().find(x => x.id === entitlement.plan) || plansList()[0];
      let usage;
      try { usage = usageMeter.summary ? usageMeter.summary(userId, monthStartISO()) : null; } catch { usage = null; }
      return respond(ctx, 200, {
        plan: entitlement.plan, status: entitlement.status, graceUntil: entitlement.graceUntil || null,
        limits: plan.limits, usage: usage || { events: 0, units: 0, byKind: {} },
        note: 'Limits gate new processing only; existing data stays readable on every plan.',
      });
    }
    if (p === '/v1/billing/checkout' && method === 'POST') {
      const a = authorize(ctx, headers, 'session');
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
      try { result = billingStore.applyEvent(event); }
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
      if (!env.ONE_BRAIN_VAULT_REPO) {
        auditRecord('github', 'webhook.not_configured', headers['x-github-event'] || null);
        return fail(ctx, 503, 'webhook_not_configured',
          'GitHub webhook is not fully configured: ONE_BRAIN_VAULT_REPO is required when GITHUB_WEBHOOK_SECRET is set.',
          'Set ONE_BRAIN_VAULT_REPO=owner/repo to your private vault repo (docs/ACTIVATION.md), then redeliver.');
      }
      const delivery = headers['x-github-delivery'] || null;
      const payload = jsonBody(bodyText);
      const event = headers['x-github-event'] || payload.event || 'unknown';
      const repoFull = payload.repository?.full_name || null;
      // M1: only our vault repo / our installation may drive sync state.
      // Anything else is acknowledged and ignored (202), never acted on.
      if (env.ONE_BRAIN_VAULT_REPO && repoFull
        && String(repoFull).toLowerCase() !== String(env.ONE_BRAIN_VAULT_REPO).toLowerCase())
        return respond(ctx, 202, { ok: true, event, ignored: 'repo_mismatch' });
      const installationId = payload.installation?.id;
      if (env.GITHUB_APP_INSTALLATION_ID && installationId !== undefined && installationId !== null
        && String(installationId) !== String(env.GITHUB_APP_INSTALLATION_ID))
        return respond(ctx, 202, { ok: true, event, ignored: 'installation_mismatch' });
      // M1: dedupe is checked now but MARKED only after successful
      // processing, so a failed reindex redelivery is reprocessed.
      const alreadySeen = delivery
        ? (dedupe?.seen ? dedupe.seen(delivery) : seenDeliveries.has(delivery))
        : false;
      if (alreadySeen) return respond(ctx, 200, { ok: true, event, deduped: true });
      metricInc('github_webhooks_total', { event });
      let action = 'ignored';
      let reindex = null;
      const pauseSync = (reason) => {
        state.syncPaused = true; state.syncPauseReason = reason;
        try { vaultSync?.pause?.(reason); } catch { /* ignore */ }
        auditRecord('github', 'vault.sync_paused', repoFull || reason);
        action = 'sync_paused';
      };
      if (event === 'push') {
        action = 'push';
        if (core.reindexFromPush && repoFull && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_INSTALLATION_ID) {
          try {
            const [owner, repo] = repoFull.split('/');
            const { token } = await core.installationToken({
              fetchFn, appId: env.GITHUB_APP_ID,
              privateKeyPem: String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, '\n'),
              installationId: env.GITHUB_APP_INSTALLATION_ID,
            });
            reindex = await withOutboxSuppressed(() => core.reindexFromPush({ payload, fetchFn, token, owner, repo, store }));
            action = 'reindexed';
          } catch (e) {
            log('error', 'github_reindex_failed', { code: e.code || 'reindex_failed', detail: String(e.message || e) });
            // Not marked deduped: GitHub redelivery must reprocess (M1).
            return fail(ctx, 502, e.code || 'reindex_failed', 'Vault re-index failed; redeliver this webhook to retry.', 'Check the GitHub App installation, then redeliver from GitHub webhook settings.');
          }
        } else {
          reindex = { skipped: 'not_configured', note: 'Push received and recorded; re-index runs when the GitHub App env is set (docs/ACTIVATION.md).' };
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
      if (delivery) { if (dedupe?.mark) dedupe.mark(delivery); else seenDeliveries.add(delivery); }
      auditRecord('github', 'webhook.' + event, repoFull);
      return respond(ctx, 200, { ok: true, event, action, deduped: false, syncPaused: state.syncPaused, reindex });
    }
    // ---- digest / admin ------------------------------------------------------------
    if (p === '/v1/digest/weekly' && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { digest: weeklyDigest(store.list ? store.list() : []) });
    }
    if (p === '/v1/admin/overview' && method === 'GET') {
      const a = authorize(ctx, headers, 'staff');
      if (a.error) return a.error;
      const items = store.list ? store.list() : [];
      const byKind = {}, byStatus = {};
      for (const i of items) { byKind[i.kind] = (byKind[i.kind] || 0) + 1; byStatus[i.status] = (byStatus[i.status] || 0) + 1; }
      // Metadata counts only — never item titles, bodies or source URLs.
      return respond(ctx, 200, {
        overview: {
          mode, configured: flags, ingestionPaused: isIngestionPaused(),
          items: items.length, projects: store.projects ? store.projects().length : 0,
          byKind, byStatus, pendingOutbox: pendingOutbox(),
          syncState: state.syncPaused ? 'paused' : vaultSync ? 'ready' : 'not_configured',
          tokens: tokenStore.byId ? tokenStore.byId.size : null,
          auditEvents: audit?.rows ? audit.rows.length : null,
        },
      });
    }
    // ---- knowledge (Phase 0+1 routes, now scope-checked) ------------------------
    if (p === '/v1/knowledge' && method === 'POST') {
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.title && !b.body) return fail(ctx, 400, 'missing_content', 'A title or body is required.', 'Send {title, body}.');
      let source_url = null, platform = b.platform || null;
      if (b.source_url) {
        const c = core.classifyUrl(b.source_url);
        if (!c.ok) return fail(ctx, 400, c.code, c.message, c.fix);
        source_url = c.url; platform = platform || c.platform;
      }
      return respond(ctx, 201, { item: store.save({ kind: b.kind || 'note', title: b.title || 'Untitled note', body: b.body || '', projects: b.projects, project: b.project, topics: b.topics, status: b.status, supersedes: b.supersedes || null, source_url, platform }) });
    }
    if (p === '/v1/notes' && method === 'POST') {
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.body && !b.title) return fail(ctx, 400, 'missing_content', 'Note text is required.', 'Send {title, body}.');
      return respond(ctx, 201, { item: store.save({ kind: 'note', title: b.title || String(b.body).slice(0, 60), body: b.body || '', project: b.project }) });
    }
    if (p === '/v1/knowledge/search' && (method === 'POST' || method === 'GET')) {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const b = method === 'POST' ? jsonBody(bodyText)
        : { query: parsed.searchParams.get('q') || '', project: parsed.searchParams.get('project') };
      const results = store.search(b.query || '', { project: b.project || null, kind: b.kind || null, limit: b.limit || 20 });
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
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.project) return fail(ctx, 400, 'missing_project', 'Project slug required.');
      const item = store.linkToProject(decodeURIComponent(linkMatch[1]), b.project);
      return item ? respond(ctx, 200, { item }) : fail(ctx, 404, 'not_found', 'No item with that id.');
    }
    const itemMatch = p.match(/^\/v1\/(?:knowledge|sources)\/([^/]+)$/);
    if (itemMatch && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const item = store.get(decodeURIComponent(itemMatch[1]));
      return item ? respond(ctx, 200, { item })
        : fail(ctx, 404, 'not_found', 'No item with that id.', 'Search first, then open a result id.');
    }
    if (itemMatch && method === 'DELETE') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      const id = decodeURIComponent(itemMatch[1]);
      const deleted = deleteLocalItem(id);
      if (!deleted) return fail(ctx, 404, 'not_found', 'No item with that id.');
      auditRecord(userIdOf(a.user), 'knowledge.delete', id);
      return respond(ctx, 200, {
        ok: true, deleted: true, id,
        purge: 'Delete removes the item from the vault and index (and enqueues the repo file delete when sync is configured). '
          + 'Git history in your private repo still contains past versions — purge (history rewrite) is documented in docs/SECURITY.md and is not automated.',
      });
    }
    if (p === '/v1/projects' && method === 'GET') {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      return respond(ctx, 200, { projects: store.projects() });
    }
    if (p === '/v1/projects' && method === 'POST') {
      const a = authorize(ctx, headers, 'capture');
      if (a.error) return a.error;
      const b = jsonBody(bodyText);
      if (!b.name) return fail(ctx, 400, 'missing_name', 'Project name required.');
      return respond(ctx, 201, { item: store.save({ kind: 'project', title: b.name, body: b.goal || '', status: 'ready' }) });
    }
    const ctxMatch = p.match(/^\/v1\/projects\/([^/]+)\/context$/);
    if (ctxMatch && (method === 'POST' || method === 'GET')) {
      const a = authorize(ctx, headers, 'read');
      if (a.error) return a.error;
      const b = method === 'POST' ? jsonBody(bodyText) : {};
      return respond(ctx, 200, { pack: store.context({ project: core.slugify(decodeURIComponent(ctxMatch[1])), query: b.query || '', tokenBudget: b.tokenBudget || 2000 }) });
    }
    if (p === '/v1/collect/entire' && method === 'POST') {
      const a = authorize(ctx, headers, 'session');
      if (a.error) return a.error;
      // Restricted: only repos explicitly allowlisted by the operator.
      const allow = String(env.ONE_BRAIN_ENTIRE_REPOS || '').split(',').map(s => s.trim()).filter(Boolean).map(s => resolve(s));
      const b = jsonBody(bodyText);
      if (!allow.length)
        return fail(ctx, 403, 'entire_not_configured', 'Entire collection over HTTP is disabled.', 'Set ONE_BRAIN_ENTIRE_REPOS to a comma-separated allowlist of exact repo paths, or use the local CLI.');
      if (!b.repoPath || !allow.includes(resolve(b.repoPath)))
        return fail(ctx, 403, 'entire_repo_not_allowed', 'That repository is not in the operator allowlist.', 'Add its exact path to ONE_BRAIN_ENTIRE_REPOS.');
      const result = core.collectEntire(b.repoPath, { project: b.project, tool: b.tool });
      const saved = result.notes.map(n => store.save(n));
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
  handle.mode = mode;
  handle.authState = authState;
  handle.store = store;
  handle.outbox = outbox;
  handle.vaultSync = vaultSync;
  handle.enqueueUpsert = enqueueUpsert;
  handle.quotaFor = quotaFor;
  handle.usageMeter = usageMeter;
  handle.flushVaultSync = flushVaultSync;
  handle.drainFileOutbox = drainFileOutbox;
  handle.pendingOutbox = pendingOutbox;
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

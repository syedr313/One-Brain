import { createServer } from 'node:http';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { join, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultStore, defaultVaultPath } from '../../../packages/core/src/index.mjs';
import { createHandler, isAuthConfigured, authConfigState, envOf } from './handler.mjs';
export { createHandler, configuredFlags, isAuthConfigured, authConfigState, coreModulesLoaded } from './handler.mjs';

// Node HTTP wrapper around the transport-agnostic handler (handler.mjs),
// plus static serving of the PWA in apps/web with traversal containment.
// createApp(store, options): options are injectable for tests —
// {env, fetchFn, tokenStore, billingStore, usageMeter, ingestion, logger,
//  metrics, audit, pauseSwitch, vaultSync, outbox, dedupe, vaultId, logSink}.
//
// AUTH BOUNDARY: with no auth env the API is in local mode — open, loopback
// only, `x-one-brain-mode: local` on every response. Partial auth env fails
// closed in the handler (503 auth_not_configured). Binding local/partial
// mode beyond loopback is refused at startup unless ALLOW_LOCAL_MODE=1 is
// set explicitly (H2) — that flag is a deliberate, documented risk.
const WEB = join(fileURLToPath(new URL('.', import.meta.url)), '../../web');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };
const MAX_BODY = 8_000_000; // allows ~5 MB base64 file ingestion

export function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}
// Throws when a non-loopback bind would expose unauthenticated local mode
// (or partial-auth fail-closed mode) without the explicit opt-in.
export function assertBindAllowed(env = process.env, host = env.HOST || '127.0.0.1') {
  if (isAuthConfigured(env)) return true;
  if (isLoopbackHost(host)) return true;
  if (String(env.ALLOW_LOCAL_MODE ?? '') === '1') return true;
  const state = authConfigState(env);
  throw Object.assign(new Error(
    `Refusing to bind ${host} without full auth configured`
    + (state.partial ? ` (partial auth env, missing: ${state.missing.join(', ')})` : ' (local mode is open/unauthenticated)')
    + '. Set a complete sign-in method (GitHub OAuth trio or Supabase Google trio, docs/ACTIVATION.md),'
    + ' bind 127.0.0.1, or set ALLOW_LOCAL_MODE=1 only if you accept exposing an open API.'),
  { code: 'local_mode_bind_refused' });
}
/**
 * One auto-sync sweep. Backend configured: iterate EVERY stored vault
 * mapping and flush that user's durable outbox to their own repo (one
 * user's failure never stops the others). No backend: legacy local
 * tenant only (env repo / file-outbox drain via handle.flushVaultSync).
 */
export async function runSyncIntervalOnce(handle, logSink) {
  const logFail = (e, userId) => {
    const line = JSON.stringify({ level: 'error', event: 'vault_sync_interval_failed', code: e.code || 'sync_failed', ...(userId ? { userId } : {}) });
    if (logSink) logSink(line); else console.error(line);
  };
  if (handle?.backend?.listVaultMappings && handle.flushVaultSync) {
    const mappings = await handle.backend.listVaultMappings();
    const results = [];
    for (const m of mappings) {
      try { results.push({ userId: m.userId, ...(await handle.flushVaultSync(m.userId)) }); }
      catch (e) { logFail(e, m.userId); results.push({ userId: m.userId, flushed: false, error: e.code || 'sync_failed' }); }
    }
    return results;
  }
  try {
    return handle.flushVaultSync ? await handle.flushVaultSync('local') : await handle.vaultSync.flush(handle.vaultId);
  } catch (e) { logFail(e, 'local'); return { flushed: false, error: e.code || 'sync_failed' }; }
}
/**
 * Optional auto-flush (M6): ONE_BRAIN_SYNC_INTERVAL_SEC > 0 flushes vault
 * outboxes on a timer — per stored mapping when the durable backend is
 * configured, else the legacy local tenant. Without the env, sync is
 * manual: POST /v1/vault/sync. Returns the timer or null (unref'd,
 * cleared when the server closes).
 */
export function startSyncInterval(handle, env = process.env, logSink) {
  const sec = Number(env.ONE_BRAIN_SYNC_INTERVAL_SEC);
  const configured = !!(handle?.vaultSync || (handle?.backend?.listVaultMappings && handle?.flushVaultSync));
  if (!Number.isFinite(sec) || sec <= 0 || !configured) return null;
  const timer = setInterval(() => { void runSyncIntervalOnce(handle, logSink); },
    Math.max(10, sec * 1000));
  timer.unref?.();
  return timer;
}
export function createApp(store = new VaultStore(defaultVaultPath()), options = {}) {
  const env = envOf(options);
  const handle = createHandler(store, options);
  const mode = isAuthConfigured(env) ? 'auth' : 'local';
  const syncTimer = startSyncInterval(handle, env, options.logSink);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    try {
      let bodyText = '';
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        for await (const chunk of req) {
          bodyText += chunk;
          if (bodyText.length > MAX_BODY) {
            res.writeHead(413, { 'content-type': 'application/json', 'x-one-brain-mode': mode });
            return res.end(JSON.stringify({ error: { code: 'too_large', message: 'Request body too large (8 MB limit).', cause: 'Request body too large (8 MB limit).', fix: 'Send a smaller file.', docs: '/docs/errors/too_large' } }));
          }
        }
      }
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
      if (!headers['x-forwarded-proto']) headers['x-forwarded-proto'] = req.socket?.encrypted ? 'https' : 'http';
      const out = await handle({ method: req.method, url: req.url, headers, bodyText });
      if (out) {
        res.writeHead(out.status, out.headers);
        return res.end(out.body);
      }
      // Static web/PWA with containment (no traversal, no symlink escape).
      let file;
      try { file = p === '/' ? 'index.html' : decodeURIComponent(p.slice(1)); }
      catch {
        res.writeHead(400, { 'content-type': 'application/json', 'x-one-brain-mode': mode });
        return res.end(JSON.stringify({ error: { code: 'bad_path', message: 'Bad path.', cause: 'Bad path.', fix: 'Check the URL.', docs: '/docs/errors/bad_path' } }));
      }
      const full = resolve(WEB, file);
      if (full !== WEB && !full.startsWith(WEB + sep)) {
        res.writeHead(403, { 'content-type': 'application/json', 'x-one-brain-mode': mode });
        return res.end(JSON.stringify({ error: { code: 'forbidden', message: 'Path outside web root.', cause: 'Path outside web root.', fix: 'Check the URL.', docs: '/docs/errors/forbidden' } }));
      }
      if (existsSync(full)) {
        const real = realpathSync(full), realWeb = realpathSync(WEB);
        if (real !== realWeb && !real.startsWith(realWeb + sep)) {
          res.writeHead(403, { 'content-type': 'application/json', 'x-one-brain-mode': mode });
          return res.end(JSON.stringify({ error: { code: 'forbidden', message: 'Path outside web root.', cause: 'Path outside web root.', fix: 'Check the URL.', docs: '/docs/errors/forbidden' } }));
        }
        res.writeHead(200, { 'content-type': MIME[extname(full)] || 'application/octet-stream', 'x-content-type-options': 'nosniff', 'x-one-brain-mode': mode });
        return res.end(readFileSync(full));
      }
      // SPA fallback: hash routes are client-side, unknown paths get the shell.
      res.writeHead(200, { 'content-type': 'text/html', 'x-one-brain-mode': mode });
      return res.end(readFileSync(join(WEB, 'index.html')));
    } catch {
      res.writeHead(500, { 'content-type': 'application/json', 'x-one-brain-mode': mode });
      return res.end(JSON.stringify({ error: { code: 'internal', message: 'Internal error.', cause: 'Internal error.', fix: 'Retry; check server logs.', docs: '/docs/errors/internal' } }));
    }
  });
  if (syncTimer) server.on('close', () => clearInterval(syncTimer));
  server.oneBrainHandle = handle;
  return server;
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8787);
  const host = process.env.HOST || '127.0.0.1';
  const auth = isAuthConfigured(process.env);
  // Auth configured without Supabase durable storage: fail closed at
  // startup (handler also 503s) unless explicit local-dev flag.
  if (auth && !(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
    && String(process.env.ALLOW_LOCAL_MODE ?? '') !== '1') {
    console.error('Refusing to start: auth is configured but Supabase durable storage is not '
      + '(SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY). Tenant data would live in memory/local files. '
      + 'Set Supabase env (docs/ACTIVATION.md) or ALLOW_LOCAL_MODE=1 only for explicit local-dev.');
    process.exit(1);
  }
  try {
    assertBindAllowed(process.env, host);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  createApp(undefined, { logSink: (line) => console.log(line) }).listen(port, host, () => {
    console.log(`One Brain API+Web http://${host}:${port} (phase 2-5 code; ${auth ? 'auth configured' : 'LOCAL MODE: no auth env — loopback only, do not expose'}${Number(process.env.ONE_BRAIN_SYNC_INTERVAL_SEC) > 0 ? `; vault auto-sync every ${process.env.ONE_BRAIN_SYNC_INTERVAL_SEC}s` : '; vault sync manual via POST /v1/vault/sync'})`);
    if (!auth && !isLoopbackHost(host))
      console.warn('WARNING: ALLOW_LOCAL_MODE=1 — open local mode bound beyond loopback. Anyone who can reach this port has full access.');
  });
}

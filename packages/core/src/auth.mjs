// Auth: GitHub OAuth (PKCE), signed sessions, GitHub App JWT/installation
// tokens, vault-repo verification, webhook signatures, personal access tokens.
// Zero dependencies; node:crypto only. No secret is ever logged or persisted
// here — PATs are stored as sha256 hashes only, shown once at creation.
import { randomBytes, createHash, createHmac, createSign, timingSafeEqual } from 'node:crypto';

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }
const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const sha256Hex = (s) => createHash('sha256').update(String(s)).digest('hex');

// ---- OAuth state + PKCE -------------------------------------------------
export function createOAuthState() { return randomBytes(32).toString('hex'); }

export function pkcePair() {
  const verifier = b64url(randomBytes(32)); // 43 chars, RFC 7636 range
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function githubAuthorizeUrl({ clientId, redirectUri, state, challenge, scope } = {}) {
  if (!clientId) throw coded('oauth_not_configured', 'GitHub OAuth client id is not configured.');
  const u = new URL('https://github.com/login/oauth/authorize');
  u.searchParams.set('client_id', clientId);
  if (redirectUri) u.searchParams.set('redirect_uri', redirectUri);
  if (state) u.searchParams.set('state', state);
  if (challenge) {
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
  }
  if (scope) u.searchParams.set('scope', Array.isArray(scope) ? scope.join(' ') : String(scope));
  return u.toString();
}

export async function exchangeOAuthCode({ fetchFn = fetch, clientId, clientSecret, code, redirectUri, verifier } = {}) {
  if (!clientId || !clientSecret) throw coded('oauth_not_configured', 'GitHub OAuth is not configured.');
  if (!code) throw coded('oauth_code_missing', 'No OAuth code supplied.');
  let res;
  try {
    res = await fetchFn('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: clientId, client_secret: clientSecret, code,
        ...(redirectUri ? { redirect_uri: redirectUri } : {}),
        ...(verifier ? { code_verifier: verifier } : {}),
      }),
    });
  } catch (e) { throw coded('oauth_exchange_failed', `OAuth token exchange failed: ${e.message}`); }
  let json = null;
  try { json = await res.json(); } catch { /* handled below */ }
  if (!res.ok || !json || json.error || !json.access_token) {
    throw coded('oauth_exchange_failed',
      `OAuth token exchange failed${json?.error ? `: ${json.error}` : ` (HTTP ${res.status})`}.`);
  }
  return json;
}

// ---- Sessions ------------------------------------------------------------
export function createSessionCookie({ name = 'one_brain_session', value, maxAgeSec = 60 * 60 * 24 * 7, secure = false } = {}) {
  const parts = [`${name}=${encodeURIComponent(value ?? '')}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    const v = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

// Token: base64url(json payload incl. exp) + '.' + base64url(HMAC-SHA256).
export function signSession(payload = {}, secret, { ttlSec = 60 * 60 * 24 * 7, nowSec } = {}) {
  if (!secret) throw coded('session_secret_missing', 'Session secret is not configured.');
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: payload.iat ?? now, exp: payload.exp ?? now + ttlSec };
  const data = b64url(JSON.stringify(body));
  const sig = b64url(createHmac('sha256', String(secret)).update(data).digest());
  return `${data}.${sig}`;
}

export function verifySession(token, secret, { nowSec } = {}) {
  if (!token || !secret) return null;
  const [data, sig, ...rest] = String(token).split('.');
  if (!data || !sig || rest.length) return null;
  const expected = createHmac('sha256', String(secret)).update(data).digest();
  let given;
  try { given = Buffer.from(sig, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')); } catch { return null; }
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
  return payload;
}

// ---- GitHub App ----------------------------------------------------------
export function signGitHubAppJwt({ appId, privateKeyPem, nowSec } = {}) {
  if (!appId || !privateKeyPem) throw coded('github_app_not_configured', 'GitHub App id/private key not configured.');
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  let sig;
  try { sig = signer.sign(privateKeyPem); }
  catch (e) { throw coded('github_app_key_invalid', `Could not sign GitHub App JWT: ${e.message}`); }
  return `${header}.${claims}.${b64url(sig)}`;
}

const GH_HEADERS = (token) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'one-brain',
});

export async function installationToken({ fetchFn = fetch, appId, privateKeyPem, installationId } = {}) {
  if (!installationId) throw coded('installation_missing', 'No GitHub App installation id.');
  const jwt = signGitHubAppJwt({ appId, privateKeyPem });
  const res = await fetchFn(
    `https://api.github.com/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
    { method: 'POST', headers: GH_HEADERS(jwt) });
  let json = null;
  try { json = await res.json(); } catch { /* below */ }
  if (!res.ok || !json?.token) {
    throw coded('installation_token_failed',
      `Could not mint installation token (HTTP ${res.status})${json?.message ? `: ${json.message}` : ''}.`);
  }
  return { token: json.token, expires_at: json.expires_at ?? null };
}

// The vault repo MUST be private and writable; refuse otherwise. This is the
// guard that keeps a user's whole brain out of a public repository.
export async function verifyVaultRepo({ fetchFn = fetch, token, owner, repo } = {}) {
  if (!owner || !repo) throw coded('vault_repo_missing', 'Vault owner/repo not set.');
  const res = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { headers: GH_HEADERS(token) });
  let json = null;
  try { json = await res.json(); } catch { /* below */ }
  if (!res.ok || !json) {
    const err = coded('vault_repo_unreachable',
      `Could not read vault repo ${owner}/${repo} (HTTP ${res.status})${json?.message ? `: ${json.message}` : ''}.`);
    err.status = res.status;
    throw err;
  }
  if (json.private !== true) {
    throw coded('vault_public',
      `Vault repo ${owner}/${repo} is not private. One Brain refuses to sync a brain into a public repository — make it private first.`);
  }
  if (json.permissions && json.permissions.push === false) {
    throw coded('vault_not_writable',
      `Vault repo ${owner}/${repo} is not writable with this installation (permissions.push is false).`);
  }
  return json;
}

// ---- Webhooks ------------------------------------------------------------
export function verifyWebhookSignature({ secret, payload, signature } = {}) {
  if (!secret || !signature) return false;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''));
  const expected = 'sha256=' + createHmac('sha256', String(secret)).update(body).digest('hex');
  const a = Buffer.from(expected), b = Buffer.from(String(signature).trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

export class WebhookDedupe {
  constructor({ max = 10000 } = {}) { this.max = max; this.ids = new Map(); }
  seen(id) { return this.ids.has(String(id)); }
  mark(id) {
    this.ids.set(String(id), Date.now());
    while (this.ids.size > this.max) this.ids.delete(this.ids.keys().next().value);
  }
  /** Returns true if this delivery was ALREADY seen (i.e. skip it). */
  checkAndMark(id) {
    if (id == null) return false;
    if (this.seen(id)) return true;
    this.mark(id);
    return false;
  }
}

// ---- Personal access tokens (remote MCP) ---------------------------------
export const TOKEN_SCOPES = ['read', 'capture'];

export class TokenStore {
  constructor() { this.byHash = new Map(); this.byId = new Map(); }
  create({ userId, vaultId, scopes = ['read'], label = '', expiresAt = null, ttlSec = null } = {}) {
    if (!userId) throw coded('user_required', 'Token needs a userId.');
    const clean = [...new Set([].concat(scopes))].filter((s) => TOKEN_SCOPES.includes(s));
    if (!clean.length) throw coded('invalid_scope', `Scopes must be among: ${TOKEN_SCOPES.join(', ')}.`);
    const token = 'ob_' + randomBytes(32).toString('base64url');
    let expiry = null;
    if (expiresAt != null) {
      const t = expiresAt instanceof Date ? expiresAt.getTime()
        : typeof expiresAt === 'number' ? (expiresAt < 1e12 ? expiresAt * 1000 : expiresAt)
        : Date.parse(expiresAt);
      if (!Number.isFinite(t)) throw coded('invalid_expiry', 'expiresAt is not a valid date/time.');
      expiry = new Date(t).toISOString();
    } else if (ttlSec != null) {
      expiry = new Date(Date.now() + Number(ttlSec) * 1000).toISOString();
    }
    const row = {
      id: 'tok_' + randomBytes(8).toString('hex'),
      userId, vaultId: vaultId ?? null, scopes: clean, label: String(label || ''),
      hash: sha256Hex(token), // hash only — the raw token is shown once, never stored
      createdAt: new Date().toISOString(), lastUsedAt: null, revokedAt: null, expiresAt: expiry,
    };
    this.byHash.set(row.hash, row);
    this.byId.set(row.id, row);
    return { id: row.id, token, scopes: clean, label: row.label, vaultId: row.vaultId, expiresAt: row.expiresAt };
  }
  verify(token, { now = Date.now() } = {}) {
    if (!token || typeof token !== 'string') return null;
    const row = this.byHash.get(sha256Hex(token));
    if (!row || row.revokedAt) return null;
    const nowMs = now instanceof Date ? now.getTime() : Number(now);
    if (row.expiresAt && Date.parse(row.expiresAt) <= nowMs) return null; // expired
    row.lastUsedAt = new Date().toISOString();
    return { id: row.id, userId: row.userId, vaultId: row.vaultId, scopes: [...row.scopes], lastUsedAt: row.lastUsedAt, expiresAt: row.expiresAt ?? null };
  }
  revoke(id) {
    const row = this.byId.get(id);
    if (!row) return false;
    row.revokedAt = new Date().toISOString();
    return true;
  }
  list(userId) {
    return [...this.byId.values()]
      .filter((r) => r.userId === userId)
      .map(({ hash, ...rest }) => ({ ...rest, scopes: [...rest.scopes] }));
  }
}

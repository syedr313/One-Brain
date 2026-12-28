// Google sign-in via Supabase Auth.
// Flow: GET /auth/google -> Supabase /auth/v1/authorize?provider=google
// (PKCE) -> Google -> Supabase -> /auth/google/callback?code=... ->
// exchange at /auth/v1/token?grant_type=pkce -> verify the Supabase JWT
// against the project JWKS (RS256/ES256) -> One Brain session cookie.
// HS256 is accepted only when SUPABASE_JWT_SECRET is explicitly configured
// (legacy projects); asymmetric JWKS is the default path.
import { createVerify, createPublicKey, createHmac, timingSafeEqual } from 'node:crypto';

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }
const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export function supabaseGoogleAuthorizeUrl({ supabaseUrl, redirectTo, challenge } = {}) {
  if (!supabaseUrl) throw coded('supabase_not_configured', 'SUPABASE_URL is not configured.');
  const u = new URL(`${String(supabaseUrl).replace(/\/$/, '')}/auth/v1/authorize`);
  u.searchParams.set('provider', 'google');
  if (redirectTo) u.searchParams.set('redirect_to', redirectTo);
  if (challenge) {
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 's256');
  }
  return u.toString();
}

export async function exchangeSupabaseCode({ fetchFn = fetch, supabaseUrl, anonKey, code, verifier } = {}) {
  if (!supabaseUrl || !anonKey) throw coded('supabase_not_configured', 'Supabase Auth is not configured.');
  if (!code) throw coded('oauth_code_missing', 'No Supabase auth code supplied.');
  const res = await fetchFn(`${String(supabaseUrl).replace(/\/$/, '')}/auth/v1/token?grant_type=pkce`, {
    method: 'POST',
    headers: { apikey: anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ auth_code: code, code_verifier: verifier }),
  });
  let json = null;
  try { json = await res.json(); } catch { /* below */ }
  if (!res.ok || !json?.access_token)
    throw coded('oauth_exchange_failed', `Supabase code exchange failed (HTTP ${res.status})${json?.error_description ? `: ${json.error_description}` : ''}.`);
  return json;
}

export async function fetchJwks({ fetchFn = fetch, supabaseUrl } = {}) {
  const res = await fetchFn(`${String(supabaseUrl).replace(/\/$/, '')}/auth/v1/.well-known/jwks.json`);
  let json = null;
  try { json = await res.json(); } catch { /* below */ }
  if (!res.ok || !Array.isArray(json?.keys))
    throw coded('jwks_failed', `Could not fetch Supabase JWKS (HTTP ${res.status}).`);
  return json.keys;
}

export async function verifySupabaseJwt(token, { fetchFn = fetch, supabaseUrl, jwtSecret, jwks, nowSec } = {}) {
  if (!token || typeof token !== 'string') throw coded('invalid_jwt', 'No JWT supplied.');
  const parts = token.split('.');
  if (parts.length !== 3) throw coded('invalid_jwt', 'Malformed JWT.');
  let header, claims;
  try { header = b64json(parts[0]); claims = b64json(parts[1]); }
  catch { throw coded('invalid_jwt', 'Malformed JWT.'); }
  const signed = `${parts[0]}.${parts[1]}`;
  const signature = Buffer.from(parts[2], 'base64url');
  let valid = false;
  if (header.alg === 'HS256') {
    if (!jwtSecret) throw coded('invalid_jwt', 'HS256 JWT but no SUPABASE_JWT_SECRET configured.');
    const expected = createHmac('sha256', String(jwtSecret)).update(signed).digest();
    valid = expected.length === signature.length && timingSafeEqual(expected, signature);
  } else if (['RS256', 'ES256'].includes(header.alg)) {
    const keys = jwks || await fetchJwks({ fetchFn, supabaseUrl });
    if (!header.kid) throw coded('invalid_jwt', 'JWT has no kid; refusing to guess a JWKS key.');
    const jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) throw coded('invalid_jwt', 'No matching JWKS key.');
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const verifier = createVerify('SHA256');
    verifier.update(signed);
    valid = header.alg === 'ES256'
      ? verifier.verify({ key, dsaEncoding: 'ieee-p1363' }, signature)
      : verifier.verify(key, signature);
  } else {
    throw coded('invalid_jwt', `Unsupported JWT alg: ${header.alg}`);
  }
  if (!valid) throw coded('invalid_jwt', 'JWT signature verification failed.');
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= now)
    throw coded('jwt_expired', 'Supabase JWT is expired.');
  if (supabaseUrl) {
    const expectedIss = `${String(supabaseUrl).replace(/\/$/, '')}/auth/v1`;
    if (claims.iss !== expectedIss) throw coded('invalid_jwt', 'JWT issuer does not match this Supabase project.');
  }
  if (typeof claims.nbf === 'number' && claims.nbf > now + 60)
    throw coded('invalid_jwt', 'JWT is not yet valid (nbf).');
  // Audience is REQUIRED when a Supabase project is configured: a token
  // minted for another audience (e.g. anon/service) must never sign in.
  if (supabaseUrl) {
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.includes('authenticated'))
      throw coded('invalid_jwt', 'JWT audience is not authenticated.');
  } else if (claims.aud && claims.aud !== 'authenticated') {
    throw coded('invalid_jwt', 'JWT audience is not authenticated.');
  }
  if (!claims.sub) throw coded('invalid_jwt', 'JWT has no subject.');
  return claims;
}

export function userFromSupabaseClaims(claims = {}) {
  return {
    id: String(claims.sub),
    email: claims.email || null,
    name: claims.user_metadata?.full_name || claims.user_metadata?.name || claims.email || null,
    login: null,
    provider: claims.app_metadata?.provider || 'google',
    // ONLY the top-level claim: user_metadata is user-editable and must
    // never prove a verified email (staff-by-email depends on this).
    emailVerified: claims.email_verified === true,
  };
}

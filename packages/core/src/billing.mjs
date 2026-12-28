// Billing: plans, usage metering, webhook signature + idempotent event
// application, entitlements with grace period, checkout adapter.
// Rule: limits gate NEW processing only — existing data is never locked,
// hidden or deleted because a plan lapsed.
import { createHmac, timingSafeEqual } from 'node:crypto';

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }

export const PLANS = {
  free: { price: 0, itemsPerMonth: 20, mediaMinutes: 30, projects: 3 },
  plus: { price: 4, itemsPerMonth: 120, mediaMinutes: 300, projects: Infinity },
  pro: { price: 9, itemsPerMonth: 400, mediaMinutes: 1200, projects: Infinity },
};

const LIMIT_FIELD = { item: 'itemsPerMonth', items: 'itemsPerMonth', media: 'mediaMinutes', mediaMinutes: 'mediaMinutes', project: 'projects', projects: 'projects' };

export class UsageMeter {
  constructor({ nowFn = () => new Date() } = {}) { this.events = []; this.nowFn = nowFn; }
  record(userId, { kind = 'item', units = 1, costUsd = null, at } = {}) {
    const row = { userId, kind, units, costUsd, at: at || this.nowFn().toISOString() };
    this.events.push(row);
    return row;
  }
  /**
   * Calendar-month window (UTC, H6b): with no periodStartISO the window is
   * the current UTC month; an explicit periodStartISO opens a one-calendar-
   * month window from that instant. `now` (Date | ISO) injects the clock.
   * Events outside [periodStart, periodStart + 1 month) never count.
   */
  summary(userId, periodStartISO, now) {
    const periodStart = periodStartISO || monthStartISO(now ? new Date(now) : this.nowFn());
    const periodEnd = addMonthISO(periodStart);
    const rows = this.events.filter((e) => e.userId === userId
      && e.at >= periodStart && e.at < periodEnd);
    const byKind = {};
    let units = 0, costUsd = 0;
    for (const r of rows) {
      units += r.units; costUsd += r.costUsd || 0;
      byKind[r.kind] = (byKind[r.kind] || 0) + r.units;
    }
    return { userId, periodStart, periodEnd, events: rows.length, units, costUsd, byKind };
  }
  /** Gates new processing only; never locks existing data. */
  checkLimit(userId, plan = 'free', kind = 'item', units = 1, periodStartISO, now) {
    const p = PLANS[plan] || PLANS.free;
    const field = LIMIT_FIELD[kind] || 'itemsPerMonth';
    const limit = p[field];
    const periodStart = periodStartISO || monthStartISO(now ? new Date(now) : this.nowFn());
    const periodEnd = addMonthISO(periodStart);
    const used = this.events
      .filter((e) => e.userId === userId && e.at >= periodStart && e.at < periodEnd
        && (LIMIT_FIELD[e.kind] || 'itemsPerMonth') === field)
      .reduce((a, e) => a + e.units, 0);
    return { ok: used + units <= limit, used, limit, plan, kind, periodStart, periodEnd };
  }
}
/** First instant of the UTC calendar month containing `now`, as ISO. */
export function monthStartISO(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
}
function addMonthISO(iso) {
  const d = new Date(iso);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
    d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds())).toISOString();
}

export function verifyBillingSignature({ secret, payload, signature } = {}) {
  if (!secret || !signature) return false;
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''));
  const hex = createHmac('sha256', String(secret)).update(body).digest('hex');
  const given = String(signature).trim().replace(/^sha256=/, '');
  const a = Buffer.from(hex), b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}


// ---- Provider webhook verification -----------------------------------------
function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return null;
}
function payloadBuffer(payload) {
  return Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''));
}
function safeEqual(a, b) {
  const x = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const y = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
function timestampFresh(tsSec, nowSec, toleranceSec) {
  if (!Number.isFinite(tsSec)) return false;
  const now = nowSec ?? Math.floor(Date.now() / 1000);
  return Math.abs(now - tsSec) <= toleranceSec;
}

/**
 * Dodo Payments uses Standard Webhooks: headers webhook-id,
 * webhook-timestamp, webhook-signature ("v1,<base64>" entries, space
 * separated). Signed content is `${id}.${timestamp}.${payload}`; the secret
 * is `whsec_<base64>` and the base64 part is the HMAC-SHA256 key.
 */
export function verifyDodoWebhook({ secret, payload, headers, nowSec, toleranceSec = 300 } = {}) {
  if (!secret) return false;
  const id = headerValue(headers, 'webhook-id');
  const timestamp = headerValue(headers, 'webhook-timestamp');
  const signature = headerValue(headers, 'webhook-signature');
  if (!id || !timestamp || !signature) return false;
  if (!timestampFresh(Number(timestamp), nowSec, toleranceSec)) return false;
  const key = String(secret).startsWith('whsec_')
    ? Buffer.from(String(secret).slice('whsec_'.length), 'base64')
    : Buffer.from(String(secret));
  const signed = Buffer.concat([
    Buffer.from(`${id}.${timestamp}.`), payloadBuffer(payload),
  ]);
  const expected = createHmac('sha256', key).update(signed).digest(); // raw bytes
  for (const entry of String(signature).trim().split(/\s+/)) {
    const [version, sig] = entry.split(',', 2);
    if (version !== 'v1' || !sig) continue;
    let given;
    try { given = Buffer.from(sig, 'base64'); } catch { continue; }
    if (safeEqual(expected, given)) return true;
  }
  return false;
}

/**
 * Paddle: `Paddle-Signature: ts=<unix>;h1=<hex hmac>` where h1 is
 * HMAC-SHA256(secret, `${ts}:${payload}`) hex-encoded.
 */
export function verifyPaddleWebhook({ secret, payload, signatureHeader, signature, headers, nowSec, toleranceSec = 300 } = {}) {
  if (!secret) return false;
  const header = signatureHeader || signature || headerValue(headers, 'paddle-signature');
  if (!header) return false;
  const parts = {};
  for (const piece of String(header).split(';')) {
    const i = piece.indexOf('=');
    if (i > 0) parts[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  if (!parts.ts || !parts.h1) return false;
  if (!timestampFresh(Number(parts.ts), nowSec, toleranceSec)) return false;
  const signed = Buffer.concat([Buffer.from(`${parts.ts}:`), payloadBuffer(payload)]);
  const expected = createHmac('sha256', String(secret)).update(signed).digest('hex');
  return safeEqual(expected, parts.h1.toLowerCase());
}

const DAY = 24 * 60 * 60 * 1000;

export class BillingStore {
  constructor() { this.seen = new Set(); this.users = new Map(); }
  #row(userId) {
    if (!this.users.has(userId)) {
      this.users.set(userId, { userId, plan: 'free', status: 'free', graceUntil: null, periodEnd: null, cancelAt: null, lastEventAt: null });
    }
    return this.users.get(userId);
  }
  /**
   * Idempotent by event id. Event shape (normalised by the API layer from
   * Dodo/Paddle webhooks): {id, type, userId, plan?, at?, periodEnd?}
   * types: subscription.active | subscription.renewed | payment.failed |
   *        subscription.cancelled | refund
   */
  applyEvent(event = {}) {
    if (!event.id) throw coded('event_id_required', 'Billing event needs an id for idempotency.');
    if (this.seen.has(event.id)) return { applied: false, duplicate: true };
    if (!event.userId) throw coded('user_required', 'Billing event needs a userId.');
    this.seen.add(event.id);
    const row = this.#row(event.userId);
    const occurredRaw = event.occurredAt ?? event.at ?? null;
    const at = occurredRaw ? new Date(occurredRaw) : new Date();
    // Ordering: webhooks can arrive out of order. An event older than the
    // last one applied for this user must not rewind their entitlement
    // (same-id replays are already handled as duplicates above; equal
    // timestamps still apply, in arrival order).
    if (row.lastEventAt && Number.isFinite(at.getTime())
        && at.getTime() < Date.parse(row.lastEventAt)) {
      return { applied: false, duplicate: false, stale: true, ignored: 'stale_event', lastEventAt: row.lastEventAt };
    }
    switch (event.type) {
      case 'subscription.active':
      case 'subscription.renewed':
        row.plan = PLANS[event.plan] ? event.plan : row.plan === 'free' ? 'plus' : row.plan;
        row.status = 'active'; row.graceUntil = null; row.cancelAt = null;
        row.periodEnd = event.periodEnd || row.periodEnd;
        break;
      case 'payment.failed':
        // 7-day grace on the current plan, then free. Data stays readable.
        row.status = 'grace';
        row.graceUntil = new Date(at.getTime() + 7 * DAY).toISOString();
        break;
      case 'subscription.cancelled':
        row.status = 'cancelled';
        row.cancelAt = event.periodEnd || event.cancelAt || at.toISOString();
        row.periodEnd = row.cancelAt;
        break;
      case 'refund':
        row.plan = 'free'; row.status = 'free'; row.graceUntil = null; row.cancelAt = null;
        break;
      default:
        return { applied: false, duplicate: false, ignored: event.type };
    }
    if (Number.isFinite(at.getTime())) row.lastEventAt = at.toISOString();
    return { applied: true, duplicate: false, entitlement: this.entitlement(event.userId, at) };
  }
  entitlement(userId, now = new Date()) {
    const row = this.users.get(userId);
    if (!row) return { plan: 'free', status: 'free', graceUntil: null, lastEventAt: null };
    const t = (now instanceof Date ? now : new Date(now)).getTime();
    if (row.status === 'grace' && row.graceUntil && t > Date.parse(row.graceUntil)) {
      return { plan: 'free', status: 'free', graceUntil: row.graceUntil, lastEventAt: row.lastEventAt ?? null };
    }
    if (row.status === 'cancelled' && row.cancelAt && t >= Date.parse(row.cancelAt)) {
      return { plan: 'free', status: 'free', graceUntil: null, lastEventAt: row.lastEventAt ?? null };
    }
    return { plan: row.plan, status: row.status, graceUntil: row.graceUntil ?? null, lastEventAt: row.lastEventAt ?? null };
  }
}

/**
 * Checkout adapter (Merchant-of-Record). Env-shaped: the API layer passes the
 * provider key + plan/product ids from env; without a key this throws
 * 'billing_not_configured' rather than pretending checkout exists.
 */
export async function createCheckout({
  fetchFn = fetch, provider = 'dodo', apiKey, plan, userId, successUrl, productId,
} = {}) {
  if (!apiKey) throw coded('billing_not_configured', 'Billing is not configured (no provider API key).');
  if (!PLANS[plan] || plan === 'free') throw coded('invalid_plan', `Checkout needs a paid plan, got: ${plan}`);
  const endpoints = {
    dodo: 'https://live.dodopayments.com/subscriptions',
    paddle: 'https://api.paddle.com/transactions',
  };
  if (!endpoints[provider]) throw coded('invalid_provider', `Unknown billing provider: ${provider}`);
  const body = provider === 'dodo'
    ? {
        product_cart: [{ product_id: productId || plan, quantity: 1 }],
        customer: { metadata: { user_id: userId } },
        metadata: { user_id: userId, plan },
        return_url: successUrl,
      }
    : {
        items: [{ price_id: productId || plan, quantity: 1 }],
        custom_data: { user_id: userId, plan },
        checkout: successUrl ? { url: successUrl } : undefined,
      };
  const res = await fetchFn(endpoints[provider], {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* below */ }
  const url = json?.payment_link || json?.checkout_url || json?.url
    || json?.data?.checkout?.url || json?.data?.payment_link;
  if (!res.ok || !url) {
    throw coded('checkout_failed',
      `Could not create checkout (HTTP ${res.status})${json?.message ? `: ${json.message}` : ''}.`);
  }
  return { url, provider, plan };
}

// Observability: structured JSON logs with secret/content stripping,
// in-memory metrics, an audit log (who did what — never content), and the
// operator pause switch for ingestion.
import { randomBytes } from 'node:crypto';
import { redactSecrets } from './redact.mjs';

const SENSITIVE_KEY = /token|secret|password|passwd|authorization|cookie|api[_-]?key|private[_-]?key|body|content|transcript|note/i;

function scrub(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') return redactSecrets(value).text.slice(0, 500);
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrub(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(k)) continue; // stripped, not masked — absent entirely
      out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function newRequestId() { return 'req_' + randomBytes(8).toString('hex'); }

export function createLogger({ sink } = {}) {
  const write = typeof sink === 'function' ? sink
    : sink && typeof sink.write === 'function' ? (line) => sink.write(line + '\n')
    : (line) => console.log(line);
  function log(level, event, fields = {}) {
    const row = {
      ts: new Date().toISOString(), level: String(level || 'info'),
      event: String(event || 'event'), ...scrub(fields || {}),
    };
    write(JSON.stringify(row));
    return row;
  }
  log.info = (event, fields) => log('info', event, fields);
  log.warn = (event, fields) => log('warn', event, fields);
  log.error = (event, fields) => log('error', event, fields);
  return log;
}

export class Metrics {
  constructor() { this.counters = new Map(); this.observations = new Map(); }
  #key(name, labels) {
    const l = labels && Object.keys(labels).length
      ? '{' + Object.entries(labels).sort().map(([k, v]) => `${k}=${v}`).join(',') + '}'
      : '';
    return `${name}${l}`;
  }
  inc(name, labels, by = 1) {
    // Tolerate inc(name, by) as well as inc(name, labels, by).
    if (typeof labels === 'number') { by = labels; labels = null; }
    const k = this.#key(name, labels);
    this.counters.set(k, (this.counters.get(k) || 0) + by);
    return this.counters.get(k);
  }
  observe(name, value) {
    if (!this.observations.has(name)) this.observations.set(name, []);
    const arr = this.observations.get(name);
    arr.push(Number(value));
    if (arr.length > 1000) arr.splice(0, arr.length - 1000);
  }
  snapshot() {
    const counters = Object.fromEntries(this.counters);
    const observations = {};
    for (const [name, arr] of this.observations) {
      const sorted = [...arr].sort((a, b) => a - b);
      observations[name] = {
        count: arr.length,
        sum: arr.reduce((a, x) => a + x, 0),
        avg: arr.length ? arr.reduce((a, x) => a + x, 0) / arr.length : 0,
        p95: arr.length ? sorted[Math.min(arr.length - 1, Math.floor(arr.length * 0.95))] : 0,
        max: arr.length ? sorted[arr.length - 1] : 0,
      };
    }
    return { counters, observations };
  }
}

export class AuditLog {
  constructor({ max = 10000 } = {}) { this.max = max; this.rows = []; }
  record({ actor, action, target, at } = {}) {
    // Only who/what/which-id — content fields are dropped by construction.
    const row = {
      actor: String(actor ?? 'system'), action: String(action ?? ''),
      target: target == null ? null : String(target),
      at: at || new Date().toISOString(),
    };
    this.rows.push(row);
    if (this.rows.length > this.max) this.rows.splice(0, this.rows.length - this.max);
    return row;
  }
  list(limit = 100) { return this.rows.slice(-Math.max(0, limit)).reverse(); }
}

export class PauseSwitch {
  constructor(paused = false) { this.paused = !!paused; this.reason = null; }
  pause(reason = 'operator pause') { this.paused = true; this.reason = String(reason); }
  resume() { this.paused = false; this.reason = null; }
  isPaused() { return this.paused; }
}

/** Env kill-switch wins: ONE_BRAIN_PAUSE_INGESTION=1 pauses regardless. */
export function ingestionPaused(env = {}, switchObj = null) {
  if (String(env?.ONE_BRAIN_PAUSE_INGESTION ?? '') === '1') return true;
  if (switchObj && typeof switchObj.isPaused === 'function') return switchObj.isPaused();
  return !!switchObj;
}

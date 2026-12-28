// Per-request pending-write isolation. Writes tracked inside a request
// context are awaited only by that request's flush — a slow/failing write
// for tenant A never blocks or poisons tenant B's response.
// AsyncLocalStorage: Node + Cloudflare Workers (nodejs_compat).
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

export function runWithRequestContext(fn) {
  return als.run({ writes: new Set() }, fn);
}
export function currentRequestContext() {
  return als.getStore() || null;
}
/** Track a write promise in the current request (if any). Critical writes
 * surface on flush; best-effort (audit) writes never fail the request. */
export function trackRequestWrite(promise, { critical = true } = {}) {
  const ctx = als.getStore();
  if (!ctx || !promise || typeof promise.then !== 'function') return promise;
  const entry = { promise: Promise.resolve(promise), critical };
  // Prevent unhandled rejection before flush attaches.
  entry.promise.catch(() => {});
  ctx.writes.add(entry);
  return promise;
}
/** Await this request's critical writes; throw first failure (coded). */
export async function flushRequestWrites() {
  const ctx = als.getStore();
  if (!ctx) return { flushed: 0, context: false };
  let flushed = 0;
  // Writes may enqueue more writes while flushing: loop until drained.
  while (ctx.writes.size) {
    const entries = [...ctx.writes];
    ctx.writes.clear();
    const results = await Promise.allSettled(entries.map(e => e.promise));
    flushed += entries.length;
    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected' && entries[i].critical) {
        const cause = results[i].reason;
        throw Object.assign(
          new Error(`Durable write failed: ${cause?.message || cause || 'unknown'}`),
          { code: 'persistence_failed', causeCode: cause?.code || null });
      }
    }
  }
  return { flushed, context: true };
}

// Multi-tenancy seam: identity -> user-scoped store. Every tenant's items,
// projects and decisions live behind storeForUser(); there is no shared
// store a request can reach without a userId. Local file vaults are
// LOCAL-DEV ONLY (per-user directories under the vault root; the default
// `local` user keeps the root so CLI/existing vaults keep working).
// Production uses the Supabase durable backend (durable.mjs).
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeItem, itemPath, slugify } from './vault.mjs';
import { searchItems } from './rank.mjs';
import { compileContextPack } from './context.mjs';
import { VaultStore } from './store.mjs';

export function sanitizeUserId(id) {
  const s = String(id ?? '').trim().slice(0, 128);
  if (!s || /[\0-\x1f/\\]/.test(s) || s === '.' || s === '..') return null;
  return s;
}
export function vaultIdForUser(userId) {
  return userId === 'local' ? 'local' : `user:${userId}`;
}
export function userDirName(userId) {
  // Filesystem-safe AND collision-proof: hash suffix distinguishes ids
  // that sanitise to the same string ('a/b' vs 'a_b'). Local-dev dirs
  // created before this suffix are orphaned (labelled local-dev only).
  const raw = String(userId);
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'user';
  return `${safe}-${createHash('sha256').update(raw).digest('hex').slice(0, 12)}`;
}

// In-memory tenant store for non-file bases (tests / ephemeral hosts).
// In production the Worker uses DurableTenantStore instead — this class is
// never authoritative there.
export class MemoryTenantStore {
  constructor(userId = 'local') { this.userId = userId; this.items = new Map(); this.feedbackRows = []; }
  list() { return [...this.items.values()].sort((a, b) => String(b.captured_at || '').localeCompare(String(a.captured_at || ''))); }
  get(id) { return this.items.get(id) || null; }
  save(input) {
    const item = normalizeItem(input);
    if (item.source_ref) {
      const existing = this.list().find(i => i.source_ref === item.source_ref);
      if (existing) return { ...existing, deduped: true };
    }
    if (item.kind === 'project') {
      const dup = this.list().find(i => i.kind === 'project' && slugify(i.title) === slugify(item.title));
      if (dup && dup.id !== item.id) throw Object.assign(new Error(`duplicate_project: ${slugify(item.title)} already exists`), { code: 'duplicate_project' });
    }
    if (item.supersedes) {
      const old = this.get(item.supersedes);
      if (!old) throw Object.assign(new Error(`supersedes_not_found: ${item.supersedes}`), { code: 'supersedes_not_found' });
      old.superseded_by = item.id; old.updated_at = new Date().toISOString();
    }
    const saved = { ...item, path: itemPath(item) };
    this.items.set(saved.id, saved);
    return saved;
  }
  upsert(input) { return this.save(input); }
  delete(id) { return this.items.delete(id); }
  deleteByPath(path) {
    const item = this.list().find(i => i.path === path);
    return item ? this.items.delete(item.id) : false;
  }
  linkToProject(id, project) {
    const item = this.get(id); if (!item) return null;
    item.projects = [...new Set([...(item.projects || []), slugify(project)])];
    item.updated_at = new Date().toISOString();
    return item;
  }
  projects() {
    const map = new Map();
    for (const i of this.list()) {
      for (const p of i.projects || []) {
        if (!map.has(p)) map.set(p, { slug: p, items: 0, decisions: 0, lastActivity: null });
        const r = map.get(p); r.items++;
        if (i.kind === 'decision' && !i.superseded_by) r.decisions++;
        if (!r.lastActivity || i.captured_at > r.lastActivity) r.lastActivity = i.captured_at;
      }
      if (i.kind === 'project') {
        const s = slugify(i.title);
        if (!map.has(s)) map.set(s, { slug: s, items: 0, decisions: 0, lastActivity: i.captured_at });
        map.get(s).goal = i.body;
      }
    }
    return [...map.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }
  search(query, opts = {}) { return searchItems(this.list(), query, { ...opts, project: opts.project ? slugify(opts.project) : null }); }
  context(opts = {}) { return compileContextPack(this.list(), { ...opts, project: opts.project ? slugify(opts.project) : null }); }
  feedback({ itemId, useful, note = '' }) {
    const row = { at: new Date().toISOString(), itemId: String(itemId || ''), useful: !!useful, note: String(note).slice(0, 500) };
    this.feedbackRows.push(row); return row;
  }
  status() {
    const items = this.list();
    return {
      items: items.length, projects: this.projects().length,
      inbox: items.filter(i => i.status === 'inbox' || i.status === 'needs_input').length,
      decisions: items.filter(i => i.kind === 'decision' && !i.superseded_by).length,
    };
  }
}

// Resolve the store for one tenant. `cache` is a Map owned by the handler.
// - base with .root (VaultStore): local-dev per-user directory.
// - base with .forUser(userId) (durable): delegate.
// - otherwise: per-user MemoryTenantStore; `local` keeps the base itself.
export function storeForUser(base, userId, cache = new Map()) {
  const uid = sanitizeUserId(userId) || 'local';
  if (cache.has(uid)) return cache.get(uid);
  let store;
  if (base && typeof base.forUser === 'function') store = base.forUser(uid);
  else if (uid === 'local') store = base;
  else if (base && base.root) store = new VaultStore(join(base.root, 'users', userDirName(uid)));
  else store = new MemoryTenantStore(uid);
  cache.set(uid, store);
  return store;
}

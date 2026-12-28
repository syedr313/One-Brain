// Durable multi-tenant backend over Supabase PostgREST.
// Authoritative state lives in Postgres, never in process memory: the
// per-user store facade below is a cache reloaded from Supabase on every
// request (ready()) and every write is awaited before the response
// (flush()). Service key is server-side only and bypasses RLS, so tenant
// isolation lives HERE: every query filters by user_id (the two exceptions
// are token lookup by sha256 hash and vault-mapping lookup by repo /
// installation for webhooks, both returning the owning userId).
import { randomBytes, createHash } from 'node:crypto';
import { normalizeItem, itemPath, slugify } from './vault.mjs';
import { searchItems } from './rank.mjs';
import { compileContextPack } from './context.mjs';
import { redactSecrets } from './redact.mjs';
import { trackRequestWrite } from './request-context.mjs';

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }
const sha256Hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const newRecordId = (prefix) => `${prefix}_${randomBytes(10).toString('hex')}`;

export function isProductionEnv(env = {}) {
  return env.ONE_BRAIN_ENV === 'production' || env.NODE_ENV === 'production';
}
export function createDurableBackend(env = {}, fetchFn = fetch) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  // Auth/production deployments fail closed on unstamped tenant writes
  // (requireAccountGeneration); explicit local-dev (no auth, not
  // production) keeps the unstamped dev path. The handler also turns
  // strict mode on for an injected backend in auth/production mode.
  const github = !!((env.GITHUB_OAUTH_CLIENT_ID || env.GITHUB_CLIENT_ID)
    && (env.GITHUB_OAUTH_CLIENT_SECRET || env.GITHUB_CLIENT_SECRET) && env.SESSION_SECRET);
  const google = !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SESSION_SECRET);
  return new SupabaseTenantBackend({
    url: env.SUPABASE_URL, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY, fetchFn,
    requireAccountGeneration: isProductionEnv(env) || github || google,
  });
}

export class SupabaseTenantBackend {
  constructor({ url, serviceKey, fetchFn = fetch, accountCacheMs = 1000, requireAccountGeneration = false } = {}) {
    if (!url || !serviceKey) throw coded('supabase_not_configured', 'Supabase url/serviceKey not configured.');
    this.base = String(url).replace(/\/$/, '');
    this.serviceKey = serviceKey;
    this.fetchFn = fetchFn;
    // Pending writes tagged by owning user so an out-of-request flush can
    // await only its own tenant's writes (never another tenant's).
    this.pending = new Map(); // promise -> {userId, critical}
    this._lastOutboxMs = 0;
    // Account-deletion tombstone, two layers:
    // - Durable (authoritative, cross-isolate): the app_users row is
    //   RETAINED as a tombstone (deleted_at set, generation kept, email/
    //   provider PII cleared) written BEFORE the sweep. Re-registration
    //   (upsertUser on login) increments generation and clears deleted_at.
    //   Every durable write/job completion checks deleted_at + expected
    //   generation against app_users at write time (briefly cached
    //   pre-check, fresh post-write verify with compensating rollback, so
    //   a write whose request was gated in flight across the sweep in
    //   another isolate cannot resurrect rows).
    // - Local (per process): uid marked BEFORE the sweep, pending tagged
    //   writes awaited so they land and are swept, new writes refused/
    //   skipped synchronously. Retained after the sweep (deletedUsers:
    //   uid -> generation at deletion) until re-registration clears it —
    //   or a recheck finds a fresh account (generation changed) created
    //   in another isolate (refreshDeletedTombstone).
    this.deletingUsers = new Set();
    this.deletedUsers = new Map(); // uid -> generation at deletion (or null)
    this.accountCache = new Map(); // uid -> {state, at}
    this.accountCacheMs = accountCacheMs;
    // Strict (auth/production): tenant writes must carry the account
    // generation they belong to and the account row must exist — an
    // unstamped (generation=null) or unknown/absent-account write fails
    // closed instead of landing in whatever generation is current when
    // it completes. Explicit exemptions only: billing webhooks, audit
    // rows, token revoke, and system/anonymized rows (opts.exempt).
    // Local-dev leaves this off; the baseline post-write verify in
    // #guarded still stops a gated unstamped write resurrecting across
    // delete + re-register there.
    this.requireAccountGeneration = !!requireAccountGeneration;
  }
  track(promise, opts = {}) {
    const tracked = Promise.resolve(promise);
    this.pending.set(tracked, {
      userId: opts.userId != null ? String(opts.userId) : null,
      critical: opts.critical !== false,
    });
    tracked.then(() => this.pending.delete(tracked), () => this.pending.delete(tracked));
    // Per-request isolation: the owning request flushes only its writes.
    trackRequestWrite(promise, opts);
    return promise;
  }
  isAccountDeleting(userId) {
    const uid = String(userId ?? '');
    return this.deletingUsers.has(uid) || this.deletedUsers.has(uid);
  }
  isAccountDeletedLocally(userId) { return this.deletedUsers.has(String(userId ?? '')); }
  deletedGeneration(userId) { return this.deletedUsers.get(String(userId ?? '')) ?? null; }
  beginAccountDeletion(userId) {
    const uid = this.#uid(userId);
    this.deletingUsers.add(uid);
    this.accountCache.delete(uid);
  }
  cancelAccountDeletion(userId) { this.deletingUsers.delete(String(userId ?? '')); }
  clearDeletedTombstone(userId) { this.deletedUsers.delete(String(userId ?? '')); }
  invalidateAccountCache(userId) { this.accountCache.delete(String(userId ?? '')); }
  // Durable account state from app_users: {exists, deleted, deletedAt,
  // generation, user}. Cached briefly (accountCacheMs) unless fresh;
  // delete/upsert in this process invalidate/update the cache, and the
  // post-write verify always reads fresh, so a stale cache can delay a
  // refusal but can never let a resurrecting row survive.
  async accountState(userId, { fresh = false } = {}) {
    const uid = this.#uid(userId);
    const hit = this.accountCache.get(uid);
    if (!fresh && hit && Date.now() - hit.at < this.accountCacheMs) return hit.state;
    const row = await this.#get('app_users', uid, uid);
    const data = row?.data ?? null;
    const deletedAt = row?.deleted_at ?? data?.deletedAt ?? null;
    const state = {
      exists: !!row,
      deleted: !!row && (!!deletedAt || data?.deleted === true),
      deletedAt: deletedAt || null,
      generation: row ? (Number(row.generation ?? data?.generation) || 1) : null,
      user: data,
    };
    this.accountCache.set(uid, { state, at: Date.now() });
    return state;
  }
  // Stale local tombstone recheck: if the DB now holds a FRESH account
  // (re-registered in another isolate, generation changed since our
  // deletion), clear the local tombstone. Returns {cleared, state}.
  async refreshDeletedTombstone(userId) {
    const uid = this.#uid(userId);
    const state = await this.accountState(uid, { fresh: true });
    let cleared = false;
    if (this.deletedUsers.has(uid) && state.exists && !state.deleted
      && (this.deletedUsers.get(uid) == null || state.generation !== this.deletedUsers.get(uid))) {
      this.deletedUsers.delete(uid);
      cleared = true;
    }
    return { cleared, state };
  }
  // Write-time guard against the durable tombstone. expectedGeneration
  // (stamped on queue messages / job completions) must match the current
  // generation: an old pre-deletion job completing after delete +
  // re-register is refused even though a fresh account exists. In strict
  // mode (auth/production) generation=null or an absent account row also
  // fails closed for tenant writes; opts.exempt ('billing' | 'audit' |
  // 'revoke') is the only way an unstamped write may land, and even an
  // exempt write is baseline-checked below. An account-state read
  // failure propagates: unknown state never authorizes a write.
  async #assertDurableWritable(uid, generation = null, { fresh = false, exempt = null } = {}) {
    const state = await this.accountState(uid, { fresh });
    if (state.deleted)
      throw coded('account_deleting', 'Account is deleted; refusing durable writes for it.');
    if (generation != null && (!state.exists || state.generation !== Number(generation)))
      throw coded('account_deleting',
        'Account generation changed (deleted and re-registered); refusing stale-generation writes.');
    if (generation == null && !exempt && this.requireAccountGeneration)
      throw coded('account_deleting', state.exists
        ? 'Unstamped durable write (generation=null) refused in auth/production mode.'
        : 'Account row absent; refusing unstamped durable write in auth/production mode.');
    return state;
  }
  // Guarded write: cached pre-check, issue the write, then FRESH verify
  // against the pre-write baseline. If deletion/re-registration landed
  // while the write request was in flight (cross-isolate gated save) —
  // including an UNSTAMPED write whose pre-check saw generation N and
  // whose completion sees generation N+1, or an account row appearing
  // under a write that started with none — roll the just-written row
  // back so nothing resurrects, then refuse.
  async #guarded(uid, generation, writeFn, rollbackFn, opts = {}) {
    const before = await this.#assertDurableWritable(uid, generation, opts);
    const result = await writeFn();
    try {
      const after = await this.#assertDurableWritable(uid, generation, { ...opts, fresh: true });
      if (before.exists && (!after.exists || after.generation !== before.generation))
        throw coded('account_deleting',
          'Account generation changed while the write was in flight; rolling it back.');
      if (!before.exists && after.exists && !opts.exempt)
        throw coded('account_deleting',
          'Account was registered while the write was in flight; rolling it back.');
    } catch (e) {
      if (rollbackFn) { try { await rollbackFn(); } catch { /* best effort */ } }
      throw e;
    }
    return result;
  }
  assertAccountWritable(userId) {
    if (this.isAccountDeleting(userId))
      throw coded('account_deleting', 'Account is being deleted; refusing new durable writes for it.');
  }
  // Await this uid's already-issued tagged writes (allSettled: a failed
  // concurrent write must not block the sweep; its own request reports it).
  async #awaitPendingForUser(userId) {
    const uid = this.#uid(userId);
    for (;;) {
      const entries = [...this.pending.entries()].filter(([, m]) => m.userId === uid);
      if (!entries.length) return;
      await Promise.allSettled(entries.map(([p]) => p));
    }
  }
  /** Await pending writes; with userId, only that tenant's tagged writes. */
  async flush(userId = null) {
    for (;;) {
      const entries = [...this.pending.entries()]
        .filter(([, meta]) => userId == null || meta.userId === String(userId));
      if (!entries.length) return;
      const results = await Promise.allSettled(entries.map(([p]) => p));
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 'rejected' && entries[i][1].critical) throw results[i].reason;
      }
    }
  }

  async #req(method, path, { body, prefer } = {}) {
    const res = await this.fetchFn(`${this.base}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: this.serviceKey,
        authorization: `Bearer ${this.serviceKey}`,
        'content-type': 'application/json',
        ...(prefer ? { prefer } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* 204 */ }
    if (!res.ok) {
      const err = coded(res.status === 409 ? 'duplicate' : 'supabase_error',
        `Supabase ${method} ${path.split('?')[0]} failed (HTTP ${res.status})${json?.message ? `: ${json.message}` : ''}.`);
      err.status = res.status;
      throw err;
    }
    return json;
  }
  #uid(userId) {
    if (!userId) throw coded('user_required', 'userId is required: every query is tenant-scoped.');
    return String(userId);
  }
  // Generic tenant record helpers. Row: {user_id, record_id, data, ...typed}
  // Every tenant write is guarded against the durable app_users tombstone
  // (deleted_at + expected generation) at write time; opts.skipAccountGuard
  // is only for writing the app_users row itself (login/tombstone).
  #upsert(table, userId, recordId, data, extra = {}, opts = {}) {
    const uid = this.#uid(userId);
    if (!opts.skipAccountGuard) this.assertAccountWritable(uid);
    const write = () => this.#req('POST', `${table}?on_conflict=user_id,record_id`, {
      body: { user_id: uid, record_id: String(recordId), data, updated_at: new Date().toISOString(), ...extra },
      prefer: 'resolution=merge-duplicates,return=representation',
    });
    const p = opts.skipAccountGuard ? write()
      : this.#guarded(uid, opts.generation ?? null, write,
        () => this.#req('DELETE',
          `${table}?user_id=eq.${encodeURIComponent(uid)}&record_id=eq.${encodeURIComponent(recordId)}`,
          { prefer: 'return=representation' }), { exempt: opts.exempt ?? null });
    return this.track(p, { userId: uid });
  }
  #insert(table, row, opts = {}) {
    const uid = opts.userId ?? row?.user_id;
    // Explicit exemption: system/anonymized rows (webhook dedupe, system
    // audit) carry no tenant and are never account-guarded.
    const guarded = uid && uid !== 'system' && !opts.skipAccountGuard;
    if (guarded) this.assertAccountWritable(uid);
    const write = () => this.#req('POST', table, { body: row, prefer: 'return=representation' });
    const p = !guarded ? write()
      : this.#guarded(String(uid), opts.generation ?? row?.data?.generation ?? null, write,
        row?.record_id != null
          ? () => this.#req('DELETE',
            `${table}?user_id=eq.${encodeURIComponent(uid)}&record_id=eq.${encodeURIComponent(row.record_id)}`,
            { prefer: 'return=representation' })
          : null, { exempt: opts.exempt ?? null });
    return this.track(p, opts);
  }
  // Paginate beyond PostgREST's 1000-row cap: loop offset until short page.
  // ORDER IS MANDATORY: offset pagination over an unordered query can skip
  // or repeat rows between pages. (user_id, record_id) is the stable PK /
  // unique key on every tenant table (migration 3).
  async #listAll(path) {
    const sep = path.includes('?') ? '&' : '?';
    const ordered = /[?&]order=/.test(path) ? path : `${path}${sep}order=user_id.asc,record_id.asc`;
    const sep2 = ordered.includes('?') ? '&' : '?';
    const out = [];
    for (let offset = 0; ; offset += 1000) {
      const rows = await this.#req('GET', `${ordered}${sep2}limit=1000&offset=${offset}`);
      const batch = Array.isArray(rows) ? rows : [];
      out.push(...batch);
      if (batch.length < 1000) break;
    }
    return out;
  }
  async #list(table, userId, extraFilter = '') {
    return this.#listAll(
      `${table}?user_id=eq.${encodeURIComponent(this.#uid(userId))}${extraFilter}&select=*`);
  }
  async #get(table, userId, recordId) {
    const rows = await this.#req('GET',
      `${table}?user_id=eq.${encodeURIComponent(this.#uid(userId))}&record_id=eq.${encodeURIComponent(recordId)}&select=*&limit=1`);
    return Array.isArray(rows) ? rows[0] ?? null : null;
  }
  #delete(table, userId, recordId) {
    // Row deletes for a deleting/deleted uid are moot: the sweep removes
    // every row, and a late ack/delete must not recreate or throw.
    if (this.isAccountDeleting(userId)) return Promise.resolve([]);
    return this.track(this.#req('DELETE',
      `${table}?user_id=eq.${encodeURIComponent(this.#uid(userId))}&record_id=eq.${encodeURIComponent(recordId)}`,
      { prefer: 'return=representation' }), { userId: this.#uid(userId) });
  }

  // ---- users / vault mapping ----
  // Login / re-registration. Fresh account: generation 1. Login to a live
  // account: generation unchanged (queued jobs stay valid). Re-registering
  // after deletion (durable tombstone row present): generation increments
  // and deleted_at clears, so every pre-deletion queue message/job stamped
  // with the old generation is refused. The LOCAL tombstone clears only
  // AFTER the upsert succeeds — a failed upsert leaves writes blocked.
  // Login DURING this process's sweep is refused.
  async upsertUser(user = {}) {
    const id = this.#uid(user.id);
    if (this.deletingUsers.has(id))
      throw coded('account_deleting', 'Account deletion is in progress; sign in again once it finishes.');
    // Conditional write (compare-and-swap on generation + deleted_at) so a
    // login racing a deletion in another isolate cannot resurrect the
    // tombstone at the same generation: if the row changed under us we
    // re-read; a now-deleted account refuses this login (sign in again to
    // re-register at generation+1), a now-fresh account is a plain login.
    let sawDeleted = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const state = await this.accountState(id, { fresh: true });
      if (state.deleted) sawDeleted = true;
      if (!state.exists && sawDeleted && attempt > 0)
        throw coded('account_deleting', 'Account deletion is in progress; sign in again once it finishes.');
      const generation = state.exists && !state.deleted
        ? state.generation
        : (state.exists ? state.generation : (this.deletedUsers.get(id) ?? 0)) + 1;
      const registeredAt = state.exists && !state.deleted
        ? (state.user?.registeredAt || null) : new Date().toISOString();
      const { deleted: _d, deletedAt: _da, generation: _g, ...clean } = user;
      const data = { ...clean, id, generation, deletedAt: null, registeredAt };
      const body = {
        user_id: id, record_id: id, data,
        email: user.email || null, provider: user.provider || null,
        generation, deleted_at: null, updated_at: new Date().toISOString(),
      };
      let written = false;
      if (!state.exists) {
        try {
          await this.#req('POST', 'app_users', { body, prefer: 'return=representation' });
          written = true;
        } catch (e) {
          if (e.code !== 'duplicate' && e.status !== 409) throw e;
          // Row appeared concurrently: loop and CAS against it.
        }
      } else {
        const cond = state.deleted
          ? `generation=eq.${state.generation}&deleted_at=eq.${encodeURIComponent(state.deletedAt)}`
          : `generation=eq.${state.generation}&deleted_at=is.null`;
        const rows = await this.#req('PATCH',
          `app_users?user_id=eq.${encodeURIComponent(id)}&record_id=eq.${encodeURIComponent(id)}&${cond}`,
          { body, prefer: 'return=representation' });
        written = Array.isArray(rows) && rows.length > 0;
        if (!written) {
          const now = await this.accountState(id, { fresh: true });
          if (now.deleted && !state.deleted)
            throw coded('account_deleting', 'Account deletion is in progress; sign in again once it finishes.');
          continue; // concurrent login/re-register: retry against new state
        }
      }
      if (!written) continue;
      this.deletedUsers.delete(id); // only after the upsert succeeded
      this.accountCache.set(id, {
        state: { exists: true, deleted: false, deletedAt: null, generation, user: data },
        at: Date.now(),
      });
      return data;
    }
    throw coded('account_deleting', 'Account state changed during sign-in; sign in again.');
  }
  // Fresh account only: a deleted tombstone reads as no user. The returned
  // user carries `generation` (queue stamping / stale-tombstone recheck).
  async getUser(userId) {
    const state = await this.accountState(userId, { fresh: true });
    if (!state.exists || state.deleted) return null;
    return { ...(state.user || {}), id: this.#uid(userId), generation: state.generation, deletedAt: null };
  }
  setVaultMapping(userId, mapping = {}, opts = {}) {
    // GitHub owner/repo names are case-insensitive: store full_name
    // normalized lowercase so webhook/verify lookups cannot miss (or
    // double-claim) on case alone.
    const fullName = mapping.fullName ? String(mapping.fullName).toLowerCase() : null;
    const data = { ...mapping, ...(fullName ? { fullName } : {}), userId: this.#uid(userId) };
    return this.#upsert('vault_mappings', userId, 'vault', data, {
      full_name: fullName,
      installation_id: mapping.installationId != null ? String(mapping.installationId) : null,
      repo_id: mapping.repoId != null ? String(mapping.repoId) : null,
    }, { generation: opts.generation ?? null }).then(() => data);
  }
  async getVaultMapping(userId) {
    const row = await this.#get('vault_mappings', userId, 'vault');
    return row ? { ...row.data, userId: row.user_id } : null;
  }
  async findVaultMapping({ fullName, installationId } = {}) {
    // Webhook tenant resolution: when BOTH repo and installation are
    // present they must AGREE on the same mapping row (AND) — a payload
    // pairing A's repo with B's installation resolves to nobody.
    const filters = [];
    if (fullName) filters.push(`full_name=eq.${encodeURIComponent(String(fullName).toLowerCase())}`);
    if (installationId != null && installationId !== '')
      filters.push(`installation_id=eq.${encodeURIComponent(String(installationId))}`);
    if (!filters.length) return null;
    const rows = await this.#req('GET', `vault_mappings?${filters.join('&')}&select=*&limit=1`);
    if (Array.isArray(rows) && rows[0]) return { ...rows[0].data, userId: rows[0].user_id };
    return null;
  }
  async listVaultMappings() {
    const rows = await this.#listAll('vault_mappings?select=*');
    return rows.map(r => ({ ...r.data, userId: r.user_id }));
  }

  // ---- items / projects / links (via store facade) ----
  storeForUser(userId, generation = null) { return new DurableTenantStore(this, this.#uid(userId), generation); }
  async listItems(userId) {
    const rows = await this.#list('tenant_items', userId);
    return rows.map(r => r.data).filter(Boolean);
  }
  saveItem(userId, item, opts = {}) {
    return this.#upsert('tenant_items', userId, item.id, item, {
      kind: item.kind, status: item.status, title: item.title, path: item.path || null,
    }, { generation: opts.generation ?? null });
  }
  deleteItem(userId, id) { return this.#delete('tenant_items', userId, id); }
  saveProject(userId, project, opts = {}) {
    return this.#upsert('tenant_projects', userId, project.slug, project, { slug: project.slug },
      { generation: opts.generation ?? null });
  }
  async listProjects(userId) {
    const rows = await this.#list('tenant_projects', userId);
    return rows.map(r => r.data).filter(Boolean);
  }
  linkItems(userId, fromId, toId, relation = 'related_to', opts = {}) {
    return this.#upsert('item_links', userId, `${fromId}:${toId}:${relation}`,
      { from_id: fromId, to_id: toId, relation }, { from_id: fromId, to_id: toId, relation },
      { generation: opts.generation ?? null });
  }
  async listLinks(userId) {
    const rows = await this.#list('item_links', userId);
    return rows.map(r => r.data).filter(Boolean);
  }

  // ---- PATs (hash only) ----
  async createToken(userId, { scopes = ['read'], label = '', vaultId = null, expiresAt = null, generation = null } = {}) {
    const clean = [...new Set([].concat(scopes))].filter(s => ['read', 'capture'].includes(s));
    if (!clean.length) throw coded('invalid_scope', 'Scopes must include read and/or capture.');
    const token = 'ob_' + randomBytes(32).toString('base64url');
    const row = {
      id: newRecordId('tok'), userId: this.#uid(userId), vaultId, scopes: clean,
      label: String(label || ''), createdAt: new Date().toISOString(),
      lastUsedAt: null, revokedAt: null, expiresAt, generation: generation ?? null,
    };
    await this.#upsert('api_tokens', userId, row.id, row,
      { token_hash: sha256Hex(token), name: row.label, scopes: clean }, { generation });
    return { id: row.id, token, scopes: clean, label: row.label, vaultId, expiresAt };
  }
  async verifyToken(token) {
    if (!token) return null;
    const rows = await this.#req('GET',
      `api_tokens?token_hash=eq.${encodeURIComponent(sha256Hex(token))}&select=*&limit=1`);
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row?.data || row.data.revokedAt) return null;
    if (row.data.expiresAt && Date.parse(row.data.expiresAt) <= Date.now()) return null;
    // A token minted before deletion must never work for the deleted or
    // re-registered account (rows are swept, but a gated create could
    // have landed late; the generation/deleted check is authoritative).
    // FRESH state, never the brief cache: deletion in another isolate
    // must revoke immediately, not after the cache window. In strict
    // mode an unstamped token (or one whose account row is absent)
    // never verifies; an unstamped token minted before the current
    // registration is stale in every mode.
    const state = await this.accountState(row.user_id, { fresh: true });
    if (state.deleted) return null;
    if (row.data.generation != null && (!state.exists || state.generation !== Number(row.data.generation)))
      return null;
    if (row.data.generation == null && this.requireAccountGeneration) return null;
    if (row.data.generation == null && state.user?.registeredAt && row.data.createdAt
      && Date.parse(row.data.createdAt) < Date.parse(state.user.registeredAt)) return null;
    return { ...row.data, userId: row.user_id };
  }
  async listTokens(userId) {
    const rows = await this.#list('api_tokens', userId);
    return rows.map(r => r.data).filter(Boolean);
  }
  async revokeToken(userId, id) {
    const row = await this.#get('api_tokens', userId, id);
    if (!row) return false;
    try {
      // Explicit exemption: revoke needs no caller generation stamp (it
      // only ever disables a credential), but it is still baseline- and
      // token-generation-checked so a gated revoke cannot recreate a
      // token row in a re-registered account.
      await this.#upsert('api_tokens', userId, id,
        { ...row.data, revokedAt: new Date().toISOString() },
        { token_hash: row.token_hash, name: row.name ?? row.data?.label ?? '', scopes: row.scopes ?? row.data?.scopes ?? [] },
        { generation: row.data?.generation ?? null, exempt: 'revoke' });
    } catch (e) {
      if (e.code === 'account_deleting') return false; // already gone with the account
      throw e;
    }
    return true;
  }

  // ---- ingestion jobs ----
  saveJob(userId, job) {
    // Job completions for a deleting/deleted uid — or stamped with a
    // stale generation after delete+re-register — are skipped, never
    // recreated (a queued ingestion finishing late acks clean).
    if (this.isAccountDeleting(userId)) return Promise.resolve({ skipped: true, id: job?.id ?? null });
    const { _input, _store, ...data } = job || {};
    return this.#upsert('ingestion_jobs', userId, data.id, { ...data, userId: this.#uid(userId) },
      { status: data.status || null, item_id: data.itemId || null },
      { generation: data.generation ?? null })
      .catch((e) => {
        if (e.code === 'account_deleting') return { skipped: true, id: data.id ?? null };
        throw e;
      });
  }
  async getJob(userId, id) {
    const row = await this.#get('ingestion_jobs', userId, id);
    return row ? { ...row.data, userId: row.user_id } : null;
  }

  // ---- usage / quota ----
  async recordUsage(userId, { kind = 'item', units = 1, costUsd = null, at, jobId = null, generation = null } = {}) {
    const row = { userId: this.#uid(userId), kind, units, costUsd, at: at || new Date().toISOString(), jobId, generation: generation ?? null };
    if (this.isAccountDeleting(row.userId)) return { ...row, duplicate: false, skipped: true };
    // Idempotent per job: deterministic record_id, duplicate insert is a
    // no-op — queue redelivery / restart can never double-count usage.
    const recordId = jobId
      ? `use_${sha256Hex(`${row.userId}:${jobId}:${kind}`).slice(0, 32)}`
      : newRecordId('use');
    try {
      await this.#insert('usage_events', {
        user_id: row.userId, record_id: recordId, data: row,
        kind, units, cost_usd: costUsd, created_at: row.at,
      }, { userId: row.userId, generation });
    } catch (e) {
      if (e.code === 'account_deleting') return { ...row, duplicate: false, skipped: true };
      if (jobId && (e.code === 'duplicate' || e.status === 409)) return { ...row, duplicate: true };
      throw e;
    }
    return row;
  }
  async usageSummary(userId, periodStart) {
    const rows = await this.#list('usage_events', userId);
    const start = periodStart || new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    const d = new Date(start);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
    const inPeriod = rows.map(r => r.data).filter(e => e && e.at >= start && e.at < end);
    const byKind = {}; let units = 0, costUsd = 0;
    for (const e of inPeriod) {
      units += Number(e.units) || 0; costUsd += Number(e.costUsd) || 0;
      byKind[e.kind] = (byKind[e.kind] || 0) + (Number(e.units) || 0);
    }
    return { userId: this.#uid(userId), periodStart: start, periodEnd: end, events: inPeriod.length, units, costUsd, byKind };
  }

  // ---- billing / entitlement ----
  async entitlement(userId) {
    const row = await this.#get('entitlements', userId, 'entitlement');
    const data = row?.data || { plan: 'free', status: 'free', graceUntil: null };
    if (data.status === 'grace' && data.graceUntil && Date.now() > Date.parse(data.graceUntil))
      return { plan: 'free', status: 'free', graceUntil: null };
    return data;
  }
  async applyBillingEvent(event = {}) {
    if (!event.id) throw coded('event_id_required', 'Billing event needs an id.');
    if (!event.userId) throw coded('user_required', 'Billing event needs a userId.');
    // Late billing webhooks for a deleted account are acked as ignored:
    // recording them would resurrect billing_events/entitlement rows.
    // Billing events carry no generation, so an event timestamped before
    // the current registration (pre-deletion event arriving after
    // re-register) is also ignored as stale.
    if (this.isAccountDeleting(event.userId))
      return { applied: false, duplicate: false, ignored: 'account_deleting' };
    const state = await this.accountState(event.userId, { fresh: true });
    if (state.deleted)
      return { applied: false, duplicate: false, ignored: 'account_deleting' };
    if (event.at && state.user?.registeredAt
      && Date.parse(event.at) < Date.parse(state.user.registeredAt))
      return { applied: false, duplicate: false, stale: true, ignored: 'stale_event' };
    try {
      // Explicit exemption: billing webhooks carry no generation. When
      // the account exists the write is still pinned to the generation
      // read above, so a gated event cannot land in a re-registered
      // account; absent-account events (checkout before first login
      // upsert) remain allowed.
      await this.#insert('billing_events', {
        user_id: this.#uid(event.userId), record_id: String(event.id),
        data: { id: event.id, type: event.type, userId: event.userId, plan: event.plan || null, at: event.at || null },
        event_type: event.type || null,
      }, { userId: this.#uid(event.userId), exempt: 'billing', generation: state.exists ? state.generation : null });
    } catch (e) {
      if (e.code === 'account_deleting')
        return { applied: false, duplicate: false, ignored: 'account_deleting' };
      if (e.code === 'duplicate' || e.status === 409) return { applied: false, duplicate: true };
      throw e;
    }
    const current = await this.entitlement(event.userId);
    const at = event.at ? new Date(event.at) : new Date();
    if (current.lastEventAt && at.getTime() < Date.parse(current.lastEventAt))
      return { applied: false, duplicate: false, stale: true, ignored: 'stale_event' };
    const next = { ...current, lastEventAt: at.toISOString() };
    switch (event.type) {
      case 'subscription.active': case 'subscription.renewed':
        next.plan = ['plus', 'pro'].includes(event.plan) ? event.plan : (current.plan === 'free' ? 'plus' : current.plan);
        next.status = 'active'; next.graceUntil = null; next.periodEnd = event.periodEnd || current.periodEnd || null;
        break;
      case 'payment.failed':
        next.status = 'grace'; next.graceUntil = new Date(at.getTime() + 7 * 86400000).toISOString(); break;
      case 'subscription.cancelled':
        next.status = 'cancelled'; next.cancelAt = event.periodEnd || event.cancelAt || at.toISOString(); break;
      case 'refund':
        next.plan = 'free'; next.status = 'free'; next.graceUntil = null; break;
      default:
        return { applied: false, duplicate: false, ignored: event.type };
    }
    try {
      await this.#upsert('entitlements', event.userId, 'entitlement', next, { plan: next.plan, status: next.status },
        { exempt: 'billing', generation: state.exists ? state.generation : null });
    } catch (e) {
      if (e.code === 'account_deleting')
        return { applied: false, duplicate: false, ignored: 'account_deleting' };
      throw e;
    }
    return { applied: true, duplicate: false, entitlement: next };
  }

  // ---- webhook dedupe ----
  async dedupeSeen(provider, deliveryId) {
    const rows = await this.#req('GET',
      `webhook_dedupe?provider=eq.${encodeURIComponent(provider)}&delivery_id=eq.${encodeURIComponent(String(deliveryId))}&select=*&limit=1`);
    return Array.isArray(rows) && rows.length > 0;
  }
  async dedupeMark(provider, deliveryId) {
    try {
      await this.#insert('webhook_dedupe', {
        user_id: 'system', record_id: `${provider}:${deliveryId}`,
        provider, delivery_id: String(deliveryId), data: { provider, deliveryId: String(deliveryId) },
      }, { userId: 'system' });
    } catch (e) { if (e.code !== 'duplicate' && e.status !== 409) throw e; }
    return true;
  }

  // ---- outbox / audit ----
  enqueueOutbox(userId, row = {}) {
    if (this.isAccountDeleting(userId)) return Promise.resolve({ skipped: true, id: null });
    const id = newRecordId('obx');
    // Strictly monotonic createdAt per process: rapid enqueues (same ms)
    // still order chronologically, so a newer version of a path can never
    // sort before the stale one it supersedes.
    const ms = Math.max(Date.now(), this._lastOutboxMs + 1);
    this._lastOutboxMs = ms;
    const data = { ...row, id, userId: this.#uid(userId), generation: row.generation ?? null, state: 'pending', createdAt: new Date(ms).toISOString() };
    return this.#insert('outbox', {
      user_id: data.userId, record_id: id, data,
      operation: row.action || row.operation || 'upsert', payload: data, state: 'pending',
    }, { userId: data.userId, generation: data.generation })
      .then(() => data)
      .catch((e) => {
        if (e.code === 'account_deleting') return { skipped: true, id: null };
        throw e;
      });
  }
  async pendingOutbox(userId) {
    const rows = await this.#list('outbox', userId, '&state=eq.pending');
    // Chronological (createdAt, then DB created_at / bigserial id as
    // tie-breaks), NOT record_id order: flush coalesces latest-per-path,
    // so order decides which version wins.
    return rows
      .map(r => (r.data ? { ...r.data, id: r.data.id || r.record_id, _dbCreatedAt: r.created_at || null, _dbId: r.id ?? null } : null))
      .filter(Boolean)
      .sort((a, b) =>
        String(a.createdAt || a._dbCreatedAt || '').localeCompare(String(b.createdAt || b._dbCreatedAt || ''))
        || String(a._dbCreatedAt || '').localeCompare(String(b._dbCreatedAt || ''))
        || (Number(a._dbId) || 0) - (Number(b._dbId) || 0)
        || String(a.id).localeCompare(String(b.id)))
      .map(({ _dbCreatedAt, _dbId, ...row }) => row);
  }
  async ackOutbox(userId, ids = []) {
    for (const id of [].concat(ids)) await this.#delete('outbox', userId, id);
    return true;
  }
  recordAudit(actor, action, target) {
    const data = { actor: String(actor ?? 'system'), action: String(action ?? ''), target: target ?? null, at: new Date().toISOString() };
    // No audit row identifying a deleting/deleted user (their audit_log
    // rows are swept with the account); 'system' records still land.
    if (data.actor !== 'system' && this.isAccountDeleting(data.actor))
      return Promise.resolve(null);
    // Explicit exemption: audit rows carry no generation (system rows
    // are unguarded above via the 'system' actor); user audit rows are
    // still baseline-checked so a gated row cannot resurrect into a
    // re-registered account.
    return this.#insert('audit_log', {
      user_id: data.actor, record_id: newRecordId('aud'), data,
      action: data.action, detail: { target: data.target },
    }, { critical: false, userId: data.actor, exempt: 'audit' }).then(() => data)
      .catch((e) => {
        if (e.code === 'account_deleting') return null;
        throw e;
      });
  }
  async listAudit(limit = 100) {
    // Staff-only endpoint; actor/action/target/at only, never content.
    const rows = await this.#req('GET', `audit_log?select=*&order=created_at.desc&limit=${Math.max(1, Math.min(Number(limit) || 100, 500))}`);
    return (Array.isArray(rows) ? rows : []).map(r => r.data).filter(Boolean);
  }
  async aggregateCounts() {
    const count = async (table) => this.#listAll(`${table}?select=user_id,data`);
    const [items, projects, users] = await Promise.all([
      count('tenant_items'), count('tenant_projects'),
      this.#listAll('app_users?select=user_id,data,deleted_at,generation'),
    ]);
    return {
      items: items.length, projects: projects.length,
      // Retained deletion tombstones are not tenants.
      tenants: users.filter(r => !r.deleted_at && r.data?.deleted !== true).length,
      inbox: items.filter(r => ['inbox', 'needs_input'].includes(r.data?.status)).length,
      decisions: items.filter(r => r.data?.kind === 'decision' && !r.data?.superseded_by).length,
    };
  }
  async deleteUserData(userId, { expectedGeneration = null } = {}) {
    const uid = this.#uid(userId);
    // Local tombstone first, land every already-issued tagged write for
    // this uid in THIS process, then write the DURABLE tombstone
    // (app_users row retained: deleted_at set, generation kept, email/
    // provider PII cleared) BEFORE sweeping the other tables — so a
    // cross-isolate write landing at any point after this fails its
    // write-time guard (or is rolled back by the post-write verify) and
    // can neither slip past the sweep nor insert after it. Sweep deletes
    // are awaited directly (not tracked as pending user writes).
    this.beginAccountDeletion(uid);
    let generation = this.deletedUsers.get(uid) ?? null;
    let tombstoneWritten = false;
    try {
      await this.#awaitPendingForUser(uid);
      // Conditional tombstone write: never move generation backwards if
      // the account was re-registered (generation+1) after we read it —
      // re-read and tombstone the CURRENT generation instead.
      let deletedAt = new Date().toISOString();
      for (let attempt = 0; attempt < 4 && !tombstoneWritten; attempt++) {
        const state = await this.accountState(uid, { fresh: true });
        // Stale delete (session/queue from a pre-deletion generation)
        // must never tombstone or sweep the re-registered account.
        if (expectedGeneration != null && state.exists
          && state.generation !== Number(expectedGeneration))
          throw coded('account_deleting',
            'Stale account generation; refusing to delete the re-registered account.');
        generation = state.exists ? state.generation : (generation ?? 1);
        deletedAt = new Date().toISOString();
        const body = {
          user_id: uid, record_id: uid,
          data: { id: uid, deleted: true, generation, deletedAt },
          email: null, provider: null, generation, deleted_at: deletedAt,
          updated_at: deletedAt,
        };
        if (!state.exists) {
          try {
            await this.#req('POST', 'app_users', { body, prefer: 'return=representation' });
            tombstoneWritten = true;
          } catch (e) {
            if (e.code !== 'duplicate' && e.status !== 409) throw e;
          }
        } else if (state.deleted) {
          tombstoneWritten = true; // already tombstoned at this generation
          deletedAt = state.deletedAt || deletedAt;
        } else {
          const rows = await this.#req('PATCH',
            `app_users?user_id=eq.${encodeURIComponent(uid)}&record_id=eq.${encodeURIComponent(uid)}`
            + `&generation=eq.${state.generation}&deleted_at=is.null`,
            { body, prefer: 'return=representation' });
          tombstoneWritten = Array.isArray(rows) && rows.length > 0;
        }
      }
      if (!tombstoneWritten)
        throw coded('account_deleting', 'Account state kept changing during deletion; retry deletion.');
      this.accountCache.set(uid, {
        state: { exists: true, deleted: true, deletedAt, generation, user: { id: uid, deleted: true, generation, deletedAt } },
        at: Date.now(),
      });
      for (const table of ['tenant_items', 'tenant_projects', 'item_links', 'api_tokens',
        'ingestion_jobs', 'usage_events', 'entitlements', 'billing_events', 'audit_log',
        'outbox', 'vault_mappings']) {
        await this.#req('DELETE',
          `${table}?user_id=eq.${encodeURIComponent(uid)}`, { prefer: 'return=representation' });
      }
    } catch (e) {
      this.deletingUsers.delete(uid);
      // If the durable tombstone landed, writes stay blocked locally too;
      // deletion may be retried to finish the sweep (idempotent).
      if (tombstoneWritten) this.deletedUsers.set(uid, generation);
      throw e;
    }
    this.deletingUsers.delete(uid);
    this.deletedUsers.set(uid, generation); // retained until re-registration
    return true;
  }
}

// Sync facade over the durable backend: cache reloaded from Supabase in
// ready() (called per request by the handler), writes tracked and awaited
// via flush() before the response. The cache is never authoritative.
export class DurableTenantStore {
  // generation: account generation this store's writes belong to (queue
  // jobs / authorized requests). Null = unstamped: refused in strict
  // (auth/production) mode, and baseline-checked in local-dev so a
  // gated unstamped write cannot resurrect across delete+re-register.
  constructor(backend, userId, generation = null) {
    this.backend = backend; this.userId = userId; this.generation = generation ?? null;
    this.items = new Map(); this.feedbackRows = [];
  }
  async ready() {
    const items = await this.backend.listItems(this.userId);
    this.items = new Map(items.map(i => [i.id, i]));
    return this;
  }
  async flush() { await this.backend.flush(this.userId); }
  list() { return [...this.items.values()].sort((a, b) => String(b.captured_at || '').localeCompare(String(a.captured_at || ''))); }
  get(id) { return this.items.get(id) || null; }
  save(input) {
    this.backend.assertAccountWritable(this.userId);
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
      this.backend.saveItem(this.userId, old, { generation: this.generation });
    }
    const saved = { ...item, path: itemPath(item) };
    this.items.set(saved.id, saved);
    this.backend.saveItem(this.userId, saved, { generation: this.generation });
    if (saved.kind === 'project')
      this.backend.saveProject(this.userId, { slug: slugify(saved.title), name: saved.title, goal: saved.body }, { generation: this.generation });
    for (const slug of saved.projects || [])
      this.backend.linkItems(this.userId, saved.id, `project:${slug}`, 'used_in', { generation: this.generation });
    return saved;
  }
  upsert(input) { return this.save(input); }
  delete(id) {
    const existed = this.items.delete(id);
    if (existed) this.backend.deleteItem(this.userId, id);
    return existed;
  }
  deleteByPath(path) {
    const item = this.list().find(i => i.path === path);
    return item ? this.delete(item.id) : false;
  }
  linkToProject(id, project) {
    this.backend.assertAccountWritable(this.userId);
    const item = this.get(id); if (!item) return null;
    item.projects = [...new Set([...(item.projects || []), slugify(project)])];
    item.updated_at = new Date().toISOString();
    this.backend.saveItem(this.userId, item, { generation: this.generation });
    this.backend.linkItems(this.userId, id, `project:${slugify(project)}`, 'used_in', { generation: this.generation });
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
    const row = { at: new Date().toISOString(), itemId: String(itemId || ''), useful: !!useful, note: redactSecrets(note).text.slice(0, 500) };
    this.feedbackRows.push(row);
    this.backend.recordAudit(this.userId, 'feedback', row.itemId);
    return row;
  }
  status() {
    const items = this.list();
    return {
      items: items.length, projects: this.projects().length,
      inbox: items.filter(i => i.status === 'inbox' || i.status === 'needs_input').length,
      decisions: items.filter(i => i.kind === 'decision' && !i.superseded_by).length,
      storage: 'supabase-durable',
    };
  }
}

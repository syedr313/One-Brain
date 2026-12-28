// Supabase (PostgREST) index client. The service key bypasses RLS, so tenant
// isolation lives HERE: every method requires a vaultId and always sends a
// vault_id=eq.<id> filter (reads/deletes) or vault_id in the body (writes).
// There is deliberately no method that can touch rows across vaults.

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }

export class SupabaseClient {
  constructor({ url, serviceKey, fetchFn = fetch } = {}) {
    if (!url || !serviceKey) throw coded('supabase_not_configured', 'Supabase url/serviceKey not configured.');
    this.base = String(url).replace(/\/$/, '');
    this.serviceKey = serviceKey;
    this.fetchFn = fetchFn;
  }

  #vault(vaultId) {
    if (!vaultId) throw coded('vault_required', 'vaultId is required: every query is vault-scoped.');
    return vaultId;
  }
  #headers(extra = {}) {
    return {
      apikey: this.serviceKey,
      authorization: `Bearer ${this.serviceKey}`,
      'content-type': 'application/json',
      ...extra,
    };
  }
  async #req(method, path, { body, prefer } = {}) {
    const res = await this.fetchFn(`${this.base}/rest/v1/${path}`, {
      method,
      headers: this.#headers(prefer ? { prefer } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* 204 etc. */ }
    if (!res.ok) {
      throw coded('supabase_error',
        `Supabase ${method} ${path.split('?')[0]} failed (HTTP ${res.status})${json?.message ? `: ${json.message}` : ''}.`);
    }
    return json;
  }
  #upsert(table, row) {
    return this.#req('POST', table, {
      body: row, prefer: 'resolution=merge-duplicates,return=representation',
    });
  }

  // ---- items ----
  upsertItem(vaultId, item = {}) {
    this.#vault(vaultId);
    return this.#upsert('items', { ...item, vault_id: vaultId });
  }
  getItem(vaultId, id) {
    this.#vault(vaultId);
    return this.#req('GET',
      `items?vault_id=eq.${encodeURIComponent(vaultId)}&id=eq.${encodeURIComponent(id)}&select=*&limit=1`)
      .then((rows) => (Array.isArray(rows) ? rows[0] ?? null : rows));
  }
  listItems(vaultId, { status, kind, limit = 50 } = {}) {
    this.#vault(vaultId);
    let q = `items?vault_id=eq.${encodeURIComponent(vaultId)}&select=*&order=captured_at.desc&limit=${Math.max(1, Math.min(Number(limit) || 50, 500))}`;
    if (status) q += `&status=eq.${encodeURIComponent(status)}`;
    if (kind) q += `&kind=eq.${encodeURIComponent(kind)}`;
    return this.#req('GET', q);
  }
  deleteItem(vaultId, id) {
    this.#vault(vaultId);
    return this.#req('DELETE',
      `items?vault_id=eq.${encodeURIComponent(vaultId)}&id=eq.${encodeURIComponent(id)}`,
      { prefer: 'return=representation' });
  }
  deleteByPath(vaultId, path) {
    this.#vault(vaultId);
    return this.#req('DELETE',
      `items?vault_id=eq.${encodeURIComponent(vaultId)}&path=eq.${encodeURIComponent(path)}`,
      { prefer: 'return=representation' })
      .then((rows) => (Array.isArray(rows) ? rows.length > 0 : !!rows));
  }
  upsertChunks(vaultId, itemId, chunks = []) {
    this.#vault(vaultId);
    const rows = chunks.map((c) => (typeof c === 'string'
      ? { vault_id: vaultId, item_id: itemId, content: c }
      : { ...c, vault_id: vaultId, item_id: itemId }));
    return this.#upsert('chunks', rows);
  }

  // ---- projects / links ----
  upsertProject(vaultId, project = {}) {
    this.#vault(vaultId);
    return this.#upsert('projects', { ...project, vault_id: vaultId });
  }
  linkItems(vaultId, fromId, toId, rel = 'related_to') {
    this.#vault(vaultId);
    return this.#upsert('item_links',
      { vault_id: vaultId, from_id: fromId, to_id: toId, relation: rel });
  }

  // ---- outbox ----
  enqueueOutbox(vaultId, row = {}) {
    this.#vault(vaultId);
    return this.#req('POST', 'outbox', {
      body: { operation: row.operation || row.action || 'upsert', payload: row.payload ?? row, vault_id: vaultId },
      prefer: 'return=representation',
    });
  }
  listOutbox(vaultId, { limit = 100 } = {}) {
    this.#vault(vaultId);
    return this.#req('GET',
      `outbox?vault_id=eq.${encodeURIComponent(vaultId)}&state=eq.pending&select=*&order=created_at.asc&limit=${Math.max(1, Math.min(Number(limit) || 100, 500))}`);
  }
  ackOutbox(vaultId, ids = []) {
    this.#vault(vaultId);
    const list = [].concat(ids).map((i) => encodeURIComponent(i)).join(',');
    return this.#req('PATCH',
      `outbox?vault_id=eq.${encodeURIComponent(vaultId)}&id=in.(${list})`,
      { body: { state: 'done', vault_id: vaultId }, prefer: 'return=representation' });
  }

  // ---- API tokens (hash only, vault-scoped row) ----
  saveTokenHash(vaultId, row = {}) {
    this.#vault(vaultId);
    if (!row.token_hash && !row.tokenHash) throw coded('token_hash_required', 'Only a token hash may be saved.');
    return this.#upsert('api_tokens', {
      user_id: row.user_id ?? row.userId, name: row.name ?? row.label ?? 'token',
      token_hash: row.token_hash ?? row.tokenHash, scopes: row.scopes ?? ['read'],
      vault_id: vaultId,
    });
  }
  findTokenByHash(vaultId, hash) {
    this.#vault(vaultId);
    return this.#req('GET',
      `api_tokens?vault_id=eq.${encodeURIComponent(vaultId)}&token_hash=eq.${encodeURIComponent(hash)}&select=*&limit=1`)
      .then((rows) => (Array.isArray(rows) ? rows[0] ?? null : rows));
  }

  // ---- usage ----
  recordUsage(vaultId, event = {}) {
    this.#vault(vaultId);
    return this.#req('POST', 'usage_events', {
      body: {
        user_id: event.user_id ?? event.userId ?? null, kind: event.kind || 'item',
        units: event.units ?? 1, cost_usd: event.cost_usd ?? event.costUsd ?? null,
        vault_id: vaultId,
      },
      prefer: 'return=representation',
    });
  }
  usageSummary(vaultId, periodStart) {
    this.#vault(vaultId); // synchronous throw, before any promise
    return this.#usageSummary(vaultId, periodStart);
  }
  async #usageSummary(vaultId, periodStart) {
    this.#vault(vaultId);
    let q = `usage_events?vault_id=eq.${encodeURIComponent(vaultId)}&select=kind,units,cost_usd,created_at`;
    if (periodStart) q += `&created_at=gte.${encodeURIComponent(periodStart)}`;
    const rows = await this.#req('GET', q);
    const byKind = {};
    let units = 0, costUsd = 0;
    for (const r of Array.isArray(rows) ? rows : []) {
      units += Number(r.units) || 0;
      costUsd += Number(r.cost_usd) || 0;
      byKind[r.kind] = (byKind[r.kind] || 0) + (Number(r.units) || 0);
    }
    return { vaultId, periodStart: periodStart ?? null, events: Array.isArray(rows) ? rows.length : 0, units, costUsd, byKind };
  }

  // ---- hybrid search RPC (keyword + vector in Postgres) ----
  hybridSearch(vaultId, query, opts = {}) {
    this.#vault(vaultId); // synchronous throw, before any promise
    return this.#hybridSearch(vaultId, query, opts);
  }
  async #hybridSearch(vaultId, query, { embedding = null, limit = 20, projectSlug = null, project_slug, project, fallback } = {}) {
    this.#vault(vaultId);
    try {
      // RPC args must match the SQL function signature EXACTLY
      // (hybrid_search(p_vault_id, p_query, p_embedding, p_project_slug,
      // p_limit)) — PostgREST rejects unknown argument names.
      return await this.#req('POST', 'rpc/hybrid_search', {
        body: {
          p_vault_id: vaultId,
          p_query: query,
          p_embedding: embedding,
          p_project_slug: projectSlug ?? project_slug ?? project ?? null,
          p_limit: Math.max(1, Math.min(Number(limit) || 20, 50)),
        },
      });
    } catch (e) {
      if (typeof fallback === 'function') return fallback(e);
      throw e;
    }
  }
}

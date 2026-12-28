// Mocked Supabase PostgREST subset for tests. Enforces enough of the real
// schema/PostgREST semantics to catch regressions: eq filters, limit /
// offset / order, upsert on_conflict, and unique constraints declared in
// migrations (user_id+record_id, vault_mappings.full_name, token_hash,
// webhook provider+delivery_id) with 409 on violation.
export function fakeSupabase() {
  const tables = new Map(); const calls = [];
  const rows = (t) => { if (!tables.has(t)) tables.set(t, []); return tables.get(t); };
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(String(url));
    const table = u.pathname.split('/rest/v1/')[1];
    const method = opts.method || 'GET';
    calls.push({ method, table, url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
    const filters = [];
    for (const [k, v] of u.searchParams) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
      const str = String(v);
      let m = str.match(/^eq\.(.*)$/);
      if (m) { filters.push([k, 'eq', decodeURIComponent(m[1])]); continue; }
      m = str.match(/^neq\.(.*)$/);
      if (m) { filters.push([k, 'neq', decodeURIComponent(m[1])]); continue; }
      if (str === 'is.null') { filters.push([k, 'isnull', null]); continue; }
      if (str === 'not.is.null') { filters.push([k, 'notnull', null]); continue; }
    }
    const match = (r) => filters.every(([k, op, v]) =>
      op === 'eq' ? String(r[k] ?? '') === v
        : op === 'neq' ? String(r[k] ?? '') !== v
          : op === 'isnull' ? (r[k] ?? null) === null
            : (r[k] ?? null) !== null);
    const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });
    if (method === 'GET') {
      let out = rows(table).filter(match).map(r => ({ ...r }));
      const order = u.searchParams.get('order');
      if (order) {
        // PostgREST multi-field order: order=user_id.asc,record_id.desc
        const keys = order.split(',').map(part => {
          const [field, dir] = part.split('.');
          return { field, sign: dir === 'desc' ? -1 : 1 };
        });
        out.sort((a, b) => {
          for (const { field, sign } of keys) {
            const cmp = String(a[field] ?? '').localeCompare(String(b[field] ?? ''));
            if (cmp) return cmp * sign;
          }
          return 0;
        });
      }
      const offset = Number(u.searchParams.get('offset')) || 0;
      const limitParam = u.searchParams.get('limit');
      // PostgREST default cap mirrors Supabase max-rows=1000.
      const limit = limitParam == null ? 1000 : Number(limitParam);
      return json(out.slice(offset, offset + limit));
    }
    if (method === 'POST') {
      const body = JSON.parse(opts.body);
      const list = Array.isArray(body) ? body : [body];
      const onConflict = u.searchParams.get('on_conflict');
      const out = [];
      for (const row of list) {
        if (onConflict) {
          const keys = onConflict.split(',');
          const idx = rows(table).findIndex(r => keys.every(k => String(r[k] ?? '') === String(row[k] ?? '')));
          // Unique full_name still applies on upsert of a DIFFERENT row.
          if (table === 'vault_mappings' && row.full_name
            && rows(table).some((r, i) => i !== idx && r.full_name === row.full_name))
            return json({ message: 'duplicate key value violates unique constraint "vault_mappings_full_name_idx"' }, 409);
          if (idx >= 0) { rows(table)[idx] = { ...rows(table)[idx], ...row }; out.push(rows(table)[idx]); continue; }
        } else {
          // unique constraints the schema declares
          const dup = rows(table).some(r =>
            (r.user_id === row.user_id && r.record_id && r.record_id === row.record_id)
            || (table === 'vault_mappings' && r.full_name && row.full_name && r.full_name === row.full_name)
            || (r.provider && r.provider === row.provider && r.delivery_id === row.delivery_id)
            || (r.token_hash && r.token_hash === row.token_hash));
          if (dup) return json({ message: 'duplicate key value violates unique constraint' }, 409);
        }
        rows(table).push({ ...row }); out.push(row);
      }
      return json(out, 201);
    }
    if (method === 'PATCH') {
      const body = JSON.parse(opts.body); const out = [];
      for (const r of rows(table)) if (match(r)) { Object.assign(r, body); out.push({ ...r }); }
      return json(out);
    }
    if (method === 'DELETE') {
      const kept = [], removed = [];
      for (const r of rows(table)) (match(r) ? removed : kept).push(r);
      tables.set(table, kept);
      return json(removed);
    }
    return json({}, 405);
  };
  return { fetchFn, tables, calls };
}

// GitHub vault sync: outbox + one-writer batch commits via the Git Data API,
// webhook re-index and full rebuild. The Markdown repo is the source of
// truth; any index (Supabase / local store) is rebuildable from it.
//
// DELETE vs PURGE (product contract):
// - delete = remove the item from the index AND enqueue a vault file delete
//   (deleteItem below). The content still exists in git history, so delete
//   is recoverable and is the normal user-facing operation.
// - purge  = erase content from git history too (history rewrite / repo
//   recreate). Purge is NOT implemented here and must never be a silent
//   side effect of delete; it is an explicit, confirmed, account-level
//   operation (see account deletion in the API layer).
import { randomBytes } from 'node:crypto';
import { parseMarkdown, normalizeRead } from './vault.mjs';
import { redactSecrets } from './redact.mjs';
import { verifyVaultRepo } from './auth.mjs';

function coded(code, message) { return Object.assign(new Error(message || code), { code }); }

export class Outbox {
  constructor() { this.rows = new Map(); }
  enqueue({ vaultId, path, content = null, action = 'upsert' } = {}) {
    if (!vaultId) throw coded('vault_required', 'Outbox row needs a vaultId.');
    if (!path) throw coded('path_required', 'Outbox row needs a path.');
    if (!['upsert', 'delete'].includes(action)) throw coded('invalid_action', `Unknown outbox action: ${action}`);
    // Coalesce: a newer row for the same vault+path supersedes a pending one.
    for (const r of this.rows.values()) {
      if (r.vaultId === vaultId && r.path === path) this.rows.delete(r.id);
    }
    const row = {
      id: 'obx_' + randomBytes(8).toString('hex'),
      vaultId, path, action,
      content: action === 'upsert' ? redactSecrets(content ?? '').text : null,
      attempts: 0, lastError: null, createdAt: new Date().toISOString(),
    };
    this.rows.set(row.id, row);
    return row;
  }
  pending(vaultId) {
    return [...this.rows.values()].filter((r) => !vaultId || r.vaultId === vaultId);
  }
  ack(ids = []) { for (const id of [].concat(ids)) this.rows.delete(id); }
  fail(ids = [], error) {
    for (const id of [].concat(ids)) {
      const r = this.rows.get(id);
      if (r) { r.attempts += 1; r.lastError = String(error?.message || error || 'failed'); }
    }
  }
}

/** Enqueue a vault file delete (see DELETE vs PURGE above). */
export function deleteItem(syncOrOutbox, vaultId, path) {
  const outbox = syncOrOutbox instanceof Outbox ? syncOrOutbox : syncOrOutbox?.outbox;
  if (!outbox) throw coded('outbox_required', 'deleteItem needs a VaultSync or an Outbox.');
  return outbox.enqueue({ vaultId, path, action: 'delete' });
}

const GH = (token) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'one-brain',
  'content-type': 'application/json',
});

/**
 * Build the verifyRepo callback VaultSync expects. The apps layer should
 * always pass this (or an equivalent) so flush() can prove the vault repo
 * is private + writable before writing a single blob.
 */
export function createVerifyRepo({ fetchFn = fetch, owner, repo } = {}) {
  return async ({ token, owner: o = owner, repo: r = repo, fetchFn: f = fetchFn } = {}) =>
    verifyVaultRepo({ fetchFn: f, token, owner: o, repo: r });
}

export class VaultSync {
  /**
   * Private-repo gate (default ON): flush() verifies the repo is private
   * before any batch commit — via opts.verifyRepo when supplied, otherwise
   * verifyVaultRepo(fetchFn, token, owner, repo) directly. Verification
   * failure is fail-closed (nothing is written); a public repo pauses sync
   * with reason 'vault_public'. Only an explicit requirePrivate:false
   * (tests/tools that verify elsewhere) disables the default check.
   * Verification runs on EVERY flush by default (verifyCacheMs default 0,
   * H4 residual): a repo made public between flushes is caught before the
   * next write, including flushes carrying deletes. Callers that accept
   * the staleness window may pass verifyCacheMs > 0 explicitly.
   */
  constructor({ fetchFn = fetch, owner, repo, branch = 'main', getToken, outbox = new Outbox(), store = null,
    verifyRepo = null, requirePrivate = true, verifyCacheMs = 0, nowFn = () => Date.now() } = {}) {
    this.fetchFn = fetchFn; this.owner = owner; this.repo = repo; this.branch = branch;
    this.getToken = getToken || (async () => null);
    this.outbox = outbox; this.store = store;
    this.verifyRepo = verifyRepo;
    this.requirePrivate = requirePrivate !== false;
    this.verifyCacheMs = verifyCacheMs;
    this.nowFn = nowFn;
    this._verifiedAt = 0;
    this.locked = new Set();       // one writer per vault
    this.pausedReason = null;
  }

  async #verifyPrivate(token, vaultId) {
    if (!this.verifyRepo && !this.requirePrivate) return;
    if (this.verifyCacheMs > 0 && this._verifiedAt && this.nowFn() - this._verifiedAt < this.verifyCacheMs) return;
    if (this.verifyRepo) {
      const verdict = await this.verifyRepo({ fetchFn: this.fetchFn, token, owner: this.owner, repo: this.repo, vaultId });
      // A callback may signal refusal by return value instead of throwing.
      if (verdict === false || verdict?.private === false) {
        throw coded('vault_public', 'Vault repo is not private; refusing to sync.');
      }
    } else if (this.owner && this.repo) {
      await verifyVaultRepo({ fetchFn: this.fetchFn, token, owner: this.owner, repo: this.repo });
    } else {
      throw coded('vault_repo_missing', 'Vault owner/repo not set; refusing to sync unverified.');
    }
    this._verifiedAt = this.nowFn();
  }
  pause(reason = 'paused') { this.pausedReason = String(reason); }
  resume() { this.pausedReason = null; }
  get paused() { return this.pausedReason !== null; }

  #url(p) { return `https://api.github.com/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${p}`; }

  async #req(token, method, path, body) {
    const res = await this.fetchFn(this.#url(path), {
      method, headers: GH(token),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body ok */ }
    return { res, json };
  }

  async flush(vaultId) {
    if (this.paused) return { skipped: 'paused', reason: this.pausedReason };
    if (this.locked.has(vaultId)) return { skipped: 'locked' };
    const rows = this.outbox.pending(vaultId);
    if (!rows.length) return { committed: 0, sha: null };
    this.locked.add(vaultId);
    try {
      const token = await this.getToken(vaultId);
      if (!token) throw coded('sync_token_missing', 'No GitHub token available for vault sync.');
      try {
        await this.#verifyPrivate(token, vaultId);
      } catch (e) {
        if (e.code === 'vault_public') {
          // Never write a brain into a public repo. Pause (rows stay queued)
          // until a human makes it private and resumes sync.
          this.pause('vault_public');
          return { skipped: 'paused', reason: 'vault_public' };
        }
        throw e; // fail closed: unverified repo, nothing written
      }
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const sha = await this.#batchCommit(token, rows);
          this.outbox.ack(rows.map((r) => r.id));
          return { committed: rows.length, sha, attempts: attempt + 1 };
        } catch (e) {
          lastError = e;
          // 422 = ref moved under us (someone else committed). Re-read head
          // and retry the whole batch on top of the new head, up to 3 tries.
          if (e.code !== 'sync_conflict') break;
        }
      }
      this.outbox.fail(rows.map((r) => r.id), lastError);
      throw lastError;
    } finally {
      this.locked.delete(vaultId);
    }
  }

  async #batchCommit(token, rows) {
    const refPath = `/git/ref/heads/${encodeURIComponent(this.branch)}`;
    let { res, json } = await this.#req(token, 'GET', refPath);
    if (!res.ok) throw coded('sync_failed', `Could not read vault branch ref (HTTP ${res.status}).`);
    const headSha = json.object.sha;

    ({ res, json } = await this.#req(token, 'GET', `/git/commits/${headSha}`));
    if (!res.ok) throw coded('sync_failed', `Could not read vault head commit (HTTP ${res.status}).`);
    const baseTree = json.tree.sha;

    const entries = [];
    for (const row of rows) {
      if (row.action === 'delete') {
        entries.push({ path: row.path, mode: '100644', type: 'blob', sha: null });
      } else {
        const blob = await this.#req(token, 'POST', '/git/blobs', {
          content: Buffer.from(row.content ?? '', 'utf8').toString('base64'), encoding: 'base64',
        });
        if (!blob.res.ok) throw coded('sync_failed', `Could not create blob for ${row.path} (HTTP ${blob.res.status}).`);
        entries.push({ path: row.path, mode: '100644', type: 'blob', sha: blob.json.sha });
      }
    }

    let tree = await this.#req(token, 'POST', '/git/trees', { base_tree: baseTree, tree: entries });
    if (tree.res.status === 422) throw coded('sync_conflict', 'Vault tree conflict; retrying on new head.');
    if (!tree.res.ok) throw coded('sync_failed', `Could not create vault tree (HTTP ${tree.res.status}).`);

    const commit = await this.#req(token, 'POST', '/git/commits', {
      message: `one-brain: sync ${rows.length} file(s)`,
      tree: tree.json.sha, parents: [headSha],
    });
    if (commit.res.status === 422) throw coded('sync_conflict', 'Vault commit conflict; retrying on new head.');
    if (!commit.res.ok) throw coded('sync_failed', `Could not create vault commit (HTTP ${commit.res.status}).`);

    const patch = await this.#req(token, 'PATCH', `/git/refs/heads/${encodeURIComponent(this.branch)}`,
      { sha: commit.json.sha, force: false });
    if (patch.res.status === 422) throw coded('sync_conflict', 'Vault ref moved; retrying on new head.');
    if (!patch.res.ok) throw coded('sync_failed', `Could not update vault branch (HTTP ${patch.res.status}).`);
    return commit.json.sha;
  }
}

// ---- Index (re)building from the repo ------------------------------------
// `store` is any object with upsert(item) and deleteByPath(path) (preferred
// for removals). VaultStore.save() is adapted when upsert is absent.
function storeUpsert(store, item) {
  if (typeof store.upsert === 'function') return store.upsert(item);
  if (typeof store.save === 'function') return store.save(item);
  throw coded('store_unsupported', 'Store needs upsert(item) or save(item).');
}
function storeRemove(store, path) {
  // Path-keyed removal first: store.delete(id) would misread a path as an id
  // and silently remove nothing while the caller counted a deletion.
  if (typeof store.deleteByPath === 'function') return store.deleteByPath(path);
  if (typeof store.delete === 'function') return store.delete(path);
  if (typeof store.archive === 'function') return store.archive(path);
  if (typeof store.markArchived === 'function') return store.markArchived(path);
  return null; // index has no delete: caller reports it, rebuild will fix it
}

async function fetchFileText({ fetchFn, token, owner, repo, path, ref }) {
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const res = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path.split('/').map(encodeURIComponent).join('/')}${q}`,
    { headers: GH(token) });
  if (!res.ok) return null;
  const json = await res.json();
  if (json.encoding === 'base64' && json.content) {
    return Buffer.from(String(json.content).replace(/\n/g, ''), 'base64').toString('utf8');
  }
  return json.content ?? null;
}

function itemFromMarkdown(path, text) {
  const { frontmatter, body } = parseMarkdown(text);
  if (!frontmatter.id) return null;
  return { ...normalizeRead(frontmatter), body, path };
}

/** Re-index only the .md files a push webhook says changed. */
export async function reindexFromPush({ payload, fetchFn = fetch, token, owner, repo, store } = {}) {
  const changed = new Set(), removed = new Set();
  let ownCommits = 0;
  for (const commit of payload?.commits || []) {
    // Ignore our own sync commits: the index already has this content, and
    // re-processing would loop (index write -> outbox -> commit -> webhook).
    if (String(commit.message || '').startsWith('one-brain:')) { ownCommits++; continue; }
    for (const p of [...(commit.added || []), ...(commit.modified || [])]) if (p.endsWith('.md')) changed.add(p);
    for (const p of commit.removed || []) if (p.endsWith('.md')) removed.add(p);
  }
  for (const p of removed) changed.delete(p);
  let upserted = 0, deleted = 0, skipped = 0;
  for (const path of changed) {
    const text = await fetchFileText({ fetchFn, token, owner, repo, path, ref: payload?.after });
    const item = text && itemFromMarkdown(path, text);
    if (!item) { skipped++; continue; }
    await storeUpsert(store, item); upserted++;
  }
  for (const path of removed) {
    const r = await storeRemove(store, path);
    // Truthful count: only an actual removal counts as deleted.
    if (r === null || r === false || r?.deleted === false) skipped++;
    else deleted++;
  }
  return { upserted, deleted, skipped, ownCommits, changed: [...changed], removed: [...removed] };
}

/** Full rebuild: walk the whole tree, fetch every .md blob, upsert all.
 * Returns the upserted count, or {count, truncated:true, complete:false}
 * when GitHub truncated the tree (index incomplete — do not claim done). */
export async function rebuildIndex({ fetchFn = fetch, token, owner, repo, branch = 'main', store } = {}) {
  const res = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers: GH(token) });
  if (!res.ok) throw coded('rebuild_failed', `Could not list vault tree (HTTP ${res.status}).`);
  const tree = await res.json();
  const md = (tree.tree || []).filter((e) => e.type === 'blob' && e.path.endsWith('.md'));
  let count = 0;
  for (const entry of md) {
    const blobRes = await fetchFn(entry.url ||
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${entry.sha}`,
      { headers: GH(token) });
    if (!blobRes.ok) continue;
    const blob = await blobRes.json();
    const text = blob.encoding === 'base64'
      ? Buffer.from(String(blob.content || '').replace(/\n/g, ''), 'base64').toString('utf8')
      : String(blob.content || '');
    const item = itemFromMarkdown(entry.path, text);
    if (!item) continue;
    await storeUpsert(store, item);
    count++;
  }
  if (tree.truncated) {
    // GitHub truncated the recursive tree: the index is INCOMPLETE.
    // Report that explicitly instead of claiming a full rebuild.
    return { count, truncated: true, complete: false };
  }
  return count;
}

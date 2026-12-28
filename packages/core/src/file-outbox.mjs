// File-backed vault outbox (M6 residual): CLI and MCP-stdio saves have no
// long-lived API process to hold the in-memory Outbox, so they append one
// JSON line per save to <vault>/.onebrain-outbox.jsonl. The next API vault
// sync (manual POST /v1/vault/sync or the ONE_BRAIN_SYNC_INTERVAL_SEC
// timer) drains the file into the in-memory outbox and flushes it to the
// private GitHub vault repo. The dotfile is skipped by VaultStore.list()
// and never exported. Content is redacted before it is appended, and again
// by Outbox.enqueue on drain.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { redactSecrets } from './redact.mjs';

export const FILE_OUTBOX_NAME = '.onebrain-outbox.jsonl';

export function fileOutboxPath(vaultRoot) {
  return vaultRoot ? join(vaultRoot, FILE_OUTBOX_NAME) : null;
}

/** Append one upsert/delete row. Returns the row written. */
export function appendFileOutbox(vaultRoot, { vaultId = 'local', path, content = null, action = 'upsert' } = {}) {
  if (!vaultRoot) throw Object.assign(new Error('file outbox needs a vault root'), { code: 'vault_required' });
  if (!path) throw Object.assign(new Error('file outbox row needs a path'), { code: 'path_required' });
  if (!['upsert', 'delete'].includes(action))
    throw Object.assign(new Error(`Unknown outbox action: ${action}`), { code: 'invalid_action' });
  const row = {
    vaultId, path, action,
    content: action === 'upsert' ? redactSecrets(content ?? '').text : null,
    createdAt: new Date().toISOString(),
  };
  const file = fileOutboxPath(vaultRoot);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(row) + '\n');
  return row;
}

/** Convenience for save paths: enqueue a rendered item, never throw. */
export function appendItemToFileOutbox(vaultRoot, item, renderMarkdown, vaultId = 'local') {
  try {
    if (!vaultRoot || !item?.id || item.deduped) return null;
    const path = item.path || `knowledge/${item.id}.md`;
    const content = renderMarkdown ? renderMarkdown(item) : `# ${item.title || item.id}\n\n${item.body || ''}\n`;
    return appendFileOutbox(vaultRoot, { vaultId, path, content, action: 'upsert' });
  } catch (e) {
    // The item itself is already saved in the vault; a failed outbox append
    // must not fail the save. Caller surfaces the warning.
    return { error: e.code || 'file_outbox_failed', message: String(e.message || e) };
  }
}

function parseRows(text) {
  const rows = [];
  let malformed = 0;
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row.path !== 'string' || !row.path) { malformed++; continue; }
      rows.push(row);
    } catch { malformed++; }
  }
  return { rows, malformed };
}

/** Pending row count without draining (for vault status). */
export function countFileOutbox(vaultRoot) {
  const file = fileOutboxPath(vaultRoot);
  if (!file || !existsSync(file)) return 0;
  try { return parseRows(readFileSync(file, 'utf8')).rows.length; } catch { return 0; }
}

/**
 * Drain the file into an in-memory Outbox (anything with enqueue(row)).
 * The file is renamed aside first so a concurrent CLI/MCP append lands in a
 * fresh file and is never lost; rows that fail to enqueue are appended
 * back. All rows are re-stamped to `vaultId` (single-tenant local vault:
 * CLI/stdio may not know the deployment vault id). Malformed lines are
 * dropped and counted, never allowed to block sync forever.
 */
export function drainFileOutbox(vaultRoot, outbox, vaultId = 'local') {
  const file = fileOutboxPath(vaultRoot);
  if (!file || !outbox?.enqueue || !existsSync(file)) return { drained: 0, malformed: 0, failed: 0 };
  const aside = `${file}.draining-${randomBytes(6).toString('hex')}`;
  try { renameSync(file, aside); } catch { return { drained: 0, malformed: 0, failed: 0 }; }
  let rows = [], malformed = 0;
  try {
    ({ rows, malformed } = parseRows(readFileSync(aside, 'utf8')));
  } finally {
    try { unlinkSync(aside); } catch { /* already gone */ }
  }
  let drained = 0;
  const failedRows = [];
  for (const row of rows) {
    try {
      outbox.enqueue({
        vaultId, path: row.path,
        action: row.action === 'delete' ? 'delete' : 'upsert',
        content: row.content ?? null,
      });
      drained++;
    } catch { failedRows.push(row); }
  }
  for (const row of failedRows) {
    try { appendFileSync(file, JSON.stringify(row) + '\n'); } catch { /* vault file remains source of truth */ }
  }
  return { drained, malformed, failed: failedRows.length };
}

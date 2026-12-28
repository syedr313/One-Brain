#!/usr/bin/env node
// MCP stdio: newline-delimited JSON-RPC 2.0. Local trust boundary:
// whoever can launch this process can read/write the vault. No network auth.
// Tool logic lives in ./tools.mjs, shared with the remote POST /mcp endpoint.
import { createInterface } from 'node:readline';
import { VaultStore, defaultVaultPath, renderMarkdown, appendItemToFileOutbox } from '../../../packages/core/src/index.mjs';
import { handleLine } from './tools.mjs';
export { SUPPORTED_PROTOCOLS, TOOLS, READ_TOOLS, CAPTURE_TOOLS, toolScope, callTool, handle, handleLine } from './tools.mjs';
if (import.meta.url === `file://${process.argv[1]}`) {
  const store = new VaultStore(defaultVaultPath());
  // M6: stdio saves append to <vault>/.onebrain-outbox.jsonl for the next
  // API vault sync to drain + flush. Warnings go to stderr (stdout is the
  // JSON-RPC channel); a failed append never fails the tool call.
  const onSave = (item) => {
    const row = appendItemToFileOutbox(store.root, item, renderMarkdown, process.env.ONE_BRAIN_VAULT_ID || 'local');
    if (row?.error) console.error(`one-brain: saved locally, could not queue for vault sync (${row.error})`);
  };
  const rl = createInterface({ input: process.stdin });
  rl.on('line', line => { if (!line.trim()) return; const out = handleLine(store, line, { onSave }); if (out) process.stdout.write(JSON.stringify(out) + '\n'); });
}

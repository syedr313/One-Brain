#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultStore, defaultVaultPath, collectEntire, renderMarkdown, appendItemToFileOutbox } from '../../../packages/core/src/index.mjs';
import { buildTar } from '../../api/src/tar.mjs';
import { weeklyDigest } from '../../api/src/digest.mjs';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const [cmd, ...rest] = process.argv.slice(2);
// Flag parsing: --name value | --name=value | --flag. A following --x is never a value.
const flags = {}, positional = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
    else if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) flags[a.slice(2)] = rest[++i];
    else flags[a.slice(2)] = true;
  } else positional.push(a);
}
const flag = n => typeof flags[n] === 'string' ? flags[n] : null;
const has = n => n in flags;
let _store = null;
const store = () => _store ??= new VaultStore(defaultVaultPath()); // lazy: help/doctor/connect create nothing
// M6: CLI saves append to <vault>/.onebrain-outbox.jsonl; the next API
// vault sync (manual or ONE_BRAIN_SYNC_INTERVAL_SEC timer) drains + flushes
// it to the private GitHub vault repo. A failed append never fails the save.
function queueForSync(item) {
  const row = appendItemToFileOutbox(store().root, item, renderMarkdown, process.env.ONE_BRAIN_VAULT_ID || 'local');
  if (row?.error) console.error(`Warning: saved locally, but could not queue for vault sync (${row.error}). Next API rebuild/sync will reconcile from the vault files.`);
  return row && !row.error ? 'queued' : 'local-only';
}
function out(o) { console.log(typeof o === 'string' ? o : JSON.stringify(o, null, 2)); }

// Env names doctor reports on. Names only — values are never printed.
const ENV_GROUPS = {
  core: ['ONE_BRAIN_VAULT', 'PORT', 'PUBLIC_BASE_URL', 'ONE_BRAIN_PAUSE_INGESTION', 'ONE_BRAIN_SYNC_INTERVAL_SEC'],
  githubOAuth: ['GITHUB_OAUTH_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_SECRET', 'GITHUB_OAUTH_REDIRECT_URI', 'SESSION_SECRET', 'ONE_BRAIN_OWNER_GITHUB_LOGINS', 'STAFF_GITHUB_LOGINS'],
  githubApp: ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_INSTALLATION_ID', 'GITHUB_WEBHOOK_SECRET', 'ONE_BRAIN_VAULT_REPO', 'ONE_BRAIN_VAULT_ID'],
  supabase: ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'],
  providers: ['GEMINI_API_KEY', 'GROQ_API_KEY'],
  billing: ['BILLING_PROVIDER', 'DODO_API_KEY', 'PADDLE_API_KEY', 'BILLING_WEBHOOK_SECRET', 'BILLING_PRODUCT_PLUS', 'BILLING_PRODUCT_PRO'],
  capture: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_ALLOWED_CHAT_IDS', 'TELEGRAM_OWNER_USER_ID'],
  mcp: ['MCP_AUDIENCE', 'OAUTH_AUTHORIZATION_SERVER'],
};
function envReport() {
  const report = {};
  for (const [group, names] of Object.entries(ENV_GROUPS)) {
    report[group] = {
      configured: names.filter(n => !!process.env[n]),
      missing: names.filter(n => !process.env[n]),
    };
  }
  return report;
}
const authConfigured = () => !!(process.env.GITHUB_OAUTH_CLIENT_ID || process.env.GITHUB_CLIENT_ID)
  && !!(process.env.GITHUB_OAUTH_CLIENT_SECRET || process.env.GITHUB_CLIENT_SECRET) && !!process.env.SESSION_SECRET;

// MCP client configs. Local = stdio server in this repo. Remote = POST /mcp
// with a Bearer PAT; the token itself is referenced by env-var name
// (--token-env), never printed or written into a config by this CLI.
function connectConfig(tool, remote, tokenEnv) {
  const mcpUrl = remote ? remote.replace(/\/$/, '') + (remote.replace(/\/$/, '').endsWith('/mcp') ? '' : '/mcp') : null;
  const authHeader = tokenEnv ? `\${env:${tokenEnv}}` : '<your-one-brain-token>';
  switch (tool) {
    case 'cursor':
      return remote
        ? { mcpServers: { 'one-brain': { url: mcpUrl, headers: { Authorization: `Bearer ${authHeader}` } } } }
        : { mcpServers: { 'one-brain': { command: 'node', args: [join(ROOT, 'apps/mcp/src/server.mjs')], env: { ONE_BRAIN_VAULT: resolve(defaultVaultPath()) } } } };
    case 'antigravity':
      return remote
        ? { mcpServers: { 'one-brain': { serverUrl: mcpUrl, headers: { Authorization: `Bearer ${authHeader}` } } } }
        : { mcpServers: { 'one-brain': { command: 'node', args: [join(ROOT, 'apps/mcp/src/server.mjs')], env: { ONE_BRAIN_VAULT: resolve(defaultVaultPath()) } } } };
    case 'claude-code':
      return remote
        ? {
            command: `claude mcp add --transport http one-brain ${mcpUrl} --header "Authorization: Bearer ${tokenEnv ? '$' + tokenEnv : '<your-one-brain-token>'}"`,
            json: { mcpServers: { 'one-brain': { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${authHeader}` } } } },
          }
        : {
            command: `claude mcp add one-brain --env ONE_BRAIN_VAULT=${resolve(defaultVaultPath())} -- node ${join(ROOT, 'apps/mcp/src/server.mjs')}`,
            json: { mcpServers: { 'one-brain': { command: 'node', args: [join(ROOT, 'apps/mcp/src/server.mjs')], env: { ONE_BRAIN_VAULT: resolve(defaultVaultPath()) } } } },
          };
    case 'codex':
      return remote
        ? [
            '# ~/.codex/config.toml',
            '[mcp_servers.one-brain]',
            `url = "${mcpUrl}"`,
            tokenEnv ? `bearer_token_env_var = "${tokenEnv}"` : '# bearer_token_env_var = "ONE_BRAIN_TOKEN"  # set this env var to your PAT',
          ].join('\n')
        : [
            '# ~/.codex/config.toml',
            '[mcp_servers.one-brain]',
            'command = "node"',
            `args = ["${join(ROOT, 'apps/mcp/src/server.mjs')}"]`,
            '',
            '[mcp_servers.one-brain.env]',
            `ONE_BRAIN_VAULT = "${resolve(defaultVaultPath())}"`,
          ].join('\n');
    default:
      return null;
  }
}

const HELP = `One Brain CLI
  doctor                                    env names configured/missing (never values), vault status
  connect [--tool cursor|antigravity|claude-code|codex] [--remote <url>] [--token-env NAME]
          [--write <mcp-config.json>]       (dry run without --write; existing file backed up to .bak)
  search <query> [--project slug]
  save --title T --body B [--project slug]
  pull|context --project slug [--query q] [--budget n] [--write-agents]
      pull prints a context pack; --write-agents writes AGENTS.one-brain.md for review (never merges into AGENTS.md itself)
  digest [--days n]                         weekly digest (Markdown) grouped by project
  export [--out one-brain-vault.tar]        tar archive of the vault Markdown
  collect-entire --repo <exact repo root> [--project slug]
Vault: ONE_BRAIN_VAULT env or ./vault-data`;
switch (cmd) {
  case undefined: case 'help': case '--help': case '-h': out(HELP); break;
  case 'doctor': {
    const vault = defaultVaultPath();
    const exists = existsSync(vault);
    out({
      ok: true, node: process.version, vaultExists: exists,
      vault: exists ? new VaultStore(vault, { create: false }).status() : null,
      mode: authConfigured() ? 'auth configured (GitHub OAuth + session)' : 'local mode (no auth env; loopback only)',
      mcpServer: join(ROOT, 'apps/mcp/src/server.mjs'),
      api: 'node apps/api/src/server.mjs (127.0.0.1 default; local mode until GitHub OAuth env is set)',
      entire: 'collector reads refs/entire/checkpoints/* metadata only; Entire itself unchanged',
      env: envReport(),
      activation: 'Code for Phases 2-5 is in this repo; going live is env/accounts only — see docs/ACTIVATION.md. Nothing is live until those accounts exist.',
    });
    break;
  }
  case 'connect': {
    const tool = flag('tool');
    const remote = flag('remote');
    const tokenEnv = flag('token-env');
    const target = flag('write');
    if (tool) {
      const config = connectConfig(tool, remote, tokenEnv);
      if (!config) { console.error(`Unknown --tool: ${tool}. Use cursor, antigravity, claude-code or codex.`); process.exit(2); }
      if (target && typeof config === 'object' && !config.command) {
        let existing = {};
        if (existsSync(target)) {
          try { existing = JSON.parse(readFileSync(target, 'utf8')); }
          catch { console.error('Existing config is not valid JSON; refusing to overwrite.'); process.exit(1); }
          copyFileSync(target, target + '.bak');
        }
        existing.mcpServers = { ...(existing.mcpServers || {}), ...config.mcpServers };
        mkdirSync(dirname(resolve(target)), { recursive: true });
        writeFileSync(target, JSON.stringify(existing, null, 2) + '\n');
        out(`Wrote one-brain MCP config (${tool}) to ${target}${existsSync(target + '.bak') ? ' (backup: ' + target + '.bak)' : ''}`);
        break;
      }
      out(`# One Brain MCP config for ${tool}${remote ? ' (remote)' : ' (local stdio)'}`);
      if (typeof config === 'string') out(config);
      else if (config.command) { out(config.command); out(config.json); }
      else out(config);
      if (remote && !tokenEnv) out('# Create a token in Settings -> Tokens, then re-run with --token-env ONE_BRAIN_TOKEN (the token value is never printed).');
      break;
    }
    const config = { mcpServers: { 'one-brain': { command: 'node', args: [join(ROOT, 'apps/mcp/src/server.mjs')], env: { ONE_BRAIN_VAULT: resolve(defaultVaultPath()) } } } };
    if (!target) { out('Dry run only. Re-run with --write <path-to-mcp-config.json> to write this config:'); out(config); break; }
    let existing = {};
    if (existsSync(target)) {
      try { existing = JSON.parse(readFileSync(target, 'utf8')); }
      catch { console.error('Existing config is not valid JSON; refusing to overwrite.'); process.exit(1); }
      copyFileSync(target, target + '.bak');
    }
    existing.mcpServers = { ...(existing.mcpServers || {}), ...config.mcpServers };
    mkdirSync(dirname(resolve(target)), { recursive: true });
    writeFileSync(target, JSON.stringify(existing, null, 2) + '\n');
    out(`Wrote one-brain MCP config to ${target}${existsSync(target + '.bak') ? ' (backup: ' + target + '.bak)' : ''}`);
    break;
  }
  case 'search': out(store().search(positional.join(' '), { project: flag('project') }).map(r => ({ id: r.item.id, title: r.item.title, score: Number(r.score.toFixed(3)), why: r.why }))); break;
  case 'save': {
    const title = flag('title') || positional[0] || 'Note'; const body = flag('body') || positional.slice(1).join(' ');
    const saved = store().save({ kind: 'note', title, body, project: flag('project') });
    out({ saved, syncOutbox: queueForSync(saved) }); break;
  }
  case 'pull': case 'context': {
    const project = flag('project') || positional[0] || null;
    const pack = store().context({ project, query: flag('query') || '', tokenBudget: Number(flag('budget') || 2000) });
    if (has('write-agents')) { writeFileSync(join(process.cwd(), 'AGENTS.one-brain.md'), pack.markdown); out('Wrote AGENTS.one-brain.md (review before merging into AGENTS.md)'); }
    else out(pack.markdown); break;
  }
  case 'digest': {
    const days = Math.max(1, Math.min(Number(flag('days') || 7), 90));
    out(weeklyDigest(store().list(), { days }).markdown);
    break;
  }
  case 'export': {
    const target = resolve(flag('out') || positional[0] || 'one-brain-vault.tar');
    const items = store().list();
    const files = items.map(item => ({ name: item.path || `knowledge/${item.id}.md`, content: renderMarkdown(item) }));
    files.push({ name: 'README-export.md', content: `# One Brain export\n\nExported ${new Date().toISOString()}. ${items.length} Markdown items, exactly as stored in your vault.\n` });
    writeFileSync(target, buildTar(files));
    out(`Wrote ${items.length} item(s) to ${target}`);
    break;
  }
  case 'collect-entire': {
    const repo = flag('repo') || positional[0]; const r = collectEntire(repo, { project: flag('project') });
    out({ ok: r.ok, message: r.message, saved: r.notes.map(n => { const item = store().save(n); queueForSync(item); return item.id; }) }); break;
  }
  default: console.error(`Unknown command: ${cmd}\n\n${HELP}`); process.exit(2);
}

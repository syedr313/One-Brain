// GitHub connect + automatic private vault repo creation.
// Uses a GitHub App user-to-server token (repository_creation permission).
// The user token lives in memory for this call only: it is never returned,
// logged, or persisted. Installation ownership is verified via the API —
// an installation_id from a redirect is a hint, never trusted.
function coded(code, message) { return Object.assign(new Error(message || code), { code }); }

export const VAULT_REPO_NAME = 'one-brain-vault';
export const VAULT_FALLBACK = {
  createUrl: 'https://github.com/new?name=one-brain-vault&visibility=private',
  instructions: [
    'Create the repository: open the link, keep visibility Private, tick "Add a README file", then Create repository.',
    'Click Connect GitHub again and install/authorize the One Brain GitHub App.',
    'When GitHub asks which repositories, select only that repo (one-brain-vault).',
    'Return here and click Connect again — One Brain verifies it is private and selected.',
  ],
};
export function vaultFallback(reason) {
  return { ok: false, fallback: { ...VAULT_FALLBACK, reason: reason || 'create_failed' } };
}

const GH = (token) => ({
  authorization: `Bearer ${token}`,
  accept: 'application/vnd.github+json',
  'x-github-api-version': '2022-11-28',
  'user-agent': 'one-brain',
  'content-type': 'application/json',
});
async function gh(fetchFn, token, path, opts = {}) {
  const res = await fetchFn(`https://api.github.com${path}`, { ...opts, headers: GH(token) });
  let json = null;
  try { json = await res.json(); } catch { /* below */ }
  return { res, json };
}

export async function connectGitHubVault({
  fetchFn = fetch, userToken, installationIdHint = null, repoName = VAULT_REPO_NAME,
} = {}) {
  if (!userToken) throw coded('github_token_missing', 'No GitHub user token for connect flow.');
  const me = await gh(fetchFn, userToken, '/user');
  if (!me.res.ok || !me.json?.login)
    throw coded('github_user_failed', `Could not read GitHub user (HTTP ${me.res.status}).`);
  const login = me.json.login;

  // Paginate (per_page=100): a user in many orgs must not lose their
  // personal installation off page 1.
  const installations = [];
  for (let page = 1; ; page++) {
    const inst = await gh(fetchFn, userToken, `/user/installations?per_page=100&page=${page}`);
    if (!inst.res.ok) throw coded('github_installations_failed', `Could not list GitHub App installations (HTTP ${inst.res.status}).`);
    const batch = inst.json?.installations || [];
    installations.push(...batch);
    const total = Number(inst.json?.total_count);
    if (!batch.length || (Number.isFinite(total) ? installations.length >= total : batch.length < 100)) break;
  }
  let installation = null;
  if (installationIdHint != null && installationIdHint !== '') {
    installation = installations.find(i => String(i.id) === String(installationIdHint)) || null;
    if (!installation)
      throw coded('installation_not_owned',
        'That GitHub App installation does not belong to the signed-in user. Refusing to trust the redirect installation_id.');
  } else {
    // Prefer the user's PERSONAL installation over an org installation:
    // the vault must live in the user's own account.
    installation = installations.find(i =>
      String(i.account?.login || '').toLowerCase() === login.toLowerCase()
      && (!i.account?.type || i.account.type === 'User'))
      || installations.find(i => String(i.account?.login || '').toLowerCase() === login.toLowerCase())
      || installations[0] || null;
  }
  if (!installation) return vaultFallback('app_not_installed');

  const listSelected = async () => {
    const repos = [];
    for (let page = 1; ; page++) {
      const r = await gh(fetchFn, userToken,
        `/user/installations/${encodeURIComponent(installation.id)}/repositories?per_page=100&page=${page}`);
      if (!r.res.ok) throw coded('github_repos_failed', `Could not list installation repositories (HTTP ${r.res.status}).`);
      const batch = r.json?.repositories || [];
      repos.push(...batch);
      const total = Number(r.json?.total_count);
      if (!batch.length || (Number.isFinite(total) ? repos.length >= total : batch.length < 100)) break;
    }
    return repos;
  };
  let selected = await listSelected();
  // GitHub repo names are case-insensitive: One-Brain-Vault IS the vault.
  let repo = selected.find(r => String(r.name || '').toLowerCase() === String(repoName).toLowerCase()
    && String(r.owner?.login || login).toLowerCase() === login.toLowerCase()) || null;

  if (!repo) {
    // Try automatic creation (GitHub App repository_creation permission).
    const created = await gh(fetchFn, userToken, '/user/repos', {
      method: 'POST',
      body: JSON.stringify({
        name: repoName, private: true, auto_init: true,
        description: 'One Brain private vault (Markdown source of truth)',
      }),
    });
    if (!created.res.ok || !created.json?.full_name) return vaultFallback('create_failed');
    repo = created.json;
    selected = await listSelected();
    const isSelected = selected.some(r => String(r.id) === String(repo.id)
      || String(r.full_name || '').toLowerCase() === String(repo.full_name || '').toLowerCase());
    if (!isSelected) return vaultFallback('repo_not_selected');
    repo = selected.find(r => String(r.id) === String(repo.id)) || repo;
  }

  if (repo.private !== true)
    throw coded('vault_public',
      `Vault repo ${repo.full_name} is not private. One Brain refuses to sync a brain into a public repository — make it private first.`);
  return {
    ok: true,
    githubLogin: login,
    vault: {
      owner: repo.owner?.login || login,
      repo: repo.name,
      // Normalized lowercase: mapping full_name is the lookup key.
      fullName: String(repo.full_name || `${repo.owner?.login || login}/${repo.name}`).toLowerCase(),
      repoId: repo.id ?? null,
      installationId: installation.id,
      private: true,
      verifiedAt: new Date().toISOString(),
    },
  };
}

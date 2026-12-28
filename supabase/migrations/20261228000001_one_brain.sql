-- One Brain Phase 0+1 schema. NOT applied anywhere yet.
-- GitHub Markdown vault = source of truth; Postgres = rebuildable index.
create extension if not exists pgcrypto;
create extension if not exists vector;

create table public.vaults(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  installation_id bigint, repo_id bigint, repo_full_name text,
  unique(user_id, repo_id),
  last_indexed_commit text, state text not null default 'active'
    check(state in ('active','paused','revoked')),
  created_at timestamptz not null default now());
create table public.projects(
  id uuid primary key default gen_random_uuid(),
  vault_id uuid not null references public.vaults(id) on delete cascade,
  slug text not null, name text not null, goal text default '',
  created_at timestamptz not null default now(), unique(vault_id,slug), unique(vault_id,id));
create table public.items(
  id text not null, vault_id uuid not null references public.vaults(id) on delete cascade,
  kind text not null check(kind in ('knowledge','note','decision','project','link-card','session-note')),
  status text not null default 'inbox',
  title text not null, body text not null default '', source_url text, platform text,
  path text not null check(path !~ '(^|/)\.\.(/|$)' and path !~ '^/' and length(path) < 500),
  blob_sha text, superseded_by text,
  captured_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key(vault_id,id), unique(vault_id,path),
  foreign key(vault_id,superseded_by) references public.items(vault_id,id) on delete set null);
create table public.chunks(
  id bigserial primary key, vault_id uuid not null, item_id text not null,
  content text not null, embedding vector(1024),
  tsv tsvector generated always as (to_tsvector('simple',content)) stored,
  foreign key(vault_id,item_id) references public.items(vault_id,id) on delete cascade);
create index chunks_tsv_idx on public.chunks using gin(tsv);
create table public.item_projects(
  vault_id uuid not null, item_id text not null, project_id uuid not null,
  primary key(vault_id,item_id,project_id),
  foreign key(vault_id,item_id) references public.items(vault_id,id) on delete cascade,
  foreign key(vault_id,project_id) references public.projects(vault_id,id) on delete cascade);
create table public.item_links(
  vault_id uuid not null, from_id text not null, to_id text not null,
  relation text not null check(relation in ('related_to','applies_to','derived_from','supports','contradicts','supersedes','used_in')),
  primary key(vault_id,from_id,to_id,relation),
  foreign key(vault_id,from_id) references public.items(vault_id,id) on delete cascade,
  foreign key(vault_id,to_id) references public.items(vault_id,id) on delete cascade);
create table public.ingestions(
  id uuid primary key default gen_random_uuid(),
  vault_id uuid not null references public.vaults(id) on delete cascade,
  source_url text, platform text, status text not null default 'queued',
  item_id text, error_code text, created_at timestamptz not null default now(),
  foreign key(vault_id,item_id) references public.items(vault_id,id) on delete set null);
create table public.outbox(
  id bigserial primary key, vault_id uuid not null references public.vaults(id) on delete cascade,
  operation text not null, payload jsonb not null, state text not null default 'pending',
  attempts int not null default 0, created_at timestamptz not null default now());
create table public.api_tokens(
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null, token_hash text not null, scopes text[] not null default '{}',
  last_used_at timestamptz, expires_at timestamptz, revoked_at timestamptz,
  created_at timestamptz not null default now());
create table public.usage_events(
  id bigserial primary key, user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null, units numeric not null default 1, cost_usd numeric,
  created_at timestamptz not null default now());
create table public.audit_log(
  id bigserial primary key, user_id uuid references auth.users(id) on delete set null,
  vault_id uuid references public.vaults(id) on delete set null, action text not null,
  detail jsonb not null default '{}', created_at timestamptz not null default now());

-- RLS: every vault-scoped row only visible to the vault owner.
-- DIRECT-WRITE BYPASS MITIGATION: authenticated users get SELECT-only
-- policies below. All writes go through the API (service role), which must
-- always filter by vault_id, redact secrets, and validate paths/ids in core.
-- Service role bypasses RLS, so tenant-isolation tests per endpoint are
-- mandatory before launch; never expose the service key to clients.
alter table public.vaults enable row level security;
alter table public.projects enable row level security;
alter table public.items enable row level security;
alter table public.chunks enable row level security;
alter table public.item_projects enable row level security;
alter table public.item_links enable row level security;
alter table public.ingestions enable row level security;
alter table public.outbox enable row level security;
alter table public.api_tokens enable row level security;
alter table public.usage_events enable row level security;
alter table public.audit_log enable row level security;

create policy vaults_owner on public.vaults for select using(user_id=auth.uid());
-- Helper predicate repeated per table (service-role bypasses RLS: the API
-- must still always filter by vault_id; see docs/SECURITY.md).
create policy projects_owner on public.projects for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy items_owner on public.items for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy chunks_owner on public.chunks for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy item_projects_owner on public.item_projects for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy item_links_owner on public.item_links for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy ingestions_owner on public.ingestions for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy outbox_owner on public.outbox for select
  using(exists(select 1 from public.vaults v where v.id=vault_id and v.user_id=auth.uid()));
create policy tokens_owner on public.api_tokens for select using(user_id=auth.uid());
create policy usage_owner on public.usage_events for select using(user_id=auth.uid());
create policy audit_owner on public.audit_log for select using(user_id=auth.uid());

revoke insert, update, delete on public.vaults, public.projects, public.items,
  public.chunks, public.item_projects, public.item_links, public.ingestions,
  public.outbox, public.api_tokens, public.usage_events, public.audit_log
  from authenticated, anon;

-- One Brain multi-tenant durable store (apply AFTER migrations 1+2).
-- Authoritative API/Worker state lives here via PostgREST (service role,
-- server-side only). Every tenant table is keyed by user_id text (Google
-- sub / GitHub id / local-dev id are not all UUIDs) + record_id, with the
-- full record in data jsonb and typed columns for lookup/indexes.
-- RLS: authenticated users SELECT only their own rows; all writes go
-- through the API service role, which always filters by user_id.

create table if not exists public.app_users(
  user_id text not null, record_id text not null,
  email text, provider text, data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create table if not exists public.vault_mappings(
  user_id text not null, record_id text not null default 'vault',
  full_name text, installation_id text, repo_id text,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create unique index if not exists vault_mappings_full_name_idx
  on public.vault_mappings(full_name) where full_name is not null;
create index if not exists vault_mappings_installation_idx
  on public.vault_mappings(installation_id);
create table if not exists public.tenant_items(
  user_id text not null, record_id text not null,
  kind text, status text, title text, path text,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create index if not exists tenant_items_user_status_idx
  on public.tenant_items(user_id, status);
create table if not exists public.tenant_projects(
  user_id text not null, record_id text not null, slug text,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create table if not exists public.ingestion_jobs(
  user_id text not null, record_id text not null,
  status text, item_id text, data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create table if not exists public.billing_events(
  user_id text not null, record_id text not null, event_type text,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create table if not exists public.entitlements(
  user_id text not null, record_id text not null default 'entitlement',
  plan text, status text, data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id));
create table if not exists public.webhook_dedupe(
  user_id text not null default 'system', record_id text not null,
  provider text not null, delivery_id text not null,
  data jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key(user_id, record_id), unique(provider, delivery_id));

-- Tenant columns on pre-existing tables. Migrations 1+2 were never applied
-- to a live project (see docs/ACTIVATION.md); if yours was, back up first.
-- user_id becomes text (tenant ids are not all UUIDs) and auth.users FKs
-- are dropped: app_users is the user record, RLS still scopes by auth.uid().
-- Drop every RLS policy on the tables whose user_id changes type (and on
-- item_links/outbox, recreated text-safe below) BEFORE the type change:
-- Postgres refuses ALTER COLUMN TYPE while a policy depends on the column
-- (tokens_owner/usage_owner/audit_owner compare user_id = auth.uid()).
do $$
declare pol record;
begin
  for pol in
    select policyname, tablename from pg_policies
    where schemaname = 'public'
      and tablename in ('api_tokens','usage_events','audit_log','item_links','outbox')
  loop
    execute format('drop policy if exists %I on public.%I', pol.policyname, pol.tablename);
  end loop;
end $$;
do $$
declare c record;
begin
  for c in
    select conname, relname from pg_constraint
    join pg_class on pg_class.oid = conrelid
    join pg_namespace on pg_namespace.oid = pg_class.relnamespace
    where pg_namespace.nspname = 'public' and contype = 'f'
      and relname in ('api_tokens','usage_events','audit_log')
      and pg_get_constraintdef(pg_constraint.oid) like '%(user_id)%'
  loop
    execute format('alter table public.%I drop constraint %I', c.relname, c.conname);
  end loop;
end $$;
alter table public.api_tokens alter column user_id type text using user_id::text;
alter table public.usage_events alter column user_id type text using user_id::text;
alter table public.audit_log alter column user_id type text using user_id::text;

alter table public.item_links drop constraint if exists item_links_pkey;
alter table public.item_links add column if not exists user_id text;
alter table public.item_links add column if not exists record_id text;
alter table public.item_links add column if not exists data jsonb not null default '{}';
alter table public.item_links add column if not exists updated_at timestamptz not null default now();
alter table public.item_links alter column vault_id drop not null;
create unique index if not exists item_links_tenant_idx
  on public.item_links(user_id, record_id);

alter table public.api_tokens add column if not exists record_id text;
alter table public.api_tokens add column if not exists data jsonb not null default '{}';
alter table public.api_tokens add column if not exists updated_at timestamptz not null default now();
create unique index if not exists api_tokens_tenant_record_idx
  on public.api_tokens(user_id, record_id);
create unique index if not exists api_tokens_hash_idx
  on public.api_tokens(token_hash);

alter table public.usage_events add column if not exists record_id text;
alter table public.usage_events add column if not exists data jsonb not null default '{}';
alter table public.usage_events add column if not exists updated_at timestamptz not null default now();
create unique index if not exists usage_events_tenant_record_idx
  on public.usage_events(user_id, record_id);

alter table public.outbox add column if not exists user_id text;
alter table public.outbox add column if not exists record_id text;
alter table public.outbox add column if not exists data jsonb not null default '{}';
alter table public.outbox alter column vault_id drop not null;
create unique index if not exists outbox_tenant_record_idx
  on public.outbox(user_id, record_id);

alter table public.audit_log add column if not exists record_id text;
alter table public.audit_log add column if not exists data jsonb not null default '{}';
alter table public.audit_log add column if not exists updated_at timestamptz not null default now();
create unique index if not exists audit_log_tenant_record_idx
  on public.audit_log(user_id, record_id);

-- RLS on every tenant table; owner-select only, no client writes.
-- ALL pre-existing policies on these tables are dropped first (the old
-- vault-scoped policies on item_links/outbox and uuid-typed policies on
-- api_tokens/usage_events/audit_log must not survive alongside the new
-- text-safe owner policy). Legacy vault tables (vaults/projects/items/
-- chunks/item_projects/ingestions/webhook_events) keep their vault-scoped
-- policies; the API never reads them.
do $$
declare t text; pol record;
begin
  foreach t in array array['app_users','vault_mappings','tenant_items',
    'tenant_projects','ingestion_jobs','billing_events','entitlements',
    'webhook_dedupe','item_links','api_tokens','usage_events','outbox',
    'audit_log']
  loop
    execute format('alter table public.%I enable row level security', t);
    for pol in
      select policyname from pg_policies
      where schemaname = 'public' and tablename = t
    loop
      execute format('drop policy if exists %I on public.%I', pol.policyname, t);
    end loop;
    execute format(
      'create policy %I on public.%I for select using (user_id = auth.uid()::text)',
      t || '_owner_select', t);
    execute format('revoke insert, update, delete on public.%I from authenticated, anon', t);
  end loop;
end $$;
-- NOTE (real-Postgres verification): no psql/docker was available in the
-- build environment, so this migration is covered by a static SQL test
-- (tests/reviewer-fixes.test.mjs) + the enforcing fake-supabase, NOT by a
-- live Postgres run. Before first production apply, run migrations 1-3
-- against a throwaway Supabase/Postgres and exercise PostgREST upserts
-- (on_conflict=user_id,record_id) per table. If duplicate non-null
-- (user_id,record_id) pairs already exist, unique-index creation fails
-- loudly: dedupe those rows first, never drop the index to partial.

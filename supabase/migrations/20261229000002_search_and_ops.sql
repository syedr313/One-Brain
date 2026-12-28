-- One Brain Phases 2-5: hybrid search RPC, ops tables, indexes.
-- Apply AFTER 20261228000001_one_brain.sql (Supabase SQL editor or CLI).
-- NOT applied anywhere yet — see docs/ACTIVATION.md.
-- Invariants carried from migration 1:
--   * GitHub Markdown vault = source of truth; Postgres = rebuildable index.
--   * RLS on every table; authenticated users are SELECT-only, vault-scoped
--     via vaults.user_id = auth.uid(). All writes go through the API
--     (service role), which must always filter by vault_id.

-- ---- Column additions (idempotent) -----------------------------------------
alter table public.items add column if not exists topics text[] not null default '{}';
alter table public.ingestions add column if not exists attempts int not null default 0;
alter table public.ingestions add column if not exists updated_at timestamptz not null default now();
alter table public.outbox add column if not exists last_error text;
alter table public.outbox add column if not exists updated_at timestamptz not null default now();
alter table public.usage_events add column if not exists vault_id uuid
  references public.vaults(id) on delete set null;
-- H7: PATs are bound to one vault (handler rejects a token whose vault_id
-- differs from the deployment vault). Nullable for pre-existing rows:
-- backfill before enforcing, e.g.
--   update public.api_tokens t set vault_id = v.id
--   from public.vaults v where v.user_id = t.user_id and t.vault_id is null;
-- (single-vault-per-user assumption; review multi-vault rows manually,
-- then consider `alter column vault_id set not null` in a later migration.)
alter table public.api_tokens add column if not exists vault_id uuid
  references public.vaults(id) on delete cascade;

-- ---- Webhook deliveries (dedupe + audit trail) ------------------------------
create table if not exists public.webhook_events(
  id bigserial primary key,
  provider text not null check(provider in ('github','billing','telegram')),
  delivery_id text not null,
  event_type text,
  vault_id uuid references public.vaults(id) on delete set null,
  payload jsonb not null default '{}',
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique(provider, delivery_id));
alter table public.webhook_events enable row level security;
-- Vault-scoped read for the owner; rows with no vault are service-role only.
create policy webhook_events_owner on public.webhook_events for select
  using(vault_id is not null and exists(
    select 1 from public.vaults v where v.id = vault_id and v.user_id = auth.uid()));
revoke insert, update, delete on public.webhook_events from authenticated, anon;

-- ---- Indexes ------------------------------------------------------------------
create index if not exists items_vault_status_idx
  on public.items(vault_id, status);
create index if not exists items_vault_captured_idx
  on public.items(vault_id, captured_at desc);
create index if not exists chunks_vault_idx
  on public.chunks(vault_id, item_id);
-- chunks.tsv gin index already created in migration 1 (chunks_tsv_idx).
create index if not exists chunks_tsv_gin_idx
  on public.chunks using gin(tsv);
-- Vector ANN index (pgvector HNSW, cosine). Safe to skip on old pgvector:
-- exact search still works, just slower.
create index if not exists chunks_embedding_hnsw_idx
  on public.chunks using hnsw(embedding vector_cosine_ops);
create index if not exists outbox_vault_state_idx
  on public.outbox(vault_id, state, created_at);
create index if not exists ingestions_vault_status_idx
  on public.ingestions(vault_id, status, created_at desc);
create index if not exists api_tokens_user_active_idx
  on public.api_tokens(user_id) where revoked_at is null;
create index if not exists api_tokens_vault_active_idx
  on public.api_tokens(vault_id) where revoked_at is null;
create index if not exists usage_events_user_created_idx
  on public.usage_events(user_id, created_at desc);
create index if not exists usage_events_vault_created_idx
  on public.usage_events(vault_id, created_at desc);
create index if not exists audit_log_vault_created_idx
  on public.audit_log(vault_id, created_at desc);
create index if not exists webhook_events_received_idx
  on public.webhook_events(provider, received_at desc);

-- ---- Hybrid search RPC ----------------------------------------------------------
-- Reciprocal Rank Fusion over keyword (tsvector) + vector (pgvector cosine)
-- chunk rankings, rolled up to items. p_vault_id is MANDATORY: the function
-- raises without it, and every branch filters by it. Superseded and archived
-- items are excluded. SECURITY INVOKER (default): RLS applies to the caller,
-- so an authenticated user can only ever search their own vault; the API's
-- service-role calls rely on the p_vault_id filter, tested per endpoint.
create or replace function public.hybrid_search(
  p_vault_id uuid,
  p_query text,
  p_embedding vector(1024) default null,
  p_project_slug text default null,
  p_limit int default 20
)
returns table(
  id text, title text, kind text, status text, source_url text,
  score double precision, snippet text
)
language plpgsql
stable
as $$
begin
  if p_vault_id is null then
    raise exception 'vault_id is required' using errcode = '22004';
  end if;
  return query
  with eligible as (
    select i.id, i.title, i.kind, i.status, i.source_url, i.body
    from public.items i
    where i.vault_id = p_vault_id
      and i.status <> 'archived'
      and i.superseded_by is null
      and (p_project_slug is null or exists (
        select 1
        from public.item_projects ip
        join public.projects pr
          on pr.vault_id = ip.vault_id and pr.id = ip.project_id
        where ip.vault_id = p_vault_id
          and ip.item_id = i.id
          and pr.slug = p_project_slug))
  ),
  keyword as (
    select c.item_id,
           row_number() over (order by ts_rank(c.tsv, q) desc) as rank
    from public.chunks c
    cross join plainto_tsquery('simple', coalesce(p_query, '')) as q
    where c.vault_id = p_vault_id
      and coalesce(p_query, '') <> ''
      and c.tsv @@ q
  ),
  vector_hits as (
    select c.item_id,
           row_number() over (order by c.embedding <=> p_embedding) as rank
    from public.chunks c
    where c.vault_id = p_vault_id
      and p_embedding is not null
      and c.embedding is not null
  ),
  fused as (
    select item_id, sum(1.0 / (60 + rank)) as rrf
    from (
      select item_id, rank from keyword
      union all
      select item_id, rank from vector_hits
    ) hits
    group by item_id
  )
  select e.id, e.title, e.kind, e.status, e.source_url,
         f.rrf::double precision as score,
         left(e.body, 240) as snippet
  from fused f
  join eligible e on e.id = f.item_id
  order by f.rrf desc
  limit greatest(1, least(coalesce(p_limit, 20), 50));
end;
$$;

revoke execute on function public.hybrid_search(uuid, text, vector, text, int) from anon;
grant execute on function public.hybrid_search(uuid, text, vector, text, int)
  to authenticated, service_role;

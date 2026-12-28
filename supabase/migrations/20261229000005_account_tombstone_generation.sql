-- Migration 5: durable account-deletion tombstone + account generation.
--
-- Account deletion no longer deletes the app_users row. It is retained as
-- a tombstone: deleted_at set, generation kept, email/provider PII
-- cleared by the application. Every durable write / job completion checks
-- deleted_at + expected generation against this row at write time, so a
-- queued job or gated save completing in another isolate after deletion
-- cannot resurrect rows. Re-registration (login upsert) increments
-- generation and clears deleted_at, which also invalidates every
-- pre-deletion queue message stamped with the old generation.
alter table public.app_users
  add column if not exists deleted_at timestamptz;
alter table public.app_users
  add column if not exists generation bigint not null default 1;

-- Backfill generation/deleted_at from the JSON record where present
-- (rows written by builds that already stamped them in data).
update public.app_users
set generation = coalesce(nullif(data->>'generation', '')::bigint, generation),
    deleted_at = coalesce(deleted_at, nullif(data->>'deletedAt', '')::timestamptz)
where data ? 'generation' or data ? 'deletedAt';

alter table public.app_users
  drop constraint if exists app_users_generation_positive;
alter table public.app_users
  add constraint app_users_generation_positive check (generation >= 1);

-- Tombstone lookups are by primary key (user_id, record_id); this partial
-- index only helps operator queries over deleted accounts.
create index if not exists app_users_deleted_idx
  on public.app_users(deleted_at) where deleted_at is not null;

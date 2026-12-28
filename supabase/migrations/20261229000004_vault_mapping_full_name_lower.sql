-- Migration 4: vault_mappings.full_name is the webhook/verify lookup key
-- and GitHub owner/repo names are case-insensitive. Normalize existing
-- rows to lowercase (column + JSON data) to match the application, which
-- now stores and queries full_name lowercase only. If two rows differ
-- only by case, the unique full_name index fails this migration loudly —
-- resolve the duplicate claim manually, then re-apply.
update public.vault_mappings
set full_name = lower(full_name),
    data = jsonb_set(coalesce(data, '{}'::jsonb), '{fullName}',
                     to_jsonb(lower(full_name)), true)
where full_name is not null
  and full_name <> lower(full_name);

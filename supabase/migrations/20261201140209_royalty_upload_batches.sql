create table soundpub.royalty_upload_batches (
  id uuid primary key,
  actor_id uuid not null,
  filename text not null,
  original_filename text not null,
  replace_existing boolean not null default false,
  replace_mode text not null,
  status text not null default 'pending' check (status in ('pending', 'ready', 'completed')),
  revision integer not null default 1 check (revision > 0),
  row_count integer not null default 0 check (row_count >= 0),
  error_count integer not null default 0 check (error_count >= 0),
  rows jsonb not null default '[]'::jsonb check (jsonb_typeof(rows) = 'array'),
  errors jsonb not null default '[]'::jsonb check (jsonb_typeof(errors) = 'array'),
  result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table soundpub.royalty_upload_batches enable row level security;
revoke all on soundpub.royalty_upload_batches from public, anon, authenticated;
grant select, insert, update on soundpub.royalty_upload_batches to service_role;
create index royalty_upload_batches_actor_history_idx
  on soundpub.royalty_upload_batches (actor_id, status desc, created_at desc, id);

create function soundpub.finalize_royalty_upload_batch(
  p_batch_id uuid,
  p_actor_id uuid,
  p_revision integer,
  p_rows jsonb,
  p_idempotency_key text
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  batch soundpub.royalty_upload_batches%rowtype;
  commit_result jsonb;
begin
  if p_idempotency_key is null or p_idempotency_key !~ '^[0-9a-fA-F]{64}$' then
    raise exception 'Invalid idempotency key';
  end if;

  select * into batch
  from soundpub.royalty_upload_batches
  where id = p_batch_id
  for update;

  if not found then
    raise exception 'Royalty upload batch not found';
  end if;
  if batch.actor_id is distinct from p_actor_id then
    raise exception 'Royalty upload batch owner mismatch';
  end if;
  if batch.revision is distinct from p_revision then
    raise exception 'Royalty upload batch revision mismatch';
  end if;
  if batch.status = 'completed' then
    return batch.result;
  end if;
  if batch.status <> 'ready' or batch.error_count <> 0 then
    raise exception 'Royalty upload batch not ready';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'Royalty upload rows must be an array';
  end if;
  if jsonb_array_length(p_rows) <> batch.row_count then
    raise exception 'Royalty upload row count differs from batch';
  end if;

  commit_result := soundpub.commit_royalty_upload(
    p_rows,
    p_actor_id,
    batch.filename,
    batch.original_filename,
    batch.replace_existing,
    batch.replace_mode,
    p_idempotency_key
  );
  if commit_result is null or commit_result->>'success' is distinct from 'true' then
    raise exception 'Royalty upload commit failed: %', coalesce(commit_result::text, 'null');
  end if;

  update soundpub.royalty_upload_batches
  set status = 'completed', result = commit_result,
      rows = '[]'::jsonb, errors = '[]'::jsonb, updated_at = now()
  where id = p_batch_id;

  return commit_result;
end;
$$;

revoke all on function soundpub.finalize_royalty_upload_batch(uuid, uuid, integer, jsonb, text)
  from public, anon, authenticated;
grant execute on function soundpub.finalize_royalty_upload_batch(uuid, uuid, integer, jsonb, text)
  to service_role;

notify pgrst, 'reload schema';

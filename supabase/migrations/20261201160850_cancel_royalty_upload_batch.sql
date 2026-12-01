alter table soundpub.royalty_upload_batches
  drop constraint royalty_upload_batches_status_check,
  add constraint royalty_upload_batches_status_check
    check (status in ('pending', 'ready', 'completed', 'cancelled')),
  add constraint royalty_upload_batches_cancelled_payload_check
    check (status <> 'cancelled' or (
      rows = '[]'::jsonb and errors = '[]'::jsonb
      and row_count = 0 and error_count = 0 and result is null
    ));

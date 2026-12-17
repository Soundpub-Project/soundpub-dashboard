BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE soundpub.releases
  DROP CONSTRAINT releases_status_check,
  ADD CONSTRAINT releases_status_check CHECK (
    status IN ('pending', 'pending_paid', 'processing', 'migrating', 'revision_submitted',
               'active', 'rejected', 'draft', 'inactive')
  );

NOTIFY pgrst, 'reload schema';
COMMIT;

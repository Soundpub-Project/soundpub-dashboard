BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE soundpub.copyright_contracts
  ADD COLUMN IF NOT EXISTS contract_sequence integer,
  ADD COLUMN IF NOT EXISTS contract_month_roman text,
  ADD COLUMN IF NOT EXISTS contract_code text,
  ADD COLUMN IF NOT EXISTS contract_year integer;

NOTIFY pgrst, 'reload schema';
COMMIT;

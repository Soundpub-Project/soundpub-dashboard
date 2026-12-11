BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION soundpub.enforce_release_date_notice()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  earliest_date date := (statement_timestamp() AT TIME ZONE 'Asia/Jakarta')::date + 7;
BEGIN
  IF current_user NOT IN ('anon', 'authenticated') THEN
    RETURN NEW;
  END IF;
  IF NEW.release_date IS NULL THEN
    RAISE EXCEPTION 'Tanggal rilis wajib diisi.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.release_date IS NOT DISTINCT FROM OLD.release_date THEN
    RETURN NEW;
  END IF;
  IF NEW.release_date < earliest_date THEN
    RAISE EXCEPTION 'Tanggal rilis paling awal % (H+7).', to_char(earliest_date, 'DD/MM/YYYY')
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;

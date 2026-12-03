BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE soundpub.tracks
  ADD COLUMN IF NOT EXISTS preview_start_seconds integer,
  ADD COLUMN IF NOT EXISTS preview_end_seconds integer;

ALTER TABLE soundpub.tracks
  ADD CONSTRAINT tracks_preview_range_check CHECK (
    (preview_start_seconds IS NULL AND preview_end_seconds IS NULL)
    OR (
      preview_start_seconds IS NOT NULL AND preview_end_seconds IS NOT NULL
      AND preview_start_seconds >= 0
      AND preview_end_seconds::bigint = preview_start_seconds::bigint + 60
      AND duration IS NOT NULL AND preview_end_seconds <= duration
      AND NULLIF(BTRIM(audio_url), '') IS NOT NULL
    )
  );

CREATE OR REPLACE FUNCTION soundpub.enforce_release_date_notice()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  earliest_date date := (statement_timestamp() AT TIME ZONE 'Asia/Jakarta')::date + 7;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.release_date IS NOT DISTINCT FROM OLD.release_date THEN
    RETURN NEW;
  END IF;
  IF current_user IN ('anon', 'authenticated') AND NEW.release_date < earliest_date THEN
    RAISE EXCEPTION 'Tanggal rilis paling awal % (H+7).', to_char(earliest_date, 'DD/MM/YYYY')
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION soundpub.enforce_release_date_notice() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER enforce_release_date_notice
BEFORE INSERT OR UPDATE OF release_date ON soundpub.releases
FOR EACH ROW EXECUTE FUNCTION soundpub.enforce_release_date_notice();

UPDATE storage.buckets SET file_size_limit = 104857600 WHERE id = 'track-audio';

NOTIFY pgrst, 'reload schema';
COMMIT;

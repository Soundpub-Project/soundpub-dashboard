CREATE OR REPLACE FUNCTION soundpub.release_media_path(reference text, bucket text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT
SET search_path = ''
AS $$
  SELECT CASE
    WHEN strpos(clean_ref, bucket || '/') = 1
      THEN substr(clean_ref, length(bucket) + 2)
    WHEN strpos(clean_ref, 'storage://' || bucket || '/') = 1
      THEN substr(clean_ref, length(bucket) + 12)
    ELSE nullif(split_part(clean_ref, '/' || bucket || '/', 2), '')
  END
  FROM (SELECT split_part(reference, '?', 1) AS clean_ref) AS input;
$$;

CREATE OR REPLACE FUNCTION soundpub.can_read_release_media(bucket text, object_path text, object_owner text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT actor.id IS NOT NULL AND (
    soundpub.is_admin(actor.id)
    OR object_owner = actor.id::text
    OR (
      bucket = 'release-covers' AND EXISTS (
        SELECT 1 FROM soundpub.releases release
        WHERE soundpub.release_media_path(release.cover_url, bucket) = object_path
          AND actor.id IN (release.label_id, release.created_by, release.artist_user_id)
          AND object_owner IN (release.label_id::text, release.created_by::text, release.artist_user_id::text)
      )
    )
    OR (
      bucket IN ('track-audio', 'track-video') AND EXISTS (
        SELECT 1 FROM soundpub.tracks track
        JOIN soundpub.releases release ON release.id = track.release_id
        WHERE soundpub.release_media_path(CASE WHEN bucket = 'track-audio' THEN track.audio_url ELSE track.video_url END, bucket) = object_path
          AND actor.id IN (release.label_id, release.created_by, release.artist_user_id, track.artist_user_id)
          AND object_owner IN (release.label_id::text, release.created_by::text, release.artist_user_id::text, track.artist_user_id::text)
      )
    )
  ) FROM (SELECT auth.uid() AS id) AS actor;
$$;

CREATE OR REPLACE FUNCTION soundpub.owns_release_media_reference(bucket text, reference text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT parsed.path IS NULL OR EXISTS (
    SELECT 1 FROM storage.objects object
    WHERE object.bucket_id = bucket AND object.name = parsed.path
      AND (object.owner_id = auth.uid()::text OR EXISTS (
        SELECT 1 FROM soundpub.profiles artist
        WHERE artist.id::text = object.owner_id AND artist.parent_label_id = auth.uid()
          AND soundpub.has_role(auth.uid(), 'label'::soundpub.app_role)
      ))
  ) FROM (SELECT soundpub.release_media_path(reference, bucket) AS path) AS parsed;
$$;

CREATE OR REPLACE FUNCTION soundpub.guard_release_media_reference()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR soundpub.is_admin(auth.uid()) THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'releases' THEN
    IF (TG_OP = 'INSERT' OR NEW.cover_url IS DISTINCT FROM OLD.cover_url)
       AND NOT soundpub.owns_release_media_reference('release-covers', NEW.cover_url) THEN
      RAISE EXCEPTION 'Cover media does not belong to this account' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF (TG_OP = 'INSERT' OR NEW.audio_url IS DISTINCT FROM OLD.audio_url)
       AND NOT soundpub.owns_release_media_reference('track-audio', NEW.audio_url) THEN
      RAISE EXCEPTION 'Audio media does not belong to this account' USING ERRCODE = '42501';
    END IF;
    IF (TG_OP = 'INSERT' OR NEW.video_url IS DISTINCT FROM OLD.video_url)
       AND NOT soundpub.owns_release_media_reference('track-video', NEW.video_url) THEN
      RAISE EXCEPTION 'Video media does not belong to this account' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION soundpub.can_read_release_media(text,text,text),
  soundpub.owns_release_media_reference(text,text), soundpub.guard_release_media_reference()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION soundpub.can_read_release_media(text,text,text),
  soundpub.owns_release_media_reference(text,text) TO authenticated;

CREATE TRIGGER guard_release_cover_reference BEFORE INSERT OR UPDATE OF cover_url
ON soundpub.releases FOR EACH ROW EXECUTE FUNCTION soundpub.guard_release_media_reference();
CREATE TRIGGER guard_track_media_reference BEFORE INSERT OR UPDATE OF audio_url, video_url
ON soundpub.tracks FOR EACH ROW EXECUTE FUNCTION soundpub.guard_release_media_reference();

DROP POLICY IF EXISTS "SoundPub authenticated read private buckets" ON storage.objects;
DROP POLICY IF EXISTS "SoundPub authenticated upload buckets" ON storage.objects;
DROP POLICY IF EXISTS "SoundPub authenticated update buckets" ON storage.objects;
DROP POLICY IF EXISTS "SoundPub authenticated delete buckets" ON storage.objects;

CREATE POLICY "SoundPub authenticated upload buckets" ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id IN ('avatars','label-logos','iccn-gallery','audio-clips'));
CREATE POLICY "SoundPub authenticated update buckets" ON storage.objects FOR UPDATE TO authenticated
USING (bucket_id IN ('avatars','label-logos','iccn-gallery','audio-clips'))
WITH CHECK (bucket_id IN ('avatars','label-logos','iccn-gallery','audio-clips'));
CREATE POLICY "SoundPub authenticated delete buckets" ON storage.objects FOR DELETE TO authenticated
USING (bucket_id IN ('avatars','label-logos','iccn-gallery','audio-clips'));

CREATE POLICY "SoundPub read authorized private media" ON storage.objects FOR SELECT TO authenticated
USING (bucket_id IN ('release-covers','track-audio','track-video')
  AND soundpub.can_read_release_media(bucket_id, name, owner_id));
CREATE POLICY "SoundPub upload own private media" ON storage.objects FOR INSERT TO authenticated
WITH CHECK (bucket_id IN ('release-covers','track-audio','track-video')
  AND split_part(name, '/', 1) = (SELECT auth.uid())::text);
CREATE POLICY "SoundPub update own private media" ON storage.objects FOR UPDATE TO authenticated
USING (bucket_id IN ('release-covers','track-audio','track-video')
  AND (owner_id = (SELECT auth.uid())::text OR soundpub.is_admin((SELECT auth.uid()))))
WITH CHECK (bucket_id IN ('release-covers','track-audio','track-video')
  AND ((owner_id = (SELECT auth.uid())::text AND split_part(name, '/', 1) = (SELECT auth.uid())::text)
    OR soundpub.is_admin((SELECT auth.uid()))));
CREATE POLICY "SoundPub delete own private media" ON storage.objects FOR DELETE TO authenticated
USING (bucket_id IN ('release-covers','track-audio','track-video')
  AND (owner_id = (SELECT auth.uid())::text OR soundpub.is_admin((SELECT auth.uid()))));

NOTIFY pgrst, 'reload schema';

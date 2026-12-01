-- SoundPub-only defensive database and RPC permissions.
-- Rollback is documented in the matching section at the end of this file.
BEGIN;

-- Rate-limit rows contain identifiers and enforcement state; only trusted
-- server-side functions should read or mutate them.
ALTER TABLE soundpub.rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE soundpub.rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE soundpub.rate_limits TO service_role;
REVOKE ALL ON FUNCTION soundpub.check_rate_limit(text,text,integer,integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION soundpub.check_rate_limit(text,text,integer,integer) TO service_role;

-- Bound the profile-name helper to the current caller. Policy callers pass
-- auth.uid(); this prevents authenticated users probing arbitrary profile IDs.
CREATE OR REPLACE FUNCTION soundpub.get_user_full_name(user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = soundpub, pg_temp
AS $$
  SELECT p.full_name
  FROM soundpub.profiles AS p
  WHERE p.id = $1
    AND $1 = auth.uid();
$$;
REVOKE ALL ON FUNCTION soundpub.get_user_full_name(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION soundpub.get_user_full_name(uuid) TO authenticated, service_role;

-- Orphan scan returns cross-tenant profile/link data. Keep admin UI usage,
-- remove anonymous/public execution, and enforce administrator authorization.
CREATE OR REPLACE FUNCTION soundpub.scan_orphan_artist_links()
RETURNS TABLE (
  issue_type text,
  profile_id uuid,
  full_name text,
  current_label_id uuid,
  current_label_name text,
  related_label_id uuid,
  related_label_name text,
  release_count bigint,
  track_count bigint,
  royalty_count bigint,
  reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = soundpub, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT soundpub.is_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH artist_profiles AS (
    SELECT p.id, p.full_name, p.parent_label_id, parent.full_name AS parent_label_name
    FROM soundpub.profiles p
    LEFT JOIN soundpub.profiles parent ON parent.id = p.parent_label_id
    WHERE EXISTS (
      SELECT 1 FROM soundpub.user_roles ur
      WHERE ur.user_id = p.id AND ur.role::text = 'artist'
    )
  ),
  release_links AS (
    SELECT r.artist_user_id AS profile_id, r.label_id AS related_label_id,
      count(*)::bigint AS release_count, 0::bigint AS track_count, 0::bigint AS royalty_count
    FROM soundpub.releases r WHERE r.artist_user_id IS NOT NULL
    GROUP BY r.artist_user_id, r.label_id
  ),
  track_links AS (
    SELECT t.artist_user_id AS profile_id, r.label_id AS related_label_id,
      0::bigint AS release_count, count(*)::bigint AS track_count, 0::bigint AS royalty_count
    FROM soundpub.tracks t LEFT JOIN soundpub.releases r ON r.id = t.release_id
    WHERE t.artist_user_id IS NOT NULL GROUP BY t.artist_user_id, r.label_id
  ),
  royalty_links AS (
    SELECT ro.artist_user_id AS profile_id, ro.label_user_id AS related_label_id,
      0::bigint AS release_count, 0::bigint AS track_count, count(*)::bigint AS royalty_count
    FROM soundpub.royalties ro WHERE ro.artist_user_id IS NOT NULL
    GROUP BY ro.artist_user_id, ro.label_user_id
  ),
  summarized_links AS (
    SELECT cl.profile_id, cl.related_label_id, sum(cl.release_count)::bigint AS release_count,
      sum(cl.track_count)::bigint AS track_count, sum(cl.royalty_count)::bigint AS royalty_count
    FROM (SELECT * FROM release_links UNION ALL SELECT * FROM track_links UNION ALL SELECT * FROM royalty_links) cl
    GROUP BY cl.profile_id, cl.related_label_id
  ),
  issues AS (
    SELECT 'ARTIST_LABEL_MISMATCH'::text, ap.id, ap.full_name, ap.parent_label_id,
      ap.parent_label_name, sl.related_label_id, related.full_name,
      sl.release_count, sl.track_count, sl.royalty_count,
      'Artist linked data belongs to a label different from current parent_label_id.'::text
    FROM summarized_links sl JOIN artist_profiles ap ON ap.id = sl.profile_id
    LEFT JOIN soundpub.profiles related ON related.id = sl.related_label_id
    WHERE sl.related_label_id IS NOT NULL AND ap.parent_label_id IS NOT NULL
      AND sl.related_label_id <> ap.parent_label_id
    UNION ALL
    SELECT 'ARTIST_WITHOUT_PARENT_LABEL', ap.id, ap.full_name, ap.parent_label_id,
      ap.parent_label_name, sl.related_label_id, related.full_name,
      sl.release_count, sl.track_count, sl.royalty_count,
      'Artist has linked release/track/royalty data but no parent_label_id.'::text
    FROM artist_profiles ap JOIN summarized_links sl ON sl.profile_id = ap.id
    LEFT JOIN soundpub.profiles related ON related.id = sl.related_label_id
    WHERE ap.parent_label_id IS NULL
    UNION ALL
    SELECT 'RELATED_ARTIST_PROFILE_MISSING', sl.profile_id, NULL::text, NULL::uuid,
      NULL::text, sl.related_label_id, related.full_name,
      sl.release_count, sl.track_count, sl.royalty_count,
      'Linked data references an artist_user_id missing from soundpub.profiles.'::text
    FROM summarized_links sl LEFT JOIN soundpub.profiles artist ON artist.id = sl.profile_id
    LEFT JOIN soundpub.profiles related ON related.id = sl.related_label_id
    WHERE artist.id IS NULL
    UNION ALL
    SELECT 'RELATED_LABEL_PROFILE_MISSING', r.artist_user_id, artist.full_name,
      artist.parent_label_id, parent.full_name, r.label_id, NULL::text,
      count(*)::bigint, 0::bigint, 0::bigint,
      'Release references a label_id missing from soundpub.profiles.'::text
    FROM soundpub.releases r
    LEFT JOIN soundpub.profiles label_profile ON label_profile.id = r.label_id
    LEFT JOIN soundpub.profiles artist ON artist.id = r.artist_user_id
    LEFT JOIN soundpub.profiles parent ON parent.id = artist.parent_label_id
    WHERE label_profile.id IS NULL
    GROUP BY r.artist_user_id, artist.full_name, artist.parent_label_id, parent.full_name, r.label_id
    UNION ALL
    SELECT 'RELEASE_WITHOUT_ARTIST_USER_ID', NULL::uuid, r.artist_name, NULL::uuid,
      NULL::text, r.label_id, label_profile.full_name,
      count(*)::bigint, 0::bigint, 0::bigint,
      'Release has no artist_user_id.'::text
    FROM soundpub.releases r LEFT JOIN soundpub.profiles label_profile ON label_profile.id = r.label_id
    WHERE r.artist_user_id IS NULL
    GROUP BY r.artist_name, r.label_id, label_profile.full_name
  )
  SELECT * FROM issues
  ORDER BY (issues.release_count + issues.track_count + issues.royalty_count) DESC,
    issues.issue_type, issues.full_name NULLS LAST;
END;
$$;
REVOKE ALL ON FUNCTION soundpub.scan_orphan_artist_links() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION soundpub.scan_orphan_artist_links() TO authenticated, service_role;

DROP POLICY IF EXISTS "Artists can view own releases" ON soundpub.releases;
CREATE POLICY "Artists can view own releases" ON soundpub.releases
  FOR SELECT TO authenticated
  USING (artist_user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Artists can view own tracks" ON soundpub.tracks;
CREATE POLICY "Artists can view own tracks" ON soundpub.tracks
  FOR SELECT TO authenticated
  USING (
    artist_user_id = (SELECT auth.uid())
    OR (artist_user_id IS NULL AND EXISTS (
      SELECT 1 FROM soundpub.releases r
      WHERE r.id = tracks.release_id
        AND r.artist_user_id = (SELECT auth.uid())
    ))
  );

-- Do not permit direct client payment construction or financial edits.
-- Existing invoice/webhook Edge Functions use service_role. Admin frontend
-- refunds/deletes must use delete_release_with_refund() instead.
DROP POLICY IF EXISTS "Users can insert their own payments" ON soundpub.release_payments;
REVOKE ALL ON TABLE soundpub.release_payments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE soundpub.release_payments TO authenticated;
GRANT ALL ON TABLE soundpub.release_payments TO service_role;

-- Existing guarded RPC is the only browser-callable payment refund path.
REVOKE ALL ON FUNCTION soundpub.delete_release_with_refund(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION soundpub.delete_release_with_refund(uuid) TO authenticated, service_role;

-- These maintenance/report RPCs contain PII, broad catalog data, or privileged
-- repair/cleanup behavior. Keep callable by trusted backend roles only.
REVOKE ALL ON FUNCTION soundpub.repair_orphan_artist_link(text, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION soundpub.repair_orphan_artist_link(text, uuid, text, uuid) TO authenticated;
REVOKE ALL ON FUNCTION soundpub.cleanup_rate_limits() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION soundpub.cleanup_rate_limits() TO service_role;
REVOKE ALL ON FUNCTION soundpub.cleanup_expired_tokens() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION soundpub.cleanup_expired_tokens() TO service_role;
REVOKE ALL ON FUNCTION soundpub.sync_managed_artist_markers() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION soundpub.sync_managed_artist_markers() TO service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;

-- Rollback (execute manually only after reviewing caller compatibility):
-- DROP POLICY "Artists can view own releases" ON soundpub.releases;
-- DROP POLICY "Artists can view own tracks" ON soundpub.tracks;
-- Restore prior policies from migration history before removing these policies.
-- Recreate "Users can insert their own payments" with WITH CHECK (user_id = auth.uid());
-- Restore prior grants with GRANT INSERT, UPDATE, DELETE ON soundpub.release_payments TO authenticated;
-- Restore previous RPC ACLs from pg_proc.proacl; do not blindly re-grant PUBLIC.

CREATE UNIQUE INDEX IF NOT EXISTS profiles_iccn_subject_unique
ON soundpub.profiles (sso_user_id)
WHERE sso_user_id IS NOT NULL;

-- SoundPub-only profile guard. Admin Edge Functions use service_role and remain able
-- to issue/consume tokens and change account status.
CREATE OR REPLACE FUNCTION soundpub.guard_profile_auth_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('service_role', 'postgres') THEN
    RETURN NEW;
  END IF;

  IF current_user IN ('authenticated', 'anon') AND (
    NEW.status IS DISTINCT FROM OLD.status OR
    NEW.email_verified IS DISTINCT FROM OLD.email_verified OR
    NEW.verification_token IS DISTINCT FROM OLD.verification_token OR
    NEW.verification_token_expires_at IS DISTINCT FROM OLD.verification_token_expires_at OR
    NEW.verification_sent_at IS DISTINCT FROM OLD.verification_sent_at OR
    NEW.password_reset_token IS DISTINCT FROM OLD.password_reset_token OR
    NEW.password_reset_token_expires_at IS DISTINCT FROM OLD.password_reset_token_expires_at OR
    NEW.password_reset_sent_at IS DISTINCT FROM OLD.password_reset_sent_at OR
    NEW.sso_provider IS DISTINCT FROM OLD.sso_provider OR
    NEW.sso_user_id IS DISTINCT FROM OLD.sso_user_id OR
    NEW.password_set IS DISTINCT FROM OLD.password_set
  ) THEN
    RAISE EXCEPTION 'Profile authentication fields cannot be changed by client'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION soundpub.guard_profile_auth_fields() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_profile_auth_fields ON soundpub.profiles;
CREATE TRIGGER guard_profile_auth_fields
BEFORE UPDATE ON soundpub.profiles
FOR EACH ROW EXECUTE FUNCTION soundpub.guard_profile_auth_fields();

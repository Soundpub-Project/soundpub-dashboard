-- Retire legacy profile tokens. Native GoTrue credentials live outside profiles.
-- Deploy retired Edge handlers before applying this migration.
BEGIN;
UPDATE soundpub.profiles
SET verification_token = NULL,
    verification_token_expires_at = NULL,
    password_reset_token = NULL,
    password_reset_token_expires_at = NULL
WHERE verification_token IS NOT NULL OR verification_token_expires_at IS NOT NULL
   OR password_reset_token IS NOT NULL OR password_reset_token_expires_at IS NOT NULL;
ALTER TABLE soundpub.profiles ADD CONSTRAINT soundpub_no_legacy_auth_tokens CHECK (
  verification_token IS NULL AND verification_token_expires_at IS NULL AND
  password_reset_token IS NULL AND password_reset_token_expires_at IS NULL
);
COMMIT;

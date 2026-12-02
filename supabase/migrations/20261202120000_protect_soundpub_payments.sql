-- Client-facing guards; service_role and privileged maintenance retain existing behavior.
BEGIN;

CREATE OR REPLACE FUNCTION soundpub.guard_release_client_writes()
RETURNS trigger LANGUAGE plpgsql SET search_path = soundpub, pg_temp AS $$
DECLARE privileged boolean := current_user NOT IN ('authenticated', 'anon') OR soundpub.is_admin(auth.uid());
BEGIN
  IF privileged THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('draft', 'pending') OR NEW.price_per_track_snapshot IS NOT NULL
       OR NEW.total_payment_snapshot IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid release status or pricing snapshot' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.price_per_track_snapshot IS DISTINCT FROM OLD.price_per_track_snapshot
     OR NEW.total_payment_snapshot IS DISTINCT FROM OLD.total_payment_snapshot THEN
    RAISE EXCEPTION 'Pricing snapshot is server controlled' USING ERRCODE = '42501';
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'draft' AND NEW.status = 'pending') OR
    (OLD.status = 'pending' AND NEW.status = 'draft') OR
    (OLD.status = 'rejected' AND NEW.status IN ('revision_submitted', 'pending'))
  ) THEN
    RAISE EXCEPTION 'Invalid release status transition' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_release_client_writes ON soundpub.releases;
CREATE TRIGGER guard_release_client_writes BEFORE INSERT OR UPDATE ON soundpub.releases
FOR EACH ROW EXECUTE FUNCTION soundpub.guard_release_client_writes();

-- Deletion through existing security-definer RPC preserves refund and audit logic.
REVOKE DELETE ON soundpub.releases FROM PUBLIC, authenticated, anon;

CREATE OR REPLACE FUNCTION soundpub.guard_copyright_client_writes()
RETURNS trigger LANGUAGE plpgsql SET search_path = soundpub, pg_temp AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') OR soundpub.is_admin(auth.uid()) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'copyright_registrations' THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.status IS DISTINCT FROM 'draft' OR NEW.admin_notes IS NOT NULL
         OR NEW.revision_notes IS NOT NULL OR NEW.reviewed_at IS NOT NULL
         OR NEW.approved_at IS NOT NULL OR NEW.rejected_at IS NOT NULL
         OR NEW.composer_code IS NOT NULL OR NEW.contract_number IS NOT NULL THEN
        RAISE EXCEPTION 'Registration must start as draft' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.admin_notes IS DISTINCT FROM OLD.admin_notes
       OR NEW.revision_notes IS DISTINCT FROM OLD.revision_notes
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at THEN
      RAISE EXCEPTION 'Review fields are server controlled' USING ERRCODE = '42501';
    END IF;
  ELSIF TG_OP = 'INSERT' AND (
    NEW.user_id IS DISTINCT FROM auth.uid() OR NEW.amount IS DISTINCT FROM 100000
    OR NEW.currency IS DISTINCT FROM 'IDR' OR NEW.payment_status IS DISTINCT FROM 'pending'
    OR NEW.includes_emeterai IS DISTINCT FROM true OR NEW.emeterai_quantity IS DISTINCT FROM 1
    OR NEW.payment_provider IS NOT NULL OR NEW.payment_reference IS NOT NULL
    OR NEW.paid_at IS NOT NULL OR NEW.xendit_invoice_id IS NOT NULL OR NEW.xendit_invoice_url IS NOT NULL
    OR NOT EXISTS (SELECT 1 FROM soundpub.copyright_registrations r
      WHERE r.id = NEW.registration_id AND r.user_id = auth.uid() AND r.status = 'awaiting_payment')
  ) THEN
    RAISE EXCEPTION 'Invalid copyright payment' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS guard_copyright_registration_insert ON soundpub.copyright_registrations;
CREATE TRIGGER guard_copyright_registration_insert BEFORE INSERT OR UPDATE ON soundpub.copyright_registrations
FOR EACH ROW EXECUTE FUNCTION soundpub.guard_copyright_client_writes();
DROP TRIGGER IF EXISTS guard_copyright_payment_insert ON soundpub.copyright_registration_payments;
CREATE TRIGGER guard_copyright_payment_insert BEFORE INSERT ON soundpub.copyright_registration_payments
FOR EACH ROW EXECUTE FUNCTION soundpub.guard_copyright_client_writes();

COMMIT;

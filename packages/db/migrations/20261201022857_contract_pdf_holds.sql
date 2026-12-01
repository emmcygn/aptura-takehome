ALTER TABLE "contracts" ADD COLUMN "hold_released_at" timestamp with time zone;
--> statement-breakpoint

-- A private command view provides a nested trigger context for the approved
-- release. Ordinary writes, including owner writes, cannot get that context
-- by setting a session variable. The view stores no rows.
CREATE VIEW drizzle.contract_hold_release AS
SELECT NULL::uuid AS expert_id, NULL::uuid[] AS contract_ids WHERE false;
--> statement-breakpoint
REVOKE ALL ON drizzle.contract_hold_release FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION drizzle.apply_contract_hold_release() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.users
  WHERE id = NEW.expert_id AND anonymized_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the signer must be erased before releasing a contract hold'
      USING ERRCODE = 'object_not_in_prerequisite_state',
            CONSTRAINT = 'contracts_signed_erasure_only', TABLE = 'contracts';
  END IF;

  WITH released AS (
    UPDATE public.contracts AS c
    SET merge_data = '{}'::jsonb, signer_name = NULL, signer_ip = NULL, void_reason = NULL,
        hold_released_at = statement_timestamp()
    WHERE c.expert_id = NEW.expert_id AND c.signed_at IS NOT NULL
      AND c.hold_released_at IS NULL AND c.id = ANY (NEW.contract_ids)
    RETURNING c.id
  )
  SELECT array_agg(released.id) INTO NEW.contract_ids FROM released;
  RETURN NEW;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION drizzle.apply_contract_hold_release() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER contract_hold_release_apply
INSTEAD OF INSERT ON drizzle.contract_hold_release
FOR EACH ROW EXECUTE FUNCTION drizzle.apply_contract_hold_release();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.clear_signed_contract_personal_data(
  erased_expert_id uuid, approved_contract_ids uuid[]
) RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  released_ids uuid[];
BEGIN
  INSERT INTO drizzle.contract_hold_release (expert_id, contract_ids)
  VALUES (erased_expert_id, approved_contract_ids)
  RETURNING contract_ids INTO released_ids;
  RETURN QUERY SELECT unnest(released_ids);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.clear_signed_contract_personal_data(uuid, uuid[]) FROM PUBLIC;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.freeze_signed_contract() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  voiding boolean;
  releasing boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.hold_released_at IS NOT NULL THEN
      RAISE EXCEPTION 'a release can only be recorded by the approved contract hold release'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'contracts_hold_release_immutable', TABLE = 'contracts';
    END IF;
    RETURN NEW;
  END IF;

  -- The private view's INSTEAD OF trigger is the only owner-context trigger
  -- that updates these fields. Neither the view nor that context is granted
  -- to application roles. Table owners can still change the trigger DDL.
  releasing := OLD.signed_at IS NOT NULL AND OLD.hold_released_at IS NULL
    AND NEW.hold_released_at IS NOT NULL AND pg_trigger_depth() = 2
    AND current_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = TG_RELID)
    AND NEW.merge_data = '{}'::jsonb AND NEW.signer_name IS NULL
    AND NEW.signer_ip IS NULL AND NEW.void_reason IS NULL;

  IF NEW.hold_released_at IS DISTINCT FROM OLD.hold_released_at AND NOT releasing THEN
    RAISE EXCEPTION 'a release can only be recorded by the approved contract hold release'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'contracts_hold_release_immutable', TABLE = 'contracts';
  END IF;
  IF OLD.signed_at IS NULL THEN
    RETURN NEW;
  END IF;

  voiding := OLD.status <> 'voided' AND NEW.status = 'voided';
  IF (NEW.id, NEW.expert_id, NEW.template_id, NEW.template_version_id)
       IS DISTINCT FROM (OLD.id, OLD.expert_id, OLD.template_id, OLD.template_version_id)
     OR NEW.signed_at IS DISTINCT FROM OLD.signed_at
     OR NEW.signed_sha256 IS DISTINCT FROM OLD.signed_sha256
     OR NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id
     OR NEW.esign_provider IS DISTINCT FROM OLD.esign_provider
     OR NEW.esign_reference IS DISTINCT FROM OLD.esign_reference
     OR (NEW.status <> OLD.status AND NOT voiding)
     OR (NEW.voided_at IS DISTINCT FROM OLD.voided_at AND NOT voiding)
  THEN
    RAISE EXCEPTION 'signed contract evidence cannot be changed'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'contracts_signed_frozen', TABLE = 'contracts';
  END IF;

  IF NOT releasing AND (
    (NEW.merge_data, NEW.signer_name, NEW.signer_ip)
      IS DISTINCT FROM (OLD.merge_data, OLD.signer_name, OLD.signer_ip)
    OR (NEW.void_reason IS DISTINCT FROM OLD.void_reason
        AND (NOT voiding OR OLD.hold_released_at IS NOT NULL))
  ) THEN
    RAISE EXCEPTION 'only the approved contract hold release may clear signed personal data'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'contracts_signed_erasure_only', TABLE = 'contracts';
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER contracts_freeze_signed ON public.contracts;
--> statement-breakpoint
CREATE TRIGGER contracts_freeze_signed
BEFORE INSERT OR UPDATE ON public.contracts
FOR EACH ROW EXECUTE FUNCTION public.freeze_signed_contract();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.forbid_signed_contract_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'contracts cannot be truncated'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'contracts_no_truncate', TABLE = 'contracts';
  END IF;
  RAISE EXCEPTION 'signed contracts cannot be deleted'
    USING ERRCODE = 'restrict_violation', CONSTRAINT = 'contracts_signed_frozen', TABLE = 'contracts';
END
$$;
--> statement-breakpoint
CREATE TRIGGER contracts_no_truncate
AFTER TRUNCATE ON public.contracts
FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_signed_contract_delete();
--> statement-breakpoint
ALTER TABLE public.contracts ENABLE ALWAYS TRIGGER contracts_freeze_signed;
--> statement-breakpoint
ALTER TABLE public.contracts ENABLE ALWAYS TRIGGER contracts_keep_signed;
--> statement-breakpoint
ALTER TABLE public.contracts ENABLE ALWAYS TRIGGER contracts_no_truncate;
--> statement-breakpoint
ALTER TABLE public.contracts ENABLE ALWAYS TRIGGER contracts_require_available_pdf;
--> statement-breakpoint

-- The UPDATE or DELETE already owns the file row lock. It conflicts with
-- the signing/attachment trigger's FOR SHARE. Take a fresh snapshot after
-- that lock, including when the writer waited without seeing a file update.
CREATE FUNCTION public.guard_held_contract_pdf() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'file deletion and object identity changes require READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state',
            CONSTRAINT = 'files_hold_read_committed', TABLE = 'files';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.contracts AS c
    WHERE c.signed_file_id = OLD.id AND c.signed_at IS NOT NULL AND c.hold_released_at IS NULL
  ) THEN
    RAISE EXCEPTION 'a signed contract still holds this PDF'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_signed_pdf_held', TABLE = 'files';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER files_guard_held_pdf_update
BEFORE UPDATE ON public.files
FOR EACH ROW
WHEN (
  (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  OR (OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL)
  OR (OLD.deleted_at IS NULL AND
      (NEW.id, NEW.owner_user_id, NEW.storage_key)
        IS DISTINCT FROM (OLD.id, OLD.owner_user_id, OLD.storage_key))
)
EXECUTE FUNCTION public.guard_held_contract_pdf();
--> statement-breakpoint
CREATE TRIGGER files_guard_held_pdf_delete
BEFORE DELETE ON public.files
FOR EACH ROW WHEN (OLD.deleted_at IS NULL)
EXECUTE FUNCTION public.guard_held_contract_pdf();
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_guard_held_pdf_update;
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_guard_held_pdf_delete;

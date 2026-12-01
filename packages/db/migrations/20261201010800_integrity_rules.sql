-- Closes the gaps found by the second review of the data model. Hand-written:
-- drizzle-kit does not model functions or triggers.
--
-- No row is changed. The last statement checks the existing rows against the
-- new rules and, if any row breaks one, raises an error that rolls this whole
-- file back. It runs last on purpose: by then CREATE TRIGGER has locked out
-- writers on these tables, so no row can slip in between the check and the rule.
--
-- Every function pins search_path to pg_catalog (pg_temp last, so a temporary
-- object can never stand in for a real one) and names tables with their schema.

-- 1. Fixed search_path for the functions whose body does not change.
ALTER FUNCTION public.normalize_email(text) SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.tags_are_normalized(text[]) SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.set_updated_at() SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.forbid_events_change() SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.forbid_change_after_publish() SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint
ALTER FUNCTION public.forbid_signed_contract_delete() SET search_path = pg_catalog, pg_temp;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.create_expert_profile() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.expert_profiles (user_id) VALUES (NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.freeze_used_job_step() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.application_steps WHERE job_step_id = OLD.id) THEN
    RAISE EXCEPTION 'job step % is in use by applications: its kind and assessment are fixed', OLD.id
      USING ERRCODE = 'restrict_violation',
            HINT = 'Close the job and publish a new one, or add a new step.';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- clock_timestamp(), not now(): now() is the start of the transaction, so an
-- older transaction that changes the status last would move the clock back.
-- A BEFORE ROW trigger runs after the row lock is held, so this moves forward.
CREATE OR REPLACE FUNCTION public.touch_status_changed_at() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.status_changed_at := clock_timestamp();
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- 2. Attempts: a published version that exists, and the attempt limit on every
--    write that makes an attempt count or moves it to another bucket.
--
--    The lock is the expert's users row (the shared per-expert lock, see
--    "Lock order" in docs/data-model.md). It is a row lock, not an advisory
--    lock: row locks live in the row, so a bulk import cannot exhaust the
--    server's lock table. After the lock is granted, the count runs with a new
--    snapshot and sees whatever the previous holder committed. That is only
--    true at READ COMMITTED: at REPEATABLE READ and SERIALIZABLE the snapshot
--    is older than the lock, so a write the limit applies to is refused there.
CREATE OR REPLACE FUNCTION public.enforce_attempt_rules() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  version record;
  own_id uuid; -- the row being changed, which must not count itself
  used integer;
BEGIN
  SELECT published_at, max_attempts INTO version
  FROM public.assessment_versions
  WHERE id = NEW.assessment_version_id;

  -- A missing row is refused here, not left to the foreign key: the key is
  -- checked later, and a draft could be committed in between.
  IF NOT FOUND OR version.published_at IS NULL THEN
    RAISE EXCEPTION 'assessment version % does not exist or is a draft, and cannot be attempted', NEW.assessment_version_id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempts_published_version',
            TABLE = 'assessment_attempts';
  END IF;

  IF version.max_attempts IS NULL OR NEW.status = 'voided' THEN
    RETURN NEW;
  END IF;

  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'the attempt limit cannot be checked at isolation level %', current_setting('transaction_isolation')
      USING ERRCODE = 'invalid_transaction_state',
            CONSTRAINT = 'assessment_attempts_read_committed',
            TABLE = 'assessment_attempts',
            HINT = 'Write attempts in a READ COMMITTED transaction. Retrying at this level cannot succeed.';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    own_id := OLD.id;
  END IF;

  -- No row to lock means the expert does not exist, or is being created by a
  -- transaction that has not committed. Waiting for the foreign key would let
  -- two attempts through without ever taking turns.
  PERFORM 1 FROM public.users WHERE id = NEW.expert_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expert % does not exist', NEW.expert_id
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'assessment_attempts_expert_id_expert_profiles_user_id_fk',
            TABLE = 'assessment_attempts';
  END IF;

  SELECT count(*) INTO used
  FROM public.assessment_attempts
  WHERE expert_id = NEW.expert_id
    AND assessment_id = NEW.assessment_id
    AND status <> 'voided'
    AND id IS DISTINCT FROM own_id;
  IF used >= version.max_attempts THEN
    RAISE EXCEPTION 'attempt limit reached: % of % attempts used', used, version.max_attempts
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempts_max_attempts',
            TABLE = 'assessment_attempts';
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint

DROP TRIGGER assessment_attempts_enforce_rules ON public.assessment_attempts;
--> statement-breakpoint
CREATE TRIGGER assessment_attempts_enforce_rules
BEFORE INSERT ON public.assessment_attempts
FOR EACH ROW
EXECUTE FUNCTION public.enforce_attempt_rules();
--> statement-breakpoint
CREATE TRIGGER assessment_attempts_enforce_rules_on_update
BEFORE UPDATE ON public.assessment_attempts
FOR EACH ROW
WHEN (
  (NEW.expert_id, NEW.assessment_id, NEW.assessment_version_id)
    IS DISTINCT FROM (OLD.expert_id, OLD.assessment_id, OLD.assessment_version_id)
  OR (OLD.status = 'voided' AND NEW.status <> 'voided')
)
EXECUTE FUNCTION public.enforce_attempt_rules();
--> statement-breakpoint

-- 3. Contracts: a published template version that exists.
CREATE OR REPLACE FUNCTION public.require_published_template_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.contract_template_versions
    WHERE id = NEW.template_version_id AND published_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'contract template version % does not exist or is a draft, and cannot be sent', NEW.template_version_id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'contracts_published_template_version',
            TABLE = 'contracts';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- 4. An application step never moves. Its status, score and attempts belong to
--    the requirement it was created for. Foreign-key actions are unaffected:
--    the only one on this table is the delete cascade.
CREATE FUNCTION public.freeze_application_step_identity() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'application step % cannot move to another application, job or job step', OLD.id
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'application_steps_identity_frozen',
          TABLE = 'application_steps';
END
$$;
--> statement-breakpoint

CREATE TRIGGER application_steps_freeze_identity
BEFORE UPDATE ON public.application_steps
FOR EACH ROW
WHEN (
  (NEW.application_id, NEW.job_id, NEW.job_step_id)
    IS DISTINCT FROM (OLD.application_id, OLD.job_id, OLD.job_step_id)
)
EXECUTE FUNCTION public.freeze_application_step_identity();
--> statement-breakpoint

-- 5. Contracts with a signed timestamp have frozen evidence. Voiding is
--    one-way, and its details are written once, in that change.
--
--    The application clears personal columns through
--    clear_signed_contract_personal_data(). A clear must pass all of:
--      a. the new value is empty;
--      b. the expert has been erased (users.anonymized_at is set);
--      c. the marker that function sets for this expert is present;
--      d. the statement runs as the owner of this table.
--    (c) stops accidents only: any session can set it. (d) is the real barrier,
--    but only once the application no longer connects as the owner; then only
--    that SECURITY DEFINER function runs as the owner. Until then an owner
--    session can fake (c), or drop the trigger. See "Roles and grants".
CREATE OR REPLACE FUNCTION public.freeze_signed_contract() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  voiding boolean := OLD.status <> 'voided' AND NEW.status = 'voided';
  clears_only boolean;
  erasing boolean;
BEGIN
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
    RAISE EXCEPTION 'contract % is signed: its evidence can no longer be changed', OLD.id
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'contracts_signed_frozen',
            TABLE = 'contracts',
            HINT = 'Void it and issue a new contract. A voided contract stays voided.';
  END IF;

  IF NEW.merge_data IS DISTINCT FROM OLD.merge_data
     OR NEW.signer_name IS DISTINCT FROM OLD.signer_name
     OR NEW.signer_ip IS DISTINCT FROM OLD.signer_ip
     OR (NEW.void_reason IS DISTINCT FROM OLD.void_reason AND NOT voiding)
  THEN
    clears_only :=
      (NEW.merge_data = OLD.merge_data OR NEW.merge_data = '{}'::jsonb)
      AND (NEW.signer_name IS NOT DISTINCT FROM OLD.signer_name OR NEW.signer_name IS NULL)
      AND (NEW.signer_ip IS NOT DISTINCT FROM OLD.signer_ip OR NEW.signer_ip IS NULL)
      AND (voiding OR NEW.void_reason IS NOT DISTINCT FROM OLD.void_reason OR NEW.void_reason IS NULL);
    erasing :=
      current_setting('aptura.erasing_expert', true) IS NOT DISTINCT FROM OLD.expert_id::text
      AND current_user = (
        SELECT pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = TG_RELID
      )
      AND EXISTS (
        SELECT 1 FROM public.users WHERE id = OLD.expert_id AND anonymized_at IS NOT NULL
      );
    IF NOT (clears_only AND erasing) THEN
      RAISE EXCEPTION 'contract % is signed: only erasure may clear its personal data, and nothing may replace it', OLD.id
        USING ERRCODE = 'restrict_violation',
              CONSTRAINT = 'contracts_signed_erasure_only',
              TABLE = 'contracts';
    END IF;
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint

DROP TRIGGER contracts_freeze_signed ON public.contracts;
--> statement-breakpoint
CREATE TRIGGER contracts_freeze_signed
BEFORE UPDATE ON public.contracts
FOR EACH ROW
WHEN (OLD.signed_at IS NOT NULL)
EXECUTE FUNCTION public.freeze_signed_contract();
--> statement-breakpoint

-- Called by eraseExpertPersonalData once the legal hold is lifted. SECURITY
-- DEFINER, so condition (d) above holds whoever calls it; who may call it is
-- decided by EXECUTE, which nobody but the owner has until it is granted.
CREATE FUNCTION public.clear_signed_contract_personal_data(
  erased_expert_id uuid, approved_contract_ids uuid[]
) RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.users
  WHERE id = erased_expert_id AND anonymized_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'expert % has not been erased', erased_expert_id
      USING ERRCODE = 'object_not_in_prerequisite_state',
            CONSTRAINT = 'contracts_signed_erasure_only',
            TABLE = 'contracts',
            HINT = 'Call eraseExpertPersonalData, which does this as its own step.';
  END IF;

  PERFORM set_config('aptura.erasing_expert', erased_expert_id::text, true);
  RETURN QUERY
  WITH cleared AS (
    UPDATE public.contracts AS c
    SET merge_data = '{}'::jsonb, signer_name = NULL, signer_ip = NULL, void_reason = NULL
    WHERE c.expert_id = erased_expert_id AND c.signed_at IS NOT NULL
      AND c.id = ANY (approved_contract_ids)
    RETURNING c.id
  )
  SELECT cleared.id FROM cleared;
  PERFORM set_config('aptura.erasing_expert', '', true);
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.clear_signed_contract_personal_data(uuid, uuid[]) FROM PUBLIC;
--> statement-breakpoint

-- 6. Erasure of the users row itself.
--    Marking a user as erased must exclude every personal-data writer. Those
--    take the row FOR KEY SHARE, which an ordinary update does not block, so
--    the transition takes FOR UPDATE, however anonymized_at comes to be set.
--    Afterwards the identity columns can only hold the erased placeholders.
CREATE FUNCTION public.guard_user_erasure() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'new users must have a null erasure marker'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'users_anonymized_at_on_insert',
            TABLE = 'users';
  END IF;

  IF OLD.anonymized_at IS NULL THEN
    IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
      RAISE EXCEPTION 'erasure needs READ COMMITTED: an older snapshot would miss rows it must clear'
        USING ERRCODE = 'invalid_transaction_state',
              CONSTRAINT = 'users_erasure_read_committed',
              TABLE = 'users';
    END IF;
    PERFORM 1 FROM public.users WHERE id = OLD.id FOR UPDATE;
    RETURN NEW;
  END IF;

  IF NEW.anonymized_at IS DISTINCT FROM OLD.anonymized_at
     OR (NEW.email::text <> OLD.email::text
         AND NEW.email::text <> 'erased-' || OLD.id || '@erased.invalid')
     OR (NEW.full_name <> OLD.full_name AND NEW.full_name <> 'Erased user')
     OR (NEW.password_hash <> OLD.password_hash AND NEW.password_hash <> '!erased')
  THEN
    RAISE EXCEPTION 'the personal data of expert % has been erased', OLD.id
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'expert_personal_data_erased',
            TABLE = 'users';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER users_guard_erasure
BEFORE UPDATE ON public.users
FOR EACH ROW
WHEN (OLD.anonymized_at IS NOT NULL OR NEW.anonymized_at IS NOT NULL)
EXECUTE FUNCTION public.guard_user_erasure();
--> statement-breakpoint

CREATE TRIGGER users_guard_erasure_insert
BEFORE INSERT ON public.users
FOR EACH ROW
WHEN (NEW.anonymized_at IS NOT NULL)
EXECUTE FUNCTION public.guard_user_erasure();
--> statement-breakpoint

-- 7. No personal data comes back after erasure.
--    Each trigger's WHEN clause decides whether the row would gain personal
--    data; the function only asks whether the person has been erased. It takes
--    the users row FOR KEY SHARE until the transaction ends:
--      - an erasure that started first makes this wait, then refuse;
--      - an erasure that starts later waits for this transaction, then clears
--        what it wrote;
--      - at REPEATABLE READ and above, an erasure newer than the snapshot makes
--        this fail with a serialization error (40001).
--    Like a foreign-key check, it does not make ordinary writers wait for each
--    other. Several people are locked in ascending id order.
--    Arguments: the foreign key(s) to report when the person does not exist.
CREATE FUNCTION public.refuse_personal_data_after_erasure() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  people uuid[];
  person uuid;
  erased_at timestamptz;
  new_app_expert uuid;
  old_app_expert uuid;
  application_row record;
  found_new_app boolean := false;
  missing_key text := TG_ARGV[0];
BEGIN
  -- OLD is null on INSERT. On UPDATE, moving a row involves both people.
  CASE TG_TABLE_NAME
    WHEN 'expert_profiles' THEN
      people := ARRAY[NEW.user_id, OLD.user_id];
    WHEN 'sessions' THEN
      people := ARRAY[NEW.user_id, OLD.user_id];
    WHEN 'files' THEN
      people := ARRAY[NEW.owner_user_id, OLD.owner_user_id];
    WHEN 'notifications' THEN
      people := ARRAY[NEW.recipient_user_id, OLD.recipient_user_id];
    WHEN 'integrity_signals' THEN
      people := ARRAY[NEW.expert_id, NEW.related_expert_id, OLD.expert_id, OLD.related_expert_id];
    WHEN 'offers' THEN
      -- Discover both experts before taking any row locks. After locking
      -- users, verify the application owners under ordered parent locks.
      SELECT expert_id INTO new_app_expert
      FROM public.applications WHERE id = NEW.application_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'application does not exist'
          USING ERRCODE = 'foreign_key_violation',
                CONSTRAINT = missing_key,
                TABLE = TG_TABLE_NAME;
      END IF;
      IF OLD.application_id = NEW.application_id THEN
        old_app_expert := new_app_expert;
      ELSIF OLD.application_id IS NOT NULL THEN
        SELECT expert_id INTO old_app_expert
        FROM public.applications WHERE id = OLD.application_id;
      END IF;
      people := ARRAY[new_app_expert, old_app_expert];
    ELSE
      people := ARRAY[NEW.expert_id, OLD.expert_id];
  END CASE;

  FOR person IN
    SELECT DISTINCT candidate FROM unnest(people) AS candidate
    WHERE candidate IS NOT NULL
    ORDER BY candidate
  LOOP
    SELECT anonymized_at INTO erased_at FROM public.users WHERE id = person FOR KEY SHARE;
    IF NOT FOUND THEN
      -- Not committed yet, or never existed. Passing it on to the foreign key
      -- would leave this row without a lock for erasure to wait on.
      IF TG_TABLE_NAME = 'integrity_signals' THEN
        IF person = NEW.related_expert_id THEN
          missing_key := TG_ARGV[1];
        END IF;
      END IF;
      RAISE EXCEPTION 'user % does not exist', person
        USING ERRCODE = 'foreign_key_violation',
              CONSTRAINT = missing_key,
              TABLE = TG_TABLE_NAME;
    END IF;
    IF erased_at IS NOT NULL THEN
      RAISE EXCEPTION 'the personal data of expert % has been erased', person
        USING ERRCODE = 'restrict_violation',
              CONSTRAINT = 'expert_personal_data_erased',
              TABLE = TG_TABLE_NAME,
              HINT = 'Drop this write. Retrying cannot succeed.';
    END IF;
  END LOOP;

  IF TG_TABLE_NAME = 'offers' THEN
    FOR application_row IN
      SELECT id, expert_id FROM public.applications
      WHERE id IN (NEW.application_id, OLD.application_id)
      ORDER BY id FOR KEY SHARE
    LOOP
      IF application_row.expert_id IS DISTINCT FROM
           (CASE WHEN application_row.id = NEW.application_id THEN new_app_expert ELSE old_app_expert END)
      THEN
        RAISE EXCEPTION 'application ownership changed while locking users'
          USING ERRCODE = 'serialization_failure';
      END IF;
      IF application_row.id = NEW.application_id THEN
        found_new_app := true;
      END IF;
    END LOOP;
    IF NOT found_new_app THEN
      RAISE EXCEPTION 'application does not exist'
        USING ERRCODE = 'foreign_key_violation',
              CONSTRAINT = missing_key,
              TABLE = TG_TABLE_NAME;
    END IF;
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint

-- UPDATE OF keeps these off statements that do not name a personal column, so
-- a status change never reads a large JSON value.
CREATE TRIGGER expert_profiles_refuse_after_erasure
BEFORE INSERT OR UPDATE OF legal_name, phone, country_code, timezone, linkedin_url, headline,
  summary, years_experience, skills, domains, hourly_rate_minor, rate_currency,
  weekly_hours_available, cv_file_id, parsed_cv, parsed_cv_at, embedding, embedding_model,
  embedded_at, user_id
ON public.expert_profiles
FOR EACH ROW
WHEN (
  NEW.legal_name IS NOT NULL OR NEW.phone IS NOT NULL OR NEW.country_code IS NOT NULL
  OR NEW.timezone IS NOT NULL OR NEW.linkedin_url IS NOT NULL OR NEW.headline IS NOT NULL
  OR NEW.summary IS NOT NULL OR NEW.years_experience IS NOT NULL
  OR NEW.skills <> '{}'::text[] OR NEW.domains <> '{}'::text[]
  OR NEW.hourly_rate_minor IS NOT NULL OR NEW.rate_currency IS NOT NULL
  OR NEW.weekly_hours_available IS NOT NULL OR NEW.cv_file_id IS NOT NULL
  OR NEW.parsed_cv IS NOT NULL OR NEW.parsed_cv_at IS NOT NULL
  OR NEW.embedding IS NOT NULL OR NEW.embedding_model IS NOT NULL
  OR NEW.embedded_at IS NOT NULL
)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('expert_profiles_user_is_expert_fk');
--> statement-breakpoint

-- A session holds an IP address and a user agent, and signs the person in.
CREATE TRIGGER sessions_refuse_after_erasure
BEFORE INSERT OR UPDATE OF user_id, ip, user_agent ON public.sessions
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('sessions_user_id_users_id_fk');
--> statement-breakpoint

-- Any new file row is about its owner. Signed PDFs under a legal hold keep
-- their name and hash, so an update only counts when it changes them.
CREATE TRIGGER files_refuse_after_erasure_insert
BEFORE INSERT ON public.files
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('files_owner_user_id_users_id_fk');
--> statement-breakpoint
CREATE TRIGGER files_refuse_after_erasure_update
BEFORE UPDATE OF owner_user_id, storage_key, original_filename, sha256 ON public.files
FOR EACH ROW
WHEN (
  NEW.owner_user_id <> OLD.owner_user_id
  OR NEW.storage_key <> OLD.storage_key
  OR (NEW.original_filename IS NOT NULL
      AND NEW.original_filename IS DISTINCT FROM OLD.original_filename)
  OR (NEW.sha256 IS NOT NULL AND NEW.sha256 IS DISTINCT FROM OLD.sha256)
)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('files_owner_user_id_users_id_fk');
--> statement-breakpoint

-- File rows reserve their object keys permanently after retirement. The
-- deletion job only needs to acknowledge the purge, once, on the same row.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.files
    WHERE deleted_at IS NOT NULL AND (original_filename IS NOT NULL OR sha256 IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'retired files still contain filename or hash metadata'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'files_deleted_metadata',
            HINT = 'See the upgrade audit in docs/data-model.md before retrying.';
  END IF;
END
$$;
--> statement-breakpoint
CREATE FUNCTION public.preserve_file_tombstone() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'files cannot be truncated'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_no_truncate', TABLE = 'files';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL OR NEW.purged_at IS NOT NULL THEN
      RAISE EXCEPTION 'a new file cannot already be retired or purged'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_deleted_on_insert', TABLE = 'files';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'a retired file permanently reserves its object key'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_deleted_immutable', TABLE = 'files';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.deleted_at IS NULL AND NEW.purged_at IS NOT NULL THEN
    RAISE EXCEPTION 'a file must be retired before its purge is acknowledged'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_purge_order', TABLE = 'files';
  END IF;
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL THEN
    RETURN NEW;
  END IF;

  -- Retirement itself must also leave the object address and identity intact.
  IF (NEW.id, NEW.owner_user_id, NEW.kind, NEW.storage_key, NEW.content_type,
      NEW.size_bytes, NEW.uploaded_at, NEW.created_at)
       IS DISTINCT FROM
     (OLD.id, OLD.owner_user_id, OLD.kind, OLD.storage_key, OLD.content_type,
      OLD.size_bytes, OLD.uploaded_at, OLD.created_at)
     OR (OLD.deleted_at IS NOT NULL AND (
       (NEW.deleted_at, NEW.original_filename, NEW.sha256) IS DISTINCT FROM
       (OLD.deleted_at, OLD.original_filename, OLD.sha256)
       OR (OLD.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at)
     ))
  THEN
    RAISE EXCEPTION 'a retired file cannot be changed'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_deleted_immutable', TABLE = 'files';
  END IF;

  IF NEW.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at
     AND NEW.purged_at < OLD.deleted_at
  THEN
    RAISE EXCEPTION 'a file must be retired before its purge is acknowledged'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_purge_order', TABLE = 'files';
  END IF;

  IF OLD.deleted_at IS NULL THEN
    NEW.original_filename := NULL;
    NEW.sha256 := NULL;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER files_preserve_tombstone
BEFORE INSERT OR UPDATE OR DELETE ON public.files
FOR EACH ROW EXECUTE FUNCTION public.preserve_file_tombstone();
--> statement-breakpoint
CREATE TRIGGER files_no_truncate
BEFORE TRUNCATE ON public.files
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_file_tombstone();
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_preserve_tombstone;
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_no_truncate;
--> statement-breakpoint

-- The profile's users guard runs first. A new link then shares the file lock
-- with other readers and takes precedence over the later FK's key-share lock.
-- Clear operations, including ON DELETE SET NULL, have no file to lock.
CREATE FUNCTION public.require_available_cv() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  retired_at timestamptz;
BEGIN
  IF NEW.cv_file_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.cv_file_id, NEW.user_id) IS NOT DISTINCT FROM (OLD.cv_file_id, OLD.user_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  SELECT f.deleted_at INTO retired_at
  FROM public.files AS f WHERE f.id = NEW.cv_file_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a CV link must use an existing file'
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'expert_profiles_cv_file_fk', TABLE = 'expert_profiles';
  END IF;
  IF retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'a CV link cannot use a retired file'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'expert_profiles_cv_file_available', TABLE = 'expert_profiles';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER expert_profiles_require_available_cv
BEFORE INSERT OR UPDATE OF cv_file_id, user_id ON public.expert_profiles
FOR EACH ROW EXECUTE FUNCTION public.require_available_cv();
--> statement-breakpoint

-- A signing write must take the users lock even with empty personal fields.
-- Reasonless voiding does not change the signature or lift a hold.
CREATE TRIGGER contracts_refuse_after_erasure_insert
BEFORE INSERT ON public.contracts
FOR EACH ROW
WHEN (
  NEW.status = 'signed' OR NEW.signed_at IS NOT NULL OR NEW.signed_file_id IS NOT NULL
  OR NEW.signed_sha256 IS NOT NULL OR NEW.esign_reference IS NOT NULL
  OR NEW.merge_data <> '{}'::jsonb OR NEW.signer_name IS NOT NULL
  OR NEW.signer_ip IS NOT NULL OR NEW.void_reason IS NOT NULL
)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'contracts_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER contracts_refuse_after_erasure_update
BEFORE UPDATE OF expert_id, status, signed_at, signed_file_id, signed_sha256, esign_provider,
  esign_reference, merge_data, signer_name, signer_ip, void_reason
ON public.contracts
FOR EACH ROW
WHEN (
  NEW.expert_id <> OLD.expert_id
  OR (NEW.status = 'signed' AND NEW.status <> OLD.status)
  OR (NEW.signed_at IS NOT NULL AND NEW.signed_at IS DISTINCT FROM OLD.signed_at)
  OR (NEW.signed_file_id IS NOT NULL AND NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id)
  OR (NEW.signed_sha256 IS NOT NULL AND NEW.signed_sha256 IS DISTINCT FROM OLD.signed_sha256)
  OR (NEW.esign_reference IS NOT NULL AND
      (NEW.esign_provider, NEW.esign_reference) IS DISTINCT FROM (OLD.esign_provider, OLD.esign_reference))
  OR (NEW.merge_data <> '{}'::jsonb AND NEW.merge_data <> OLD.merge_data)
  OR (NEW.signer_name IS NOT NULL AND NEW.signer_name IS DISTINCT FROM OLD.signer_name)
  OR (NEW.signer_ip IS NOT NULL AND NEW.signer_ip IS DISTINCT FROM OLD.signer_ip)
  OR (NEW.void_reason IS NOT NULL AND NEW.void_reason IS DISTINCT FROM OLD.void_reason)
)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'contracts_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

-- The users guard sorts first. Lock the PDF against tombstone updates. This
-- also protects an attachment if the users guard is missing: a writer that
-- waits for a pending erasure sees the committed tombstone and must stop.
CREATE FUNCTION public.require_available_contract_pdf() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  deleted timestamptz;
BEGIN
  IF NEW.signed_file_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.signed_file_id, NEW.expert_id, NEW.signed_at)
       IS NOT DISTINCT FROM (OLD.signed_file_id, OLD.expert_id, OLD.signed_at)
     AND NOT (NEW.status = 'signed' AND NEW.status <> OLD.status)
  THEN
    RETURN NEW;
  END IF;

  SELECT deleted_at INTO deleted
  FROM public.files WHERE id = NEW.signed_file_id FOR SHARE;
  -- The FK checks ownership. Reject an invisible file here so the FK cannot
  -- accept a tombstone that was committed after we checked for it.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contract evidence must use an existing file'
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'contracts_signed_file_fk',
            TABLE = 'contracts';
  END IF;
  IF deleted IS NOT NULL THEN
    RAISE EXCEPTION 'contract evidence cannot use a file queued for deletion or already purged'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'contracts_signed_file_available',
            TABLE = 'contracts';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER contracts_require_available_pdf
BEFORE INSERT OR UPDATE OF signed_file_id, expert_id, status, signed_at ON public.contracts
FOR EACH ROW
EXECUTE FUNCTION public.require_available_contract_pdf();
--> statement-breakpoint

CREATE TRIGGER notes_refuse_after_erasure
BEFORE INSERT OR UPDATE OF expert_id, body ON public.notes
FOR EACH ROW
WHEN (NEW.body <> '')
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'notes_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

-- Sorts after assessment_attempts_enforce_rules, so when both fire the
-- stronger lock on the users row is taken first.
CREATE TRIGGER assessment_attempts_refuse_after_erasure
BEFORE INSERT OR UPDATE OF expert_id, responses, grading ON public.assessment_attempts
FOR EACH ROW
WHEN (NEW.responses <> '{}'::jsonb OR NEW.grading IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'assessment_attempts_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

-- provider_reference is the key to the vendor's copy of the document, so a new
-- check is personal data whatever else it holds: erasure has already returned
-- its list of references to delete.
CREATE TRIGGER identity_verifications_refuse_after_erasure_insert
BEFORE INSERT ON public.identity_verifications
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'identity_verifications_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER identity_verifications_refuse_after_erasure_update
BEFORE UPDATE OF expert_id, provider, provider_reference, document_type, document_country,
  failure_reason, result_summary
ON public.identity_verifications
FOR EACH ROW
WHEN (
  (NEW.expert_id, NEW.provider, NEW.provider_reference)
    IS DISTINCT FROM (OLD.expert_id, OLD.provider, OLD.provider_reference)
  OR NEW.document_type IS NOT NULL OR NEW.document_country IS NOT NULL
  OR NEW.failure_reason IS NOT NULL OR NEW.result_summary IS NOT NULL
)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'identity_verifications_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

-- Evidence can describe either person, so both are checked.
CREATE TRIGGER integrity_signals_refuse_after_erasure
BEFORE INSERT OR UPDATE OF expert_id, related_expert_id, evidence, resolution_note
ON public.integrity_signals
FOR EACH ROW
WHEN (NEW.evidence <> '{}'::jsonb OR NEW.resolution_note IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'integrity_signals_expert_id_expert_profiles_user_id_fk',
  'integrity_signals_related_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

-- Moving an application takes its offers, and their messages, with it.
CREATE TRIGGER applications_refuse_after_erasure_insert
BEFORE INSERT ON public.applications
FOR EACH ROW
WHEN (NEW.decline_reason IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'applications_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER applications_refuse_after_erasure_update
BEFORE UPDATE OF expert_id, decline_reason ON public.applications
FOR EACH ROW
WHEN (NEW.expert_id <> OLD.expert_id OR NEW.decline_reason IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'applications_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

CREATE TRIGGER offers_refuse_after_erasure
BEFORE INSERT OR UPDATE OF application_id, message ON public.offers
FOR EACH ROW
WHEN (NEW.message IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'offers_application_id_applications_id_fk'
);
--> statement-breakpoint

CREATE TRIGGER project_assignments_refuse_after_erasure
BEFORE INSERT OR UPDATE OF expert_id, role_title, removal_note ON public.project_assignments
FOR EACH ROW
WHEN (NEW.role_title IS NOT NULL OR NEW.removal_note IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'project_assignments_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint

-- Covers the recipient only. A notification to somebody else that mentions an
-- erased expert has no link to that expert, so no trigger can see it.
CREATE TRIGGER notifications_refuse_after_erasure
BEFORE INSERT OR UPDATE OF recipient_user_id, title, body, data, last_error
ON public.notifications
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'notifications_recipient_user_id_users_id_fk'
);
--> statement-breakpoint

-- 8. Check the rows that already exist. Nothing is repaired: which row is
--    wrong, and what to do about it, is a decision for a person. Only ids are
--    reported, never personal data.
DO $$
DECLARE
  problems text;
BEGIN
  SELECT string_agg(
           format('  - %s: %s row(s), for example %s', rule, total, examples),
           E'\n' ORDER BY rule
         )
  INTO problems
  FROM (
    SELECT rule, count(*) AS total, array_to_string((array_agg(id ORDER BY id))[1:5], ', ') AS examples
    FROM (
      SELECT 'assessment_attempts on a draft version' AS rule, a.id
      FROM public.assessment_attempts a
      JOIN public.assessment_versions v ON v.id = a.assessment_version_id
      WHERE v.published_at IS NULL

      UNION ALL
      SELECT 'contracts on a draft template version', c.id
      FROM public.contracts c
      JOIN public.contract_template_versions v ON v.id = c.template_version_id
      WHERE v.published_at IS NULL

      UNION ALL
      -- The limit can differ per version, so order does not say which attempt
      -- was one too many. Taking the strictest limits first is the order that
      -- lets the most through: if even that fails, the limit was passed.
      SELECT 'assessment_attempts over the attempt limit', ranked.id
      FROM (
        SELECT a.id, v.max_attempts,
               row_number() OVER (
                 PARTITION BY a.expert_id, a.assessment_id
                 ORDER BY v.max_attempts NULLS LAST, a.id
               ) AS position
        FROM public.assessment_attempts a
        JOIN public.assessment_versions v ON v.id = a.assessment_version_id
        WHERE a.status <> 'voided'
      ) ranked
      WHERE ranked.position > ranked.max_attempts

      UNION ALL
      SELECT 'erased experts with personal data in ' || leftover.place, leftover.person
      FROM (
        SELECT 'users' AS place, u.id AS person
        FROM public.users u
        WHERE u.email::text <> 'erased-' || u.id || '@erased.invalid'
           OR u.full_name <> 'Erased user' OR u.password_hash <> '!erased'
        UNION ALL
        SELECT 'expert_profiles', p.user_id
        FROM public.expert_profiles p
        WHERE p.legal_name IS NOT NULL OR p.phone IS NOT NULL OR p.country_code IS NOT NULL
           OR p.timezone IS NOT NULL OR p.linkedin_url IS NOT NULL OR p.headline IS NOT NULL
           OR p.summary IS NOT NULL OR p.years_experience IS NOT NULL
           OR p.skills <> '{}'::text[] OR p.domains <> '{}'::text[]
           OR p.hourly_rate_minor IS NOT NULL OR p.weekly_hours_available IS NOT NULL
           OR p.cv_file_id IS NOT NULL OR p.parsed_cv IS NOT NULL OR p.parsed_cv_at IS NOT NULL
           OR p.embedding IS NOT NULL OR p.embedding_model IS NOT NULL
           OR p.embedded_at IS NOT NULL
        UNION ALL
        SELECT 'sessions', s.user_id FROM public.sessions s
        UNION ALL
        SELECT 'notifications', n.recipient_user_id FROM public.notifications n
        UNION ALL
        SELECT 'files', f.owner_user_id
        FROM public.files f
        WHERE (f.deleted_at IS NULL OR f.original_filename IS NOT NULL OR f.sha256 IS NOT NULL)
          AND NOT EXISTS (
            SELECT 1 FROM public.contracts c
            WHERE c.signed_file_id = f.id AND c.signed_at IS NOT NULL
          )
        UNION ALL
        SELECT 'contracts', c.expert_id
        FROM public.contracts c
        WHERE c.signed_at IS NULL
          AND (c.merge_data <> '{}'::jsonb OR c.signer_name IS NOT NULL
               OR c.signer_ip IS NOT NULL OR c.void_reason IS NOT NULL)
        UNION ALL
        SELECT 'notes', n.expert_id FROM public.notes n WHERE n.body <> ''
        UNION ALL
        SELECT 'assessment_attempts', a.expert_id
        FROM public.assessment_attempts a
        WHERE a.responses <> '{}'::jsonb OR a.grading IS NOT NULL
        UNION ALL
        SELECT 'identity_verifications', i.expert_id
        FROM public.identity_verifications i
        WHERE i.document_type IS NOT NULL OR i.document_country IS NOT NULL
           OR i.failure_reason IS NOT NULL OR i.result_summary IS NOT NULL
        UNION ALL
        SELECT 'integrity_signals', side.person
        FROM public.integrity_signals s
        CROSS JOIN LATERAL (VALUES (s.expert_id), (s.related_expert_id)) AS side (person)
        WHERE s.evidence <> '{}'::jsonb OR s.resolution_note IS NOT NULL
        UNION ALL
        SELECT 'applications', a.expert_id
        FROM public.applications a WHERE a.decline_reason IS NOT NULL
        UNION ALL
        SELECT 'offers', a.expert_id
        FROM public.offers o
        JOIN public.applications a ON a.id = o.application_id
        WHERE o.message IS NOT NULL
        UNION ALL
        SELECT 'project_assignments', a.expert_id
        FROM public.project_assignments a
        WHERE a.role_title IS NOT NULL OR a.removal_note IS NOT NULL
      ) leftover
      JOIN public.users erased ON erased.id = leftover.person
      WHERE erased.anonymized_at IS NOT NULL
    ) found
    GROUP BY rule
  ) summary;

  IF problems IS NOT NULL THEN
    RAISE EXCEPTION E'existing rows break rules this migration adds; nothing was changed:\n%', problems
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'integrity_rules_existing_rows',
            HINT = 'Fix these rows, then migrate again. For erased experts, run eraseExpertPersonalData again with the version that is deployed now.';
  END IF;
END
$$;

-- Triggers. Hand-written: drizzle-kit does not model triggers.
-- Each one enforces a rule that must hold for every writer, including raw SQL.
-- Trigger functions that read or write tables pin search_path, so they behave
-- the same whatever the caller's search_path is.

-- 1. updated_at is always the time of the last change.
--    A table added later must add its own trigger (a test fails otherwise):
--      CREATE TRIGGER <table>_set_updated_at BEFORE UPDATE ON <table>
--      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT table_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      target.table_name || '_set_updated_at',
      target.table_name
    );
  END LOOP;
END
$$;
--> statement-breakpoint

-- 2. Every expert user has exactly one profile, from the moment they exist.
CREATE FUNCTION create_expert_profile() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO expert_profiles (user_id) VALUES (NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint

CREATE TRIGGER users_create_expert_profile
AFTER INSERT ON users
FOR EACH ROW
WHEN (NEW.role = 'expert')
EXECUTE FUNCTION create_expert_profile();
--> statement-breakpoint

-- 3. events is append-only.
CREATE FUNCTION forbid_events_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation',
          HINT = 'Record a new event instead of changing history.';
END
$$;
--> statement-breakpoint

CREATE TRIGGER events_append_only
BEFORE UPDATE OR DELETE ON events
FOR EACH ROW
EXECUTE FUNCTION forbid_events_change();
--> statement-breakpoint

CREATE TRIGGER events_no_truncate
BEFORE TRUNCATE ON events
FOR EACH STATEMENT
EXECUTE FUNCTION forbid_events_change();
--> statement-breakpoint

-- Ordinary triggers do not fire when session_replication_role = replica (any
-- superuser, and rds_superuser on RDS, can set it). ENABLE ALWAYS closes that
-- path. It is safe for logical replication: only INSERTs are ever replicated
-- for this table. What remains is DDL by the table owner (DISABLE TRIGGER,
-- DROP), which is why the application must not connect as the owner; see
-- "Roles and grants" in docs/data-model.md.
ALTER TABLE events ENABLE ALWAYS TRIGGER events_append_only;
--> statement-breakpoint
ALTER TABLE events ENABLE ALWAYS TRIGGER events_no_truncate;
--> statement-breakpoint

-- 4. A published assessment version or contract template version never
--    changes and is never deleted: graded attempts and signed contracts point
--    at it. Deleting the parent assessment or template cascades to the
--    versions, so that is refused too; archive instead.
CREATE FUNCTION forbid_change_after_publish() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% row % is published: % is not allowed', TG_TABLE_NAME, OLD.id, TG_OP
    USING ERRCODE = 'restrict_violation',
          HINT = 'Create a new version instead.';
END
$$;
--> statement-breakpoint

CREATE TRIGGER assessment_versions_immutable_once_published
BEFORE UPDATE OR DELETE ON assessment_versions
FOR EACH ROW
WHEN (OLD.published_at IS NOT NULL)
EXECUTE FUNCTION forbid_change_after_publish();
--> statement-breakpoint

CREATE TRIGGER contract_template_versions_immutable_once_published
BEFORE UPDATE OR DELETE ON contract_template_versions
FOR EACH ROW
WHEN (OLD.published_at IS NOT NULL)
EXECUTE FUNCTION forbid_change_after_publish();
--> statement-breakpoint

-- 5. An attempt is taken against a published version, and never more often
--    than that version allows. Drafts are editable, so an attempt on a draft
--    would be an attempt whose questions can still change.
--
--    The limit counts every attempt by the expert on the assessment, across
--    versions, except voided ones (ops voids an attempt to give the try back).
--    Locking the expert's profile row makes concurrent starts by one expert
--    take turns, so the count cannot be raced at READ COMMITTED. It is a row
--    lock, not an advisory lock, on purpose: row locks live in the row, so a
--    bulk import of a million attempts cannot exhaust the shared lock table.
--    FOR NO KEY UPDATE does not block the foreign-key checks of other inserts.
CREATE FUNCTION enforce_attempt_rules() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  version record;
  used integer;
BEGIN
  SELECT published_at, max_attempts INTO version
  FROM assessment_versions
  WHERE id = NEW.assessment_version_id;

  IF NOT FOUND THEN
    RETURN NEW; -- the foreign key reports the missing version
  END IF;

  IF version.published_at IS NULL THEN
    RAISE EXCEPTION 'assessment version % is a draft and cannot be attempted', NEW.assessment_version_id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempts_published_version',
            TABLE = 'assessment_attempts';
  END IF;

  IF TG_OP = 'INSERT' AND version.max_attempts IS NOT NULL AND NEW.status <> 'voided' THEN
    PERFORM 1 FROM expert_profiles WHERE user_id = NEW.expert_id FOR NO KEY UPDATE;
    SELECT count(*) INTO used
    FROM assessment_attempts
    WHERE expert_id = NEW.expert_id
      AND assessment_id = NEW.assessment_id
      AND status <> 'voided';
    IF used >= version.max_attempts THEN
      RAISE EXCEPTION 'attempt limit reached: % of % attempts used', used, version.max_attempts
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'assessment_attempts_max_attempts',
              TABLE = 'assessment_attempts';
    END IF;
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER assessment_attempts_enforce_rules
BEFORE INSERT OR UPDATE OF assessment_version_id ON assessment_attempts
FOR EACH ROW
EXECUTE FUNCTION enforce_attempt_rules();
--> statement-breakpoint

-- 6. A contract is rendered from a published template version.
CREATE FUNCTION require_published_template_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM contract_template_versions
    WHERE id = NEW.template_version_id AND published_at IS NULL
  ) THEN
    RAISE EXCEPTION 'contract template version % is a draft and cannot be sent', NEW.template_version_id
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'contracts_published_template_version',
            TABLE = 'contracts';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER contracts_require_published_template_version
BEFORE INSERT OR UPDATE OF template_version_id ON contracts
FOR EACH ROW
EXECUTE FUNCTION require_published_template_version();
--> statement-breakpoint

-- 7. The evidence of a signed contract is frozen: who signed which text, when,
--    and the hash of the signed file. The only status change left is to
--    'voided'. Personal columns (merge_data, signer_name, signer_ip) stay
--    writable so an erasure request can still be honoured.
CREATE FUNCTION freeze_signed_contract() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (NEW.expert_id, NEW.template_id, NEW.template_version_id)
       IS DISTINCT FROM (OLD.expert_id, OLD.template_id, OLD.template_version_id)
     OR NEW.signed_at IS DISTINCT FROM OLD.signed_at
     OR NEW.signed_sha256 IS DISTINCT FROM OLD.signed_sha256
     OR NEW.signed_file_id IS DISTINCT FROM OLD.signed_file_id
     OR NEW.esign_provider IS DISTINCT FROM OLD.esign_provider
     OR NEW.esign_reference IS DISTINCT FROM OLD.esign_reference
     OR NEW.status NOT IN ('signed', 'voided')
  THEN
    RAISE EXCEPTION 'contract % is signed: its evidence can no longer be changed', OLD.id
      USING ERRCODE = 'restrict_violation',
            HINT = 'Void it and issue a new contract.';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER contracts_freeze_signed
BEFORE UPDATE ON contracts
FOR EACH ROW
WHEN (OLD.signed_at IS NOT NULL AND OLD.status IN ('signed', 'voided'))
EXECUTE FUNCTION freeze_signed_contract();
--> statement-breakpoint

CREATE FUNCTION forbid_signed_contract_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'contract % was signed and cannot be deleted', OLD.id
    USING ERRCODE = 'restrict_violation';
END
$$;
--> statement-breakpoint

CREATE TRIGGER contracts_keep_signed
BEFORE DELETE ON contracts
FOR EACH ROW
WHEN (OLD.signed_at IS NOT NULL)
EXECUTE FUNCTION forbid_signed_contract_delete();
--> statement-breakpoint

-- 8. What a job step asks for cannot change once an application has that
--    step: a "passed" on quiz A must not turn into a "passed" on quiz B.
--    Position and config stay editable.
CREATE FUNCTION freeze_used_job_step() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM application_steps WHERE job_step_id = OLD.id) THEN
    RAISE EXCEPTION 'job step % is in use by applications: its kind and assessment are fixed', OLD.id
      USING ERRCODE = 'restrict_violation',
            HINT = 'Close the job and publish a new one, or add a new step.';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER job_steps_freeze_once_used
BEFORE UPDATE ON job_steps
FOR EACH ROW
WHEN (NEW.kind IS DISTINCT FROM OLD.kind OR NEW.assessment_id IS DISTINCT FROM OLD.assessment_id)
EXECUTE FUNCTION freeze_used_job_step();
--> statement-breakpoint

-- 9. status_changed_at follows status. Every ops queue sorts by it, so one
--    writer forgetting it would put a row in the wrong place in every queue.
--    A writer that sets it explicitly in the same statement (a backfill, the
--    seed) is left alone.
CREATE FUNCTION touch_status_changed_at() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.status_changed_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER applications_touch_status_changed_at
BEFORE UPDATE ON applications
FOR EACH ROW
WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status_changed_at = OLD.status_changed_at)
EXECUTE FUNCTION touch_status_changed_at();
--> statement-breakpoint

CREATE TRIGGER application_steps_touch_status_changed_at
BEFORE UPDATE ON application_steps
FOR EACH ROW
WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status_changed_at = OLD.status_changed_at)
EXECUTE FUNCTION touch_status_changed_at();

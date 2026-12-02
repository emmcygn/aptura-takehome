-- Older text, including already-erased addenda, remains in place.
CREATE FUNCTION public.require_agreement_addendum_text() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'a new addendum requires agreement text'
    USING ERRCODE = 'check_violation',
          CONSTRAINT = 'agreement_addenda_text_required',
          TABLE = 'agreement_addenda';
END
$$;
--> statement-breakpoint
CREATE TRIGGER agreement_addenda_require_text
BEFORE INSERT ON public.agreement_addenda
FOR EACH ROW WHEN (NEW.terms_text IS NULL)
EXECUTE FUNCTION public.require_agreement_addendum_text();
--> statement-breakpoint
CREATE FUNCTION public.retain_pipeline_evidence() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% evidence must be retained', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = TG_ARGV[0],
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER agreement_addenda_no_delete
BEFORE DELETE ON public.agreement_addenda
FOR EACH ROW EXECUTE FUNCTION public.retain_pipeline_evidence('agreement_addenda_no_delete');
--> statement-breakpoint
ALTER TABLE public.agreement_addenda ENABLE ALWAYS TRIGGER agreement_addenda_no_delete;
--> statement-breakpoint
CREATE TRIGGER agreement_addenda_no_truncate
BEFORE TRUNCATE ON public.agreement_addenda
FOR EACH STATEMENT EXECUTE FUNCTION public.retain_pipeline_evidence('agreement_addenda_no_truncate');
--> statement-breakpoint
ALTER TABLE public.agreement_addenda ENABLE ALWAYS TRIGGER agreement_addenda_no_truncate;
--> statement-breakpoint
CREATE TRIGGER project_assignment_terms_no_delete
BEFORE DELETE ON public.project_assignment_terms
FOR EACH ROW EXECUTE FUNCTION public.retain_pipeline_evidence('project_assignment_terms_no_delete');
--> statement-breakpoint
ALTER TABLE public.project_assignment_terms ENABLE ALWAYS TRIGGER project_assignment_terms_no_delete;
--> statement-breakpoint
CREATE TRIGGER project_assignment_terms_no_truncate
BEFORE TRUNCATE ON public.project_assignment_terms
FOR EACH STATEMENT EXECUTE FUNCTION public.retain_pipeline_evidence('project_assignment_terms_no_truncate');
--> statement-breakpoint
ALTER TABLE public.project_assignment_terms ENABLE ALWAYS TRIGGER project_assignment_terms_no_truncate;
--> statement-breakpoint
-- Replacing these two triggers in place, instead of dropping them, does not
-- block reads.
CREATE OR REPLACE TRIGGER project_invitations_freeze_terms
BEFORE UPDATE ON public.project_invitations
FOR EACH ROW
WHEN (
  (OLD.id, OLD.project_id, OLD.expert_id, OLD.rate_minor, OLD.currency, OLD.rate_unit,
   OLD.hours_per_week, OLD.starts_on, OLD.expires_at)
  IS DISTINCT FROM
  (NEW.id, NEW.project_id, NEW.expert_id, NEW.rate_minor, NEW.currency, NEW.rate_unit,
   NEW.hours_per_week, NEW.starts_on, NEW.expires_at)
  OR (NEW.message IS NOT NULL AND NEW.message IS DISTINCT FROM OLD.message)
  OR (OLD.status <> 'pending' AND NEW.status <> OLD.status)
  OR (OLD.responded_at IS NOT NULL AND NEW.responded_at IS DISTINCT FROM OLD.responded_at)
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER offers_freeze_sent_terms
BEFORE UPDATE ON public.offers
FOR EACH ROW
WHEN (
  OLD.status <> 'draft'
  AND (
    (OLD.id, OLD.application_id, OLD.project_id, OLD.rate_minor, OLD.currency, OLD.rate_unit,
     OLD.hours_per_week, OLD.starts_on, OLD.sent_at, OLD.expires_at)
    IS DISTINCT FROM
    (NEW.id, NEW.application_id, NEW.project_id, NEW.rate_minor, NEW.currency, NEW.rate_unit,
     NEW.hours_per_week, NEW.starts_on, NEW.sent_at, NEW.expires_at)
    OR (NEW.message IS NOT NULL AND NEW.message IS DISTINCT FROM OLD.message)
    OR NEW.status = 'draft'
    OR (OLD.status <> 'sent' AND NEW.status <> OLD.status
        AND NOT (OLD.status = 'accepted' AND NEW.status = 'withdrawn'))
    OR (OLD.responded_at IS NOT NULL AND NEW.responded_at IS DISTINCT FROM OLD.responded_at)
  )
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
CREATE TRIGGER step_waivers_freeze_terms
BEFORE UPDATE ON public.step_waivers
FOR EACH ROW
WHEN (
  (NEW.application_step_id, NEW.waived_by, NEW.waived_at)
    IS DISTINCT FROM (OLD.application_step_id, OLD.waived_by, OLD.waived_at)
  OR (NEW.reason IS NOT NULL AND NEW.reason IS DISTINCT FROM OLD.reason)
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
ALTER TABLE public.step_waivers ENABLE ALWAYS TRIGGER step_waivers_freeze_terms;
--> statement-breakpoint
-- Only erasure can clear a reason. It is permanent, so reading it needs no
-- lock. Core sets it before any module's `run` hook, in the same transaction,
-- so this can already see it.
--
-- This trigger also runs in replica mode, but it relies on
-- users_guard_erasure, applications_keep_linked_owner and
-- application_steps_freeze_identity. Those, and foreign key checks, do not. A
-- session allowed to use replica mode could get around them and clear the
-- reason for an expert who has not been erased.
CREATE FUNCTION public.clear_waiver_reason_after_erasure() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.application_steps s
    JOIN public.applications a ON a.id = s.application_id
    JOIN public.users u ON u.id = a.expert_id
    WHERE s.id = OLD.application_step_id AND u.anonymized_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'a waiver reason can be cleared only after the expert is erased'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'step_waivers_reason_erasure_only',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER step_waivers_reason_erasure_only
BEFORE UPDATE ON public.step_waivers
FOR EACH ROW WHEN (OLD.reason IS NOT NULL AND NEW.reason IS NULL)
EXECUTE FUNCTION public.clear_waiver_reason_after_erasure();
--> statement-breakpoint
ALTER TABLE public.step_waivers ENABLE ALWAYS TRIGGER step_waivers_reason_erasure_only;
--> statement-breakpoint
-- Repeating a decision compares it with every waiver that it saved, so a
-- waiver cannot be deleted and added again with different details.
CREATE TRIGGER step_waivers_no_delete
BEFORE DELETE ON public.step_waivers
FOR EACH ROW EXECUTE FUNCTION public.retain_pipeline_evidence('step_waivers_no_delete');
--> statement-breakpoint
ALTER TABLE public.step_waivers ENABLE ALWAYS TRIGGER step_waivers_no_delete;
--> statement-breakpoint
CREATE TRIGGER step_waivers_no_truncate
BEFORE TRUNCATE ON public.step_waivers
FOR EACH STATEMENT EXECUTE FUNCTION public.retain_pipeline_evidence('step_waivers_no_truncate');
--> statement-breakpoint
ALTER TABLE public.step_waivers ENABLE ALWAYS TRIGGER step_waivers_no_truncate;
--> statement-breakpoint
-- Waivers with reasons already lock this row through the erasure guard.
-- A reasonless waiver also needs the lock to serialize with an owner move.
CREATE FUNCTION public.lock_application_for_reasonless_waiver() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM public.application_steps s
  JOIN public.applications a ON a.id = s.application_id
  WHERE s.id = NEW.application_step_id
  FOR SHARE OF a;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a waiver requires an existing application step'
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'step_waivers_application_step_fk',
            TABLE = 'step_waivers';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER step_waivers_lock_reasonless_application
BEFORE INSERT ON public.step_waivers
FOR EACH ROW WHEN (NEW.reason IS NULL)
EXECUTE FUNCTION public.lock_application_for_reasonless_waiver();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.verify_pipeline_links() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  linked_application uuid;
  owner uuid;
  source record;
  other record;
  locked_offer record;
  old_offer_found boolean := false;
  new_offer_found boolean := false;
  earlier_text boolean := false;
  missing_key text;
  problem text;
BEGIN
  IF TG_TABLE_NAME IN ('project_consents', 'agreement_addenda') THEN
    IF NEW.offer_id IS NOT NULL THEN
      IF TG_TABLE_NAME = 'agreement_addenda' THEN
        earlier_text := NEW.consent_id IS NULL;
      END IF;
      -- The checks below for existing consent and text need a new snapshot
      -- after the offer lock.
      IF earlier_text
         AND current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted')
      THEN
        RAISE EXCEPTION 'agreement text without consent cannot be checked at isolation level %',
          current_setting('transaction_isolation')
          USING ERRCODE = 'invalid_transaction_state',
                CONSTRAINT = 'agreement_addenda_read_committed',
                TABLE = TG_TABLE_NAME,
                HINT = 'Use a READ COMMITTED transaction. Retrying at this level cannot succeed.';
      END IF;
      SELECT application_id INTO linked_application FROM public.offers WHERE id = NEW.offer_id;
      IF NOT FOUND THEN
        missing_key := TG_TABLE_NAME || '_offer_fk';
      ELSE
        SELECT expert_id INTO owner
        FROM public.applications WHERE id = linked_application FOR SHARE;
        -- Text without consent takes the stronger lock, so it waits for other
        -- text and for consent. Upgrading from FOR SHARE could deadlock.
        IF earlier_text THEN
          SELECT * INTO source FROM public.offers WHERE id = NEW.offer_id FOR NO KEY UPDATE;
        ELSE
          SELECT * INTO source FROM public.offers WHERE id = NEW.offer_id FOR SHARE;
        END IF;
        IF NOT FOUND THEN
          missing_key := TG_TABLE_NAME || '_offer_fk';
        END IF;
      END IF;
      IF missing_key IS NOT NULL THEN
        RAISE EXCEPTION '% refers to a record that does not exist', TG_TABLE_NAME
          USING ERRCODE = 'foreign_key_violation',
                CONSTRAINT = missing_key,
                TABLE = TG_TABLE_NAME;
      END IF;
      IF source.application_id IS DISTINCT FROM linked_application THEN
        RAISE EXCEPTION 'the offer moved while it was being checked'
          USING ERRCODE = 'serialization_failure',
                CONSTRAINT = 'pipeline_offer_moved',
                TABLE = TG_TABLE_NAME;
      END IF;
      IF owner IS DISTINCT FROM NEW.expert_id OR source.status = 'draft' THEN
        problem := 'is not for this expert''s sent offer and project';
      ELSIF source.project_id IS DISTINCT FROM NEW.project_id THEN
        -- Text with no project is also allowed for an offer accepted before
        -- consent was saved. Nothing records which tests that expert saw. It
        -- is allowed once, and never after consent. The offer lock above makes
        -- other writers take turns.
        IF TG_TABLE_NAME = 'project_consents'
           OR NEW.project_id IS NOT NULL
           OR source.status <> 'accepted'
           OR EXISTS (SELECT 1 FROM public.project_consents WHERE offer_id = NEW.offer_id)
           OR EXISTS (SELECT 1 FROM public.agreement_addenda WHERE offer_id = NEW.offer_id)
        THEN
          problem := 'is not for this expert''s sent offer and project';
        ELSIF NEW.accepted_at IS DISTINCT FROM source.responded_at
              OR cardinality(NEW.test_assessment_ids) <> 0
        THEN
          problem := 'must preserve the exact earlier acceptance without test IDs';
        END IF;
      END IF;
    ELSIF NEW.invitation_id IS NOT NULL THEN
      -- The composite foreign key checks the expert and project.
      SELECT * INTO source
      FROM public.project_invitations WHERE id = NEW.invitation_id FOR SHARE;
      IF NOT FOUND THEN
        missing_key := TG_TABLE_NAME || '_invitation_fk';
      END IF;
    ELSE
      RETURN NEW; -- the source check reports this
    END IF;

    IF missing_key IS NOT NULL THEN
      NULL; -- refused below
    ELSIF TG_TABLE_NAME = 'project_consents' THEN
      IF (NEW.rate_minor, NEW.currency, NEW.rate_unit, NEW.hours_per_week, NEW.starts_on)
         IS DISTINCT FROM
         (source.rate_minor, source.currency, source.rate_unit, source.hours_per_week,
          source.starts_on)
      THEN
        problem := coalesce(problem, 'does not have the terms that were sent');
      END IF;
    ELSIF NEW.consent_id IS NOT NULL THEN
      SELECT * INTO other FROM public.project_consents WHERE id = NEW.consent_id FOR SHARE;
      IF NOT FOUND THEN
        missing_key := 'agreement_addenda_consent_fk';
      ELSIF (
        (NEW.offer_id, NEW.invitation_id, NEW.consent_generation, NEW.requirements_revision)
        IS DISTINCT FROM
        (other.offer_id, other.invitation_id, other.consent_generation,
         other.requirements_revision)
      ) THEN
        problem := coalesce(problem, 'does not match its consent');
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'offer_supersessions' THEN
    -- Use only the rows from the locking scan. A second query at READ
    -- COMMITTED could see an offer that was invisible when this scan began.
    FOR locked_offer IN
      SELECT id, application_id, project_id, status FROM public.offers
      WHERE id IN (NEW.old_offer_id, NEW.new_offer_id) ORDER BY id FOR SHARE
    LOOP
      IF locked_offer.id = NEW.old_offer_id THEN
        source := locked_offer;
        old_offer_found := true;
      END IF;
      IF locked_offer.id = NEW.new_offer_id THEN
        other := locked_offer;
        new_offer_found := true;
      END IF;
    END LOOP;
    IF NOT old_offer_found THEN
      missing_key := 'offer_supersessions_old_offer_fk';
    ELSIF NOT new_offer_found THEN
      missing_key := 'offer_supersessions_new_offer_fk';
    END IF;
    IF missing_key IS NOT NULL THEN
      NULL; -- refused below
    ELSIF (source.application_id, source.project_id)
          IS DISTINCT FROM (other.application_id, other.project_id)
          OR source.status = 'draft' OR other.status = 'draft'
    THEN
      problem := 'must link two sent offers on one application';
    END IF;

  ELSIF TG_TABLE_NAME = 'provider_operations' THEN
    IF NEW.contract_id IS NOT NULL THEN
      SELECT expert_id INTO owner FROM public.contracts WHERE id = NEW.contract_id FOR SHARE;
      IF NOT FOUND THEN
        missing_key := 'provider_operations_contract_fk';
      ELSIF owner <> NEW.expert_id THEN
        problem := 'must use this expert''s contract';
      END IF;
    END IF;
    IF NEW.identity_verification_id IS NOT NULL THEN
      SELECT expert_id INTO owner
      FROM public.identity_verifications WHERE id = NEW.identity_verification_id FOR SHARE;
      IF NOT FOUND THEN
        missing_key := coalesce(missing_key, 'provider_operations_identity_fk');
      ELSIF owner <> NEW.expert_id THEN
        problem := coalesce(problem, 'must use this expert''s identity check');
      END IF;
    END IF;

  ELSIF TG_TABLE_NAME = 'project_assignment_terms' THEN
    SELECT * INTO source FROM public.project_consents WHERE id = NEW.consent_id FOR SHARE;
    IF NOT FOUND THEN
      missing_key := 'project_assignment_terms_consent_fk';
    END IF;
    SELECT expert_id, project_id INTO other
    FROM public.project_assignments WHERE id = NEW.assignment_id FOR SHARE;
    IF NOT FOUND THEN
      missing_key := coalesce(missing_key, 'project_assignment_terms_assignment_fk');
    END IF;
    IF missing_key IS NOT NULL THEN
      NULL; -- refused below
    ELSIF (source.expert_id, source.project_id)
          IS DISTINCT FROM (other.expert_id, other.project_id)
    THEN
      problem := 'must use consent from the same expert and project';
    ELSIF (NEW.rate_minor, NEW.currency, NEW.rate_unit, NEW.hours_per_week, NEW.starts_on)
          IS DISTINCT FROM
          (source.rate_minor, source.currency, source.rate_unit, source.hours_per_week,
           source.starts_on)
    THEN
      problem := 'must have the terms the expert agreed to';
    END IF;
  END IF;

  IF missing_key IS NOT NULL THEN
    RAISE EXCEPTION '% refers to a record that does not exist', TG_TABLE_NAME
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = missing_key,
            TABLE = TG_TABLE_NAME;
  END IF;
  IF problem IS NOT NULL THEN
    RAISE EXCEPTION '% %', TG_TABLE_NAME, problem
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'pipeline_links_match',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.keep_linked_owner() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  linked boolean;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'linked records cannot be checked at isolation level %',
      current_setting('transaction_isolation')
      USING ERRCODE = 'invalid_transaction_state',
            CONSTRAINT = 'pipeline_linked_owner_read_committed',
            TABLE = TG_TABLE_NAME,
            HINT = 'Use a READ COMMITTED transaction. Retrying at this level cannot succeed.';
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'contracts' THEN
      linked := EXISTS (SELECT 1 FROM public.provider_operations WHERE contract_id = OLD.id);
    WHEN 'identity_verifications' THEN
      linked := EXISTS (
        SELECT 1 FROM public.provider_operations WHERE identity_verification_id = OLD.id
      );
    WHEN 'project_assignments' THEN
      linked := EXISTS (
        SELECT 1 FROM public.project_assignment_terms WHERE assignment_id = OLD.id
      );
    ELSE
      linked := EXISTS (
        SELECT 1 FROM public.application_steps s
        JOIN public.step_waivers w ON w.application_step_id = s.id
        WHERE s.application_id = OLD.id
      ) OR EXISTS (
        SELECT 1 FROM public.application_decision_requests WHERE application_id = OLD.id
      ) OR EXISTS (
        SELECT 1 FROM public.offers o
        WHERE o.application_id = OLD.id
          AND (EXISTS (SELECT 1 FROM public.project_consents c WHERE c.offer_id = o.id)
            OR EXISTS (SELECT 1 FROM public.agreement_addenda d WHERE d.offer_id = o.id))
      );
  END CASE;
  IF linked THEN
    RAISE EXCEPTION '% has linked agreements, decisions, waivers or provider work', TG_TABLE_NAME
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'pipeline_linked_owner_frozen',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- Saved records refer to these rows by ID, and foreign keys only check that a
-- row with that ID exists. One statement could change a row's ID and give the
-- old ID to another expert's row, and the saved records would then belong to
-- that expert. Swapping two users' IDs could also make a live expert look
-- erased. So these IDs never change, even if nothing refers to the row yet.
-- This reads nothing and takes no locks, so a new link can't race with it.
CREATE FUNCTION public.refuse_id_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% IDs cannot change', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'record_id_frozen',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER users_keep_id
BEFORE UPDATE ON public.users
FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id)
EXECUTE FUNCTION public.refuse_id_change();
--> statement-breakpoint
ALTER TABLE public.users ENABLE ALWAYS TRIGGER users_keep_id;
--> statement-breakpoint
CREATE TRIGGER applications_keep_id
BEFORE UPDATE ON public.applications
FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id)
EXECUTE FUNCTION public.refuse_id_change();
--> statement-breakpoint
ALTER TABLE public.applications ENABLE ALWAYS TRIGGER applications_keep_id;
--> statement-breakpoint
CREATE TRIGGER application_steps_keep_id
BEFORE UPDATE ON public.application_steps
FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id)
EXECUTE FUNCTION public.refuse_id_change();
--> statement-breakpoint
ALTER TABLE public.application_steps ENABLE ALWAYS TRIGGER application_steps_keep_id;
--> statement-breakpoint
CREATE TRIGGER contracts_keep_id
BEFORE UPDATE ON public.contracts
FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id)
EXECUTE FUNCTION public.refuse_id_change();
--> statement-breakpoint
ALTER TABLE public.contracts ENABLE ALWAYS TRIGGER contracts_keep_id;
--> statement-breakpoint
CREATE TRIGGER identity_verifications_keep_id
BEFORE UPDATE ON public.identity_verifications
FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id)
EXECUTE FUNCTION public.refuse_id_change();
--> statement-breakpoint
ALTER TABLE public.identity_verifications
ENABLE ALWAYS TRIGGER identity_verifications_keep_id;
--> statement-breakpoint
CREATE TRIGGER project_assignments_keep_id
BEFORE UPDATE ON public.project_assignments
FOR EACH ROW WHEN (NEW.id IS DISTINCT FROM OLD.id)
EXECUTE FUNCTION public.refuse_id_change();
--> statement-breakpoint
ALTER TABLE public.project_assignments ENABLE ALWAYS TRIGGER project_assignments_keep_id;
--> statement-breakpoint

-- A saved decision keeps a hash of what ops was shown. It must be present at
-- first, and the expert must not be erased. Callers lock the users, then the
-- application, before this insert. These locks repeat theirs, so they never
-- wait after another row has been written. The application is read again after
-- its lock, as in refuse_private_reason_after_erasure.
CREATE FUNCTION public.check_new_decision_request() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  person uuid;
  person_now uuid;
  erased_at timestamptz;
BEGIN
  IF NEW.review_version IS NULL THEN
    RAISE EXCEPTION 'a new decision request requires a review version'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'application_decision_requests_version_required',
            TABLE = TG_TABLE_NAME;
  END IF;
  SELECT expert_id INTO person FROM public.applications WHERE id = NEW.application_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'a decision request requires an existing application'
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'application_decision_requests_application_fk',
            TABLE = TG_TABLE_NAME;
  END IF;
  SELECT anonymized_at INTO erased_at FROM public.users WHERE id = person FOR KEY SHARE;
  SELECT expert_id INTO person_now
  FROM public.applications WHERE id = NEW.application_id FOR SHARE;
  IF person_now IS DISTINCT FROM person THEN
    RAISE EXCEPTION 'the application moved to another expert while it was being checked'
      USING ERRCODE = 'serialization_failure',
            CONSTRAINT = 'application_decision_requests_owner_moved',
            TABLE = TG_TABLE_NAME;
  END IF;
  IF erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'the personal data of expert % has been erased', person
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'expert_personal_data_erased',
            TABLE = TG_TABLE_NAME,
            HINT = 'Drop this write. Retrying cannot succeed.';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER application_decision_requests_check_new
BEFORE INSERT ON public.application_decision_requests
FOR EACH ROW EXECUTE FUNCTION public.check_new_decision_request();
--> statement-breakpoint
ALTER TABLE public.application_decision_requests
ENABLE ALWAYS TRIGGER application_decision_requests_check_new;
--> statement-breakpoint

-- The only change allowed is clearing the hash of an erased expert. Erasure is
-- permanent, so reading it needs no lock. Core sets it before any module's
-- `run` hook, in the same transaction, so this can already see it.
--
-- This trigger also runs in replica mode, but it relies on
-- users_guard_erasure, applications_keep_linked_owner and foreign key checks,
-- which do not. A session allowed to use replica mode could get around them
-- and clear the hash of an expert who has not been erased. It still could not
-- set a different hash.
CREATE FUNCTION public.keep_decision_request() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (to_jsonb(OLD) - 'review_version') IS DISTINCT FROM (to_jsonb(NEW) - 'review_version')
     OR NEW.review_version IS NOT NULL
     OR NOT EXISTS (
       SELECT 1
       FROM public.applications a
       JOIN public.users u ON u.id = a.expert_id
       WHERE a.id = OLD.application_id AND u.anonymized_at IS NOT NULL
     )
  THEN
    RAISE EXCEPTION 'a saved decision request cannot be changed'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'application_decision_requests_frozen',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER application_decision_requests_frozen
BEFORE UPDATE ON public.application_decision_requests
FOR EACH ROW EXECUTE FUNCTION public.keep_decision_request();
--> statement-breakpoint
ALTER TABLE public.application_decision_requests
ENABLE ALWAYS TRIGGER application_decision_requests_frozen;
--> statement-breakpoint
CREATE TRIGGER application_decision_requests_no_delete
BEFORE DELETE ON public.application_decision_requests
FOR EACH ROW
EXECUTE FUNCTION public.retain_pipeline_evidence('application_decision_requests_no_delete');
--> statement-breakpoint
ALTER TABLE public.application_decision_requests
ENABLE ALWAYS TRIGGER application_decision_requests_no_delete;
--> statement-breakpoint
CREATE TRIGGER application_decision_requests_no_truncate
BEFORE TRUNCATE ON public.application_decision_requests
FOR EACH STATEMENT
EXECUTE FUNCTION public.retain_pipeline_evidence('application_decision_requests_no_truncate');
--> statement-breakpoint
ALTER TABLE public.application_decision_requests
ENABLE ALWAYS TRIGGER application_decision_requests_no_truncate;

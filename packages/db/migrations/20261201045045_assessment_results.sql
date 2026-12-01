-- BEGIN HAND-WRITTEN ASSESSMENT TIMESTAMP PREFLIGHT
-- Run before generated DDL. Hold the same table locks needed by the DDL, in
-- the same order, so a writer cannot invalidate the scan before the checks are
-- in place, and the upgrade cannot deadlock with a reader.
LOCK TABLE public.application_steps, public.expert_step_results, public.assessment_attempts IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
  bad record;
BEGIN
  SELECT * INTO bad
  FROM (
    SELECT 'assessment_attempts' AS table_name, a.id, stamp.column_name, stamp.value
    FROM public.assessment_attempts a
    CROSS JOIN LATERAL (VALUES
      ('started_at', a.started_at), ('due_at', a.due_at), ('submitted_at', a.submitted_at),
      ('graded_at', a.graded_at), ('created_at', a.created_at)
    ) AS stamp(column_name, value)
    UNION ALL
    SELECT 'expert_step_results', r.id, stamp.column_name, stamp.value
    FROM public.expert_step_results r
    CROSS JOIN LATERAL (VALUES
      ('decided_at', r.decided_at), ('expires_at', r.expires_at)
    ) AS stamp(column_name, value)
  ) AS saved
  WHERE NOT isfinite(saved.value)
     OR saved.value < timestamptz '0001-01-01 00:00:00+00'
     OR saved.value >= timestamptz '10000-01-01 00:00:00+00'
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'existing timestamp is outside UTC years 1–9999; nothing was changed: % row %: %',
      bad.table_name, bad.id, bad.column_name
      USING ERRCODE = 'check_violation',
            TABLE = bad.table_name,
            CONSTRAINT = bad.table_name || '_' || bad.column_name || '_range';
  END IF;
END
$$;
--> statement-breakpoint
-- END HAND-WRITTEN ASSESSMENT TIMESTAMP PREFLIGHT

CREATE TABLE "assessment_result_baselines" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"score" numeric(5, 2),
	"decided_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"source_application_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "assessment_result_baselines_key_unique" UNIQUE("expert_id","assessment_id","kind"),
	CONSTRAINT "assessment_result_baselines_decided_at_range" CHECK (isfinite("decided_at") AND "decided_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "decided_at" < timestamptz '10000-01-01 00:00:00+00'),
	CONSTRAINT "assessment_result_baselines_expires_at_range" CHECK (isfinite("expires_at") AND "expires_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "expires_at" < timestamptz '10000-01-01 00:00:00+00'),
	CONSTRAINT "assessment_result_baselines_kind_check" CHECK ("kind" IN ('assessment', 'project_test')),
	CONSTRAINT "assessment_result_baselines_status_check" CHECK ("status" IN ('passed', 'failed')),
	CONSTRAINT "assessment_result_baselines_score_check" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 100)),
	CONSTRAINT "assessment_result_baselines_expiry_check" CHECK (expires_at IS NULL OR expires_at > decided_at)
);
--> statement-breakpoint
CREATE TABLE "assessment_attempt_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"reason" text,
	"input_hash" text,
	"quota_floor" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_attempt_grants_request_unique" UNIQUE("expert_id","request_id"),
	CONSTRAINT "assessment_attempt_grants_created_at_range" CHECK (isfinite("created_at") AND "created_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "created_at" < timestamptz '10000-01-01 00:00:00+00'),
	CONSTRAINT "assessment_attempt_grants_quota_floor_check" CHECK (quota_floor >= 1),
	CONSTRAINT "assessment_attempt_grants_private_fields_check" CHECK (
    (reason IS NULL AND input_hash IS NULL) OR
    (reason IS NOT NULL AND input_hash IS NOT NULL AND
      length(reason) <= 1000 AND length(btrim(reason)) >= 10 AND input_hash ~ '^[0-9a-f]{64}$')
  )
);
--> statement-breakpoint
ALTER TABLE "application_steps" ADD COLUMN "result_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "application_steps" ADD COLUMN "result_baseline_id" uuid;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD COLUMN "source_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD COLUMN "source_baseline_id" uuid;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD COLUMN "awaiting" text;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD COLUMN "end_reason" text;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD COLUMN "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "assessment_result_baselines" ADD CONSTRAINT "assessment_result_baselines_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_result_baselines" ADD CONSTRAINT "assessment_result_baselines_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_grants" ADD CONSTRAINT "assessment_attempt_grants_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_grants" ADD CONSTRAINT "assessment_attempt_grants_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_grants" ADD CONSTRAINT "assessment_attempt_grants_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assessment_result_baselines_assessment_idx" ON "assessment_result_baselines" USING btree ("assessment_id");--> statement-breakpoint
CREATE INDEX "assessment_attempt_grants_bucket_idx" ON "assessment_attempt_grants" USING btree ("expert_id","assessment_id");--> statement-breakpoint
CREATE INDEX "assessment_attempt_grants_assessment_idx" ON "assessment_attempt_grants" USING btree ("assessment_id");--> statement-breakpoint
CREATE INDEX "assessment_attempt_grants_actor_idx" ON "assessment_attempt_grants" USING btree ("actor_id");--> statement-breakpoint
ALTER TABLE "application_steps" ADD CONSTRAINT "application_steps_result_attempt_id_assessment_attempts_id_fk" FOREIGN KEY ("result_attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_steps" ADD CONSTRAINT "application_steps_result_baseline_fk" FOREIGN KEY ("result_baseline_id") REFERENCES "public"."assessment_result_baselines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_source_attempt_fk" FOREIGN KEY ("source_attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_source_baseline_fk" FOREIGN KEY ("source_baseline_id") REFERENCES "public"."assessment_result_baselines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "application_steps_result_attempt_idx" ON "application_steps" USING btree ("result_attempt_id") WHERE result_attempt_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "application_steps_result_baseline_idx" ON "application_steps" USING btree ("result_baseline_id") WHERE result_baseline_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_step_results_attempt_idx" ON "expert_step_results" USING btree ("source_attempt_id") WHERE source_attempt_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_step_results_baseline_idx" ON "expert_step_results" USING btree ("source_baseline_id") WHERE source_baseline_id IS NOT NULL;--> statement-breakpoint
-- BEGIN HAND-WRITTEN ASSESSMENT RESULTS SQL
-- Place this block before the generated application_steps_result_source_check,
-- expert_step_results_source_check and assessment_attempts_progress_check.
-- The earlier generated DDL provides the new columns, tables and foreign keys.

INSERT INTO public.assessment_result_baselines
  (id, expert_id, assessment_id, kind, status, score, decided_at,
   expires_at, source_application_id, created_at, updated_at)
SELECT id, expert_id, assessment_id, kind, status, score, decided_at,
       expires_at, source_application_id, created_at, updated_at
FROM public.expert_step_results
WHERE assessment_id IS NOT NULL;
--> statement-breakpoint
-- Preserve projection update times during provenance-only backfill.
ALTER TABLE public.expert_step_results DISABLE TRIGGER expert_step_results_set_updated_at;
--> statement-breakpoint
UPDATE public.expert_step_results
SET source_baseline_id = id WHERE assessment_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE public.expert_step_results ENABLE TRIGGER expert_step_results_set_updated_at;
--> statement-breakpoint
ALTER TABLE public.assessment_attempts DISABLE TRIGGER assessment_attempts_set_updated_at;
--> statement-breakpoint
-- Submission records the end of the sitting. Neither the scheduled deadline
-- nor a later grade identifies when an unsubmitted legacy attempt actually ended.
-- Preserve unknown historical ends, including voids, without starting a new cooldown.
UPDATE public.assessment_attempts
SET awaiting = CASE status WHEN 'in_progress' THEN 'expert' WHEN 'submitted' THEN 'system' END,
    end_reason = CASE
      WHEN status IN ('submitted', 'graded') THEN 'handed_in'
      WHEN status = 'expired' THEN 'time_limit'
    END,
    ended_at = CASE WHEN status <> 'in_progress' THEN submitted_at END;
--> statement-breakpoint
ALTER TABLE public.assessment_attempts ENABLE TRIGGER assessment_attempts_set_updated_at;
--> statement-breakpoint

-- The private-to-the-count implementation also returns the used count and
-- grant count. The update trigger excludes OLD just as it did before.
CREATE FUNCTION public.assessment_attempts_remaining(
  p_expert_id uuid, p_version_id uuid, p_excluded_attempt_id uuid
) RETURNS TABLE (remaining integer, used integer, grant_count integer)
LANGUAGE plpgsql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  version record;
  highest_floor integer;
BEGIN
  SELECT assessment_id, published_at, max_attempts INTO version
  FROM public.assessment_versions
  WHERE id = p_version_id;
  IF NOT FOUND OR version.published_at IS NULL THEN
    RAISE EXCEPTION 'the assessment version must be published'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempts_published_version', TABLE = 'assessment_attempts';
  END IF;
  IF version.max_attempts IS NULL THEN
    RETURN QUERY SELECT NULL::integer, NULL::integer, NULL::integer;
    RETURN;
  END IF;

  SELECT count(*)::integer INTO used
  FROM public.assessment_attempts
  WHERE expert_id = p_expert_id AND assessment_id = version.assessment_id
    AND status <> 'voided' AND id IS DISTINCT FROM p_excluded_attempt_id;

  SELECT count(*)::integer, max(quota_floor) INTO grant_count, highest_floor
  FROM public.assessment_attempt_grants
  WHERE expert_id = p_expert_id AND assessment_id = version.assessment_id;

  remaining := greatest(0, greatest(version.max_attempts + grant_count, highest_floor) - used);
  RETURN NEXT;
END
$$;
--> statement-breakpoint
CREATE FUNCTION public.assessment_attempts_remaining(expert_id uuid, assessment_version_id uuid)
RETURNS integer
LANGUAGE sql VOLATILE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT remaining FROM public.assessment_attempts_remaining($1, $2, NULL::uuid)
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.enforce_attempt_rules() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  version record;
  remaining_attempts integer;
BEGIN
  SELECT published_at, max_attempts INTO version
  FROM public.assessment_versions
  WHERE id = NEW.assessment_version_id;

  -- Keep the early rejection for a version that is draft or uncommitted.
  IF NOT FOUND OR version.published_at IS NULL THEN
    RAISE EXCEPTION 'the assessment version must be published'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempts_published_version', TABLE = 'assessment_attempts';
  END IF;

  IF version.max_attempts IS NULL OR NEW.status = 'voided' THEN
    RETURN NEW;
  END IF;

  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'the attempt limit requires READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state',
            CONSTRAINT = 'assessment_attempts_read_committed', TABLE = 'assessment_attempts';
  END IF;

  PERFORM 1 FROM public.users WHERE id = NEW.expert_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'the expert must exist before counting attempts'
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'assessment_attempts_expert_id_expert_profiles_user_id_fk',
            TABLE = 'assessment_attempts';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT remaining INTO remaining_attempts
    FROM public.assessment_attempts_remaining(NEW.expert_id, NEW.assessment_version_id, OLD.id);
  ELSE
    remaining_attempts := public.assessment_attempts_remaining(NEW.expert_id, NEW.assessment_version_id);
  END IF;
  IF remaining_attempts = 0 THEN
    RAISE EXCEPTION 'attempt limit reached'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempts_max_attempts', TABLE = 'assessment_attempts';
  END IF;

  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE FUNCTION public.preserve_assessment_attempt() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'assessment attempts retain history'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_attempts_history', TABLE = 'assessment_attempts';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.expert_id, NEW.assessment_id, NEW.assessment_version_id,
        NEW.application_id, NEW.application_step_id, NEW.project_id, NEW.attempt_number,
        NEW.started_at, NEW.created_at) IS DISTINCT FROM
       (OLD.id, OLD.expert_id, OLD.assessment_id, OLD.assessment_version_id,
        OLD.application_id, OLD.application_step_id, OLD.project_id, OLD.attempt_number,
        OLD.started_at, OLD.created_at)
    THEN
      RAISE EXCEPTION 'attempt identity is immutable'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_attempts_identity', TABLE = 'assessment_attempts';
    END IF;

    IF (OLD.status IN ('graded', 'expired', 'voided') AND OLD.passed IS NOT NULL AND OLD.graded_at IS NOT NULL
        AND NEW.graded_at IS DISTINCT FROM OLD.graded_at)
       OR (OLD.status = 'voided' AND NEW.status <> 'voided')
       OR (NEW.status = 'voided' AND (NEW.graded_at, NEW.passed, NEW.final_score)
           IS DISTINCT FROM (OLD.graded_at, OLD.passed, OLD.final_score))
       OR (OLD.status IN ('graded', 'expired') AND OLD.graded_at IS NOT NULL AND OLD.passed IS NOT NULL
           AND NEW.status <> 'voided'
           AND (NEW.status NOT IN ('graded', 'expired') OR NEW.passed IS NULL))
    THEN
      RAISE EXCEPTION 'attempt decision time and terminal void are immutable'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_attempts_decision', TABLE = 'assessment_attempts';
    END IF;

    IF OLD.status IN ('expired', 'voided') AND (
      (NEW.status IN ('expired', 'voided') AND NEW.ended_at IS DISTINCT FROM OLD.ended_at)
      OR (OLD.ended_at IS NULL AND NEW.status NOT IN ('expired', 'voided'))
    )
    THEN
      RAISE EXCEPTION 'historical attempt end time is immutable'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_attempts_end_time', TABLE = 'assessment_attempts';
    END IF;

    IF NEW.status = 'voided' AND OLD.status <> 'voided' THEN
      -- Application and raw SQL writers must prelock the expert before the
      -- attempt. The row trigger already holds the attempt lock and can deadlock
      -- with erasure if a raw writer violates that order.
      IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
        RAISE EXCEPTION 'voiding an attempt requires READ COMMITTED'
          USING ERRCODE = 'invalid_transaction_state',
                CONSTRAINT = 'assessment_attempts_read_committed', TABLE = 'assessment_attempts';
      END IF;
      PERFORM 1 FROM public.users
      WHERE id = NEW.expert_id AND anonymized_at IS NULL FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'the expert is unavailable'
          USING ERRCODE = 'restrict_violation',
                CONSTRAINT = 'expert_personal_data_erased', TABLE = 'assessment_attempts';
      END IF;
    END IF;

    IF OLD.status = NEW.status AND
       (OLD.passed IS NOT NULL AND OLD.graded_at IS NOT NULL) =
       (NEW.passed IS NOT NULL AND NEW.graded_at IS NOT NULL)
    THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Initialize persisted progress for earlier callers that set core status and
  -- submission columns only. New writers supply explicit progress and reasons.
  IF NEW.status = 'in_progress' THEN
    NEW.awaiting := coalesce(NEW.awaiting, 'expert');
  ELSIF NEW.status = 'submitted' THEN
    IF NEW.awaiting IS NULL OR (TG_OP = 'UPDATE' AND OLD.awaiting = NEW.awaiting AND NEW.awaiting = 'expert') THEN
      NEW.awaiting := 'system';
    END IF;
    NEW.end_reason := coalesce(NEW.end_reason, 'handed_in');
    NEW.ended_at := coalesce(NEW.ended_at, NEW.submitted_at);
  ELSE
    NEW.awaiting := NULL;
    NEW.failure_code := NULL;
    IF NEW.status = 'graded' THEN
      NEW.end_reason := coalesce(NEW.end_reason, 'handed_in');
    ELSIF NEW.status = 'expired' AND
          (NEW.end_reason IS NULL OR (NEW.end_reason = 'handed_in' AND (NEW.passed IS NULL OR NEW.graded_at IS NULL))) THEN
      NEW.end_reason := 'time_limit';
    END IF;
    -- Only a newly recorded end can use the current clock. Regrading or
    -- voiding historical expired rows keeps their saved or unknown end.
    IF TG_OP = 'INSERT' OR OLD.status NOT IN ('expired', 'voided') THEN
      NEW.ended_at := coalesce(NEW.ended_at, NEW.submitted_at, clock_timestamp());
    END IF;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
-- Name the update guard after the existing quota triggers. Quota-changing
-- updates still run their original checks before immutability rejects them.
CREATE TRIGGER assessment_attempts_keep_history
BEFORE INSERT OR UPDATE OR DELETE ON public.assessment_attempts
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_attempt();
--> statement-breakpoint
CREATE TRIGGER assessment_attempts_no_truncate
BEFORE TRUNCATE ON public.assessment_attempts
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_assessment_attempt();
--> statement-breakpoint
ALTER TABLE public.assessment_attempts ENABLE ALWAYS TRIGGER assessment_attempts_keep_history;
--> statement-breakpoint
ALTER TABLE public.assessment_attempts ENABLE ALWAYS TRIGGER assessment_attempts_no_truncate;
--> statement-breakpoint

CREATE FUNCTION public.preserve_assessment_result_baseline() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'assessment baselines retain history'
    USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_result_baselines_append_only',
          TABLE = 'assessment_result_baselines';
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_result_baselines_append_only
BEFORE UPDATE OR DELETE ON public.assessment_result_baselines
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_result_baseline();
--> statement-breakpoint
CREATE TRIGGER assessment_result_baselines_no_truncate
BEFORE TRUNCATE ON public.assessment_result_baselines
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_assessment_result_baseline();
--> statement-breakpoint
CREATE TRIGGER assessment_result_baselines_refuse_after_erasure
BEFORE INSERT ON public.assessment_result_baselines
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_result_baselines_expert_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_result_baselines_set_updated_at
BEFORE UPDATE ON public.assessment_result_baselines
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
ALTER TABLE public.assessment_result_baselines ENABLE ALWAYS TRIGGER assessment_result_baselines_append_only;
--> statement-breakpoint
ALTER TABLE public.assessment_result_baselines ENABLE ALWAYS TRIGGER assessment_result_baselines_no_truncate;
--> statement-breakpoint
ALTER TABLE public.assessment_result_baselines ENABLE ALWAYS TRIGGER assessment_result_baselines_refuse_after_erasure;
--> statement-breakpoint

CREATE FUNCTION public.enforce_assessment_attempt_grant() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  person uuid;
  account record;
  version_id uuid;
  quota record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.expert_id, NEW.assessment_id, NEW.actor_id, NEW.request_id, NEW.quota_floor, NEW.created_at)
       IS NOT DISTINCT FROM
       (OLD.id, OLD.expert_id, OLD.assessment_id, OLD.actor_id, OLD.request_id, OLD.quota_floor, OLD.created_at)
       AND NEW.reason IS NULL AND NEW.input_hash IS NULL
       AND EXISTS (SELECT 1 FROM public.users WHERE id = OLD.expert_id AND anonymized_at IS NOT NULL)
    THEN
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'attempt grants retain history'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_attempt_grants_append_only',
            TABLE = 'assessment_attempt_grants';
  END IF;

  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'granting an attempt requires READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state',
            CONSTRAINT = 'assessment_attempts_read_committed', TABLE = 'assessment_attempt_grants';
  END IF;
  FOR person IN
    SELECT DISTINCT candidate FROM unnest(ARRAY[NEW.expert_id, NEW.actor_id]) candidate ORDER BY candidate
  LOOP
    IF person = NEW.expert_id THEN
      SELECT role, status, anonymized_at INTO account FROM public.users WHERE id = person FOR NO KEY UPDATE;
    ELSE
      SELECT role, status, anonymized_at INTO account FROM public.users WHERE id = person FOR SHARE;
    END IF;
    IF NOT FOUND OR account.anonymized_at IS NOT NULL OR account.status <> 'active'
       OR account.role <> (CASE WHEN person = NEW.expert_id THEN 'expert' ELSE 'ops' END)
       OR NEW.expert_id = NEW.actor_id
    THEN
      RAISE EXCEPTION 'attempt grant requires active expert and ops accounts'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'assessment_attempt_grants_active_users',
              TABLE = 'assessment_attempt_grants';
    END IF;
  END LOOP;

  SELECT id INTO version_id FROM public.assessment_versions
  WHERE assessment_id = NEW.assessment_id AND published_at IS NOT NULL
  ORDER BY version DESC LIMIT 1;
  SELECT * INTO quota FROM public.assessment_attempts_remaining(NEW.expert_id, version_id, NULL::uuid);
  IF quota.remaining IS DISTINCT FROM 0 OR quota.grant_count >= 3
     OR NEW.quota_floor IS DISTINCT FROM quota.used + 1
     OR NEW.reason IS NULL OR NEW.input_hash IS NULL
     OR EXISTS (
       SELECT 1 FROM public.assessment_attempts
       WHERE expert_id = NEW.expert_id AND assessment_id = NEW.assessment_id
         AND status IN ('in_progress', 'submitted')
     )
  THEN
    RAISE EXCEPTION 'attempt grant quota requirements were not met'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'assessment_attempt_grants_quota',
            TABLE = 'assessment_attempt_grants';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_grants_insert_or_redact
BEFORE INSERT OR UPDATE OR DELETE ON public.assessment_attempt_grants
FOR EACH ROW EXECUTE FUNCTION public.enforce_assessment_attempt_grant();
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_grants_no_truncate
BEFORE TRUNCATE ON public.assessment_attempt_grants
FOR EACH STATEMENT EXECUTE FUNCTION public.enforce_assessment_attempt_grant();
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_grants ENABLE ALWAYS TRIGGER assessment_attempt_grants_insert_or_redact;
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_grants ENABLE ALWAYS TRIGGER assessment_attempt_grants_no_truncate;
--> statement-breakpoint
-- END HAND-WRITTEN ASSESSMENT RESULTS SQL

ALTER TABLE "application_steps" ADD CONSTRAINT "application_steps_result_source_check" CHECK (num_nonnulls(result_attempt_id, result_baseline_id) <= 1);--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_decided_at_range" CHECK (isfinite("decided_at") AND "decided_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "decided_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_expires_at_range" CHECK (isfinite("expires_at") AND "expires_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "expires_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_source_check" CHECK (num_nonnulls(source_attempt_id, source_baseline_id) = CASE WHEN assessment_id IS NULL THEN 0 ELSE 1 END);--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_started_at_range" CHECK (isfinite("started_at") AND "started_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "started_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_due_at_range" CHECK (isfinite("due_at") AND "due_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "due_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_submitted_at_range" CHECK (isfinite("submitted_at") AND "submitted_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "submitted_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_graded_at_range" CHECK (isfinite("graded_at") AND "graded_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "graded_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_ended_at_range" CHECK (isfinite("ended_at") AND "ended_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "ended_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_created_at_range" CHECK (isfinite("created_at") AND "created_at" >= timestamptz '0001-01-01 00:00:00+00'
      AND "created_at" < timestamptz '10000-01-01 00:00:00+00');--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_progress_check" CHECK (CASE
        WHEN status = 'in_progress' THEN
          awaiting IS NOT NULL AND awaiting IN ('expert', 'system') AND end_reason IS NULL
          AND ended_at IS NULL AND failure_code IS NULL
        WHEN status = 'submitted' THEN
          awaiting IS NOT NULL AND awaiting IN ('system', 'ops') AND end_reason IS NOT NULL
          AND end_reason IN ('handed_in', 'time_limit') AND ended_at IS NOT NULL
          AND (failure_code IS NULL OR (awaiting = 'ops' AND failure_code IN ('marking_failed', 'recording_failed')))
        WHEN status = 'graded' OR (status = 'expired' AND passed IS NOT NULL AND graded_at IS NOT NULL) THEN
          awaiting IS NULL AND end_reason IS NOT NULL AND end_reason IN ('handed_in', 'time_limit')
          AND (status = 'expired' OR ended_at IS NOT NULL) AND failure_code IS NULL
        WHEN status = 'expired' THEN
          awaiting IS NULL AND end_reason IS NOT NULL
          AND end_reason IN ('time_limit', 'access_ended', 'ops_ended', 'consent_withdrawn', 'erased')
          AND failure_code IS NULL
        ELSE awaiting IS NULL AND failure_code IS NULL
          AND (end_reason IS NULL OR end_reason IN ('handed_in', 'time_limit', 'access_ended', 'ops_ended', 'consent_withdrawn', 'erased'))
      END);

CREATE TABLE "assessment_adjustments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"status" text NOT NULL,
	"percent" smallint,
	"request_id" uuid NOT NULL,
	"decision_request_id" uuid,
	"decision_hash" text,
	"applied_to_open" boolean DEFAULT false NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"withdrawn_by" uuid,
	"withdrawn_at" timestamp with time zone,
	"withdrawal_request_id" uuid,
	"withdrawal_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_adjustments_request_unique" UNIQUE("expert_id","request_id"),
	CONSTRAINT "assessment_adjustments_status_check" CHECK ("status" IN ('requested', 'approved', 'declined', 'replaced', 'withdrawn')),
	CONSTRAINT "assessment_adjustments_percent_check" CHECK (CASE WHEN status IN ('requested', 'declined') THEN percent IS NULL
        WHEN status = 'approved' THEN percent IS NOT NULL AND percent IN (25, 50, 100, 200)
        ELSE percent IS NULL OR percent IN (25, 50, 100, 200) END),
	CONSTRAINT "assessment_adjustments_decided_check" CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
	CONSTRAINT "assessment_adjustments_hash_check" CHECK ("decision_hash" IS NULL OR "decision_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assessment_adjustments_withdrawal_hash_check" CHECK ("withdrawal_hash" IS NULL OR "withdrawal_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assessment_adjustments_withdrawn_check" CHECK (num_nonnulls(withdrawn_by, withdrawn_at, withdrawal_request_id) = CASE WHEN status = 'withdrawn' THEN 3 ELSE 0 END)
);
--> statement-breakpoint
CREATE TABLE "assessment_attempt_actions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"expert_id" uuid NOT NULL,
	"action" text NOT NULL,
	"reason" text,
	"request_id" uuid NOT NULL,
	"input_hash" text,
	"actor_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_attempt_actions_request_unique" UNIQUE("actor_id","request_id"),
	CONSTRAINT "assessment_attempt_actions_action_check" CHECK ("action" IN ('ended', 'voided', 'marking_retried')),
	CONSTRAINT "assessment_attempt_actions_hash_check" CHECK ("input_hash" IS NULL OR "input_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "assessment_attempt_delivery" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"original_time_limit_seconds" integer,
	"last_save_hash" text,
	"mark_generation" integer DEFAULT 0 NOT NULL,
	"mark_tries" smallint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_attempt_delivery_save_hash_check" CHECK ("last_save_hash" IS NULL OR "last_save_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assessment_attempt_delivery_marking_check" CHECK (mark_generation >= 0 AND mark_tries BETWEEN 0 AND 3),
	CONSTRAINT "assessment_attempt_delivery_limit_check" CHECK (original_time_limit_seconds IS NULL OR original_time_limit_seconds > 0)
);
--> statement-breakpoint
CREATE TABLE "assessment_decisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"expert_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"source" text NOT NULL,
	"score" numeric(5, 2),
	"passed" boolean NOT NULL,
	"marks" jsonb,
	"feedback" text,
	"internal_note" text,
	"reason" text,
	"request_id" uuid,
	"input_hash" text,
	"decided_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_decisions_revision_unique" UNIQUE("attempt_id","revision"),
	CONSTRAINT "assessment_decisions_revision_check" CHECK (revision >= 1),
	CONSTRAINT "assessment_decisions_source_check" CHECK ("source" IN ('answer_key', 'review', 'correction')),
	CONSTRAINT "assessment_decisions_score_check" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 100)),
	CONSTRAINT "assessment_decisions_score_known_check" CHECK (score IS NOT NULL OR (source = 'answer_key' AND revision = 1)),
	CONSTRAINT "assessment_decisions_hash_check" CHECK ("input_hash" IS NULL OR "input_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "assessment_decisions_actor_check" CHECK ((source = 'answer_key') = (decided_by IS NULL) AND (decided_by IS NULL) = (request_id IS NULL))
);
--> statement-breakpoint
CREATE TABLE "assessment_recovery_progress" (
	"name" text PRIMARY KEY NOT NULL,
	"last_attempt_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_recovery_progress_name_check" CHECK (name = 'assessments.recover_attempts')
);
--> statement-breakpoint
CREATE TABLE "assessment_start_receipts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"input_hash" text,
	"attempt_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_start_receipts_request_unique" UNIQUE("expert_id","request_id"),
	CONSTRAINT "assessment_start_receipts_hash_check" CHECK ("input_hash" IS NULL OR "input_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "assessment_adjustments" ADD CONSTRAINT "assessment_adjustments_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_adjustments" ADD CONSTRAINT "assessment_adjustments_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_adjustments" ADD CONSTRAINT "assessment_adjustments_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_adjustments" ADD CONSTRAINT "assessment_adjustments_withdrawn_by_fk" FOREIGN KEY ("withdrawn_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_actions" ADD CONSTRAINT "assessment_attempt_actions_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_actions" ADD CONSTRAINT "assessment_attempt_actions_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_actions" ADD CONSTRAINT "assessment_attempt_actions_attempt_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_delivery" ADD CONSTRAINT "assessment_attempt_delivery_attempt_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempt_delivery" ADD CONSTRAINT "assessment_attempt_delivery_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_decisions" ADD CONSTRAINT "assessment_decisions_attempt_id_assessment_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_decisions" ADD CONSTRAINT "assessment_decisions_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_decisions" ADD CONSTRAINT "assessment_decisions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_start_receipts" ADD CONSTRAINT "assessment_start_receipts_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_start_receipts" ADD CONSTRAINT "assessment_start_receipts_attempt_id_assessment_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_adjustments_one_request_idx" ON "assessment_adjustments" USING btree ("expert_id","assessment_id") WHERE status = 'requested';--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_adjustments_one_approval_idx" ON "assessment_adjustments" USING btree ("expert_id","assessment_id") WHERE status = 'approved';--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_adjustments_decision_request_idx" ON "assessment_adjustments" USING btree ("decided_by","decision_request_id") WHERE decision_request_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_adjustments_withdrawal_request_idx" ON "assessment_adjustments" USING btree ("withdrawn_by","withdrawal_request_id") WHERE withdrawn_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_adjustments_assessment_idx" ON "assessment_adjustments" USING btree ("assessment_id");--> statement-breakpoint
CREATE INDEX "assessment_adjustments_decided_by_idx" ON "assessment_adjustments" USING btree ("decided_by") WHERE decided_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_adjustments_queue_idx" ON "assessment_adjustments" USING btree ("created_at") WHERE status = 'requested';--> statement-breakpoint
CREATE INDEX "assessment_attempt_actions_attempt_idx" ON "assessment_attempt_actions" USING btree ("attempt_id","created_at");--> statement-breakpoint
CREATE INDEX "assessment_attempt_actions_expert_idx" ON "assessment_attempt_actions" USING btree ("expert_id");--> statement-breakpoint
CREATE INDEX "assessment_attempt_delivery_expert_idx" ON "assessment_attempt_delivery" USING btree ("expert_id");--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_decisions_request_idx" ON "assessment_decisions" USING btree ("decided_by","request_id") WHERE request_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_decisions_expert_idx" ON "assessment_decisions" USING btree ("expert_id");--> statement-breakpoint
CREATE INDEX "assessment_decisions_decided_by_idx" ON "assessment_decisions" USING btree ("decided_by") WHERE decided_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_start_receipts_attempt_idx" ON "assessment_start_receipts" USING btree ("attempt_id");
--> statement-breakpoint

-- ===== HAND-WRITTEN: Strand 3 delivery guards. Keep when regenerating. =====
-- 1. A child row belongs to the same expert as its attempt. The attempt's
--    expert never changes, so checking when the child is written is enough.
CREATE FUNCTION public.check_assessment_attempt_child_owner() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.assessment_attempts AS a
    WHERE a.id = NEW.attempt_id AND a.expert_id = NEW.expert_id
  ) THEN
    RAISE EXCEPTION 'the attempt belongs to another expert'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'assessment_attempt_child_owner',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- 2. Receipts, decisions and actions are history. Erasure may clear their
--    private columns (the trigger's arguments); nothing else may change.
CREATE FUNCTION public.preserve_assessment_history() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  before_row jsonb;
  after_row jsonb;
  private_column text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    before_row := to_jsonb(OLD);
    after_row := to_jsonb(NEW);
    FOREACH private_column IN ARRAY TG_ARGV LOOP
      IF after_row -> private_column = 'null'::jsonb THEN
        before_row := before_row - private_column;
        after_row := after_row - private_column;
      END IF;
    END LOOP;
    IF before_row = after_row THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'assessment history cannot be changed'
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'assessment_history_frozen',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_delivery_check_owner
BEFORE INSERT OR UPDATE OF attempt_id, expert_id ON public.assessment_attempt_delivery
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_attempt_child_owner();
--> statement-breakpoint
CREATE TRIGGER assessment_start_receipts_check_owner
BEFORE INSERT OR UPDATE OF attempt_id, expert_id ON public.assessment_start_receipts
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_attempt_child_owner();
--> statement-breakpoint
CREATE TRIGGER assessment_decisions_check_owner
BEFORE INSERT OR UPDATE OF attempt_id, expert_id ON public.assessment_decisions
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_attempt_child_owner();
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_actions_check_owner
BEFORE INSERT OR UPDATE OF attempt_id, expert_id ON public.assessment_attempt_actions
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_attempt_child_owner();
--> statement-breakpoint
CREATE TRIGGER assessment_start_receipts_keep_history
BEFORE UPDATE OR DELETE ON public.assessment_start_receipts
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_history('input_hash');
--> statement-breakpoint
CREATE TRIGGER assessment_start_receipts_no_truncate
BEFORE TRUNCATE ON public.assessment_start_receipts
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_assessment_history();
--> statement-breakpoint
CREATE TRIGGER assessment_decisions_keep_history
BEFORE UPDATE OR DELETE ON public.assessment_decisions
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_history('marks', 'feedback', 'internal_note', 'reason', 'input_hash');
--> statement-breakpoint
CREATE TRIGGER assessment_decisions_no_truncate
BEFORE TRUNCATE ON public.assessment_decisions
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_assessment_history();
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_actions_keep_history
BEFORE UPDATE OR DELETE ON public.assessment_attempt_actions
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_history('reason', 'input_hash');
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_actions_no_truncate
BEFORE TRUNCATE ON public.assessment_attempt_actions
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_assessment_history();
--> statement-breakpoint

-- 3. Nothing personal is written after erasure. Clearing is still allowed.
CREATE TRIGGER assessment_attempt_delivery_refuse_after_erasure
BEFORE INSERT ON public.assessment_attempt_delivery
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_attempt_delivery_expert_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_start_receipts_refuse_after_erasure
BEFORE INSERT ON public.assessment_start_receipts
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_start_receipts_expert_id_expert_profiles_user_id_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_decisions_refuse_after_erasure
BEFORE INSERT ON public.assessment_decisions
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_decisions_expert_id_expert_profiles_user_id_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_actions_refuse_after_erasure
BEFORE INSERT ON public.assessment_attempt_actions
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_attempt_actions_expert_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_refuse_after_erasure
BEFORE INSERT ON public.assessment_adjustments
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_adjustments_expert_id_expert_profiles_user_id_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_delivery_hash_after_erasure
BEFORE UPDATE OF last_save_hash ON public.assessment_attempt_delivery
FOR EACH ROW WHEN (NEW.last_save_hash IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_attempt_delivery_expert_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_update_after_erasure
BEFORE UPDATE ON public.assessment_adjustments
FOR EACH ROW EXECUTE FUNCTION public.refuse_personal_data_after_erasure('assessment_adjustments_expert_id_expert_profiles_user_id_fk');
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_delivery_set_updated_at
BEFORE UPDATE ON public.assessment_attempt_delivery
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_set_updated_at
BEFORE UPDATE ON public.assessment_adjustments
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
-- ===== END HAND-WRITTEN =====
--> statement-breakpoint

-- ===== HAND-WRITTEN: Strand 3 delivery fixes (keep when regenerating) =====

-- 1. History stays frozen when session_replication_role is replica, like the
--    attempt, baseline and grant guards.
ALTER TABLE public.assessment_start_receipts ENABLE ALWAYS TRIGGER assessment_start_receipts_keep_history;
--> statement-breakpoint
ALTER TABLE public.assessment_start_receipts ENABLE ALWAYS TRIGGER assessment_start_receipts_no_truncate;
--> statement-breakpoint
ALTER TABLE public.assessment_decisions ENABLE ALWAYS TRIGGER assessment_decisions_keep_history;
--> statement-breakpoint
ALTER TABLE public.assessment_decisions ENABLE ALWAYS TRIGGER assessment_decisions_no_truncate;
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_actions ENABLE ALWAYS TRIGGER assessment_attempt_actions_keep_history;
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_actions ENABLE ALWAYS TRIGGER assessment_attempt_actions_no_truncate;
--> statement-breakpoint

-- 2. Extra time is always worked out from the limit saved at Start.
CREATE FUNCTION public.preserve_assessment_time_limit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.original_time_limit_seconds IS DISTINCT FROM OLD.original_time_limit_seconds THEN
    RAISE EXCEPTION 'the original time limit cannot be changed'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'assessment_original_time_limit_frozen',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_delivery_keep_time_limit
BEFORE UPDATE ON public.assessment_attempt_delivery
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_time_limit();
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_delivery ENABLE ALWAYS TRIGGER assessment_attempt_delivery_keep_time_limit;
-- ===== END HAND-WRITTEN =====
--> statement-breakpoint

-- ===== HAND-WRITTEN (keep when regenerating) =====
CREATE TRIGGER assessment_recovery_progress_set_updated_at
BEFORE UPDATE ON public.assessment_recovery_progress
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
-- ===== END HAND-WRITTEN =====
--> statement-breakpoint

-- ===== HAND-WRITTEN: more Strand 3 delivery guards (this whole file; keep when regenerating) =====

-- 1. The original time limit cannot be changed, and its row cannot be moved to
--    another attempt, deleted or truncated to get round that.
CREATE OR REPLACE FUNCTION public.preserve_assessment_time_limit() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.attempt_id = OLD.attempt_id
      AND NEW.expert_id = OLD.expert_id
      AND NEW.original_time_limit_seconds IS NOT DISTINCT FROM OLD.original_time_limit_seconds
    THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'the original time limit cannot be changed'
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'assessment_original_time_limit_frozen',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_delivery_no_delete
BEFORE DELETE ON public.assessment_attempt_delivery
FOR EACH ROW EXECUTE FUNCTION public.preserve_assessment_time_limit();
--> statement-breakpoint
CREATE TRIGGER assessment_attempt_delivery_no_truncate
BEFORE TRUNCATE ON public.assessment_attempt_delivery
FOR EACH STATEMENT EXECUTE FUNCTION public.preserve_assessment_time_limit();
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_delivery ENABLE ALWAYS TRIGGER assessment_attempt_delivery_no_delete;
--> statement-breakpoint
ALTER TABLE public.assessment_attempt_delivery ENABLE ALWAYS TRIGGER assessment_attempt_delivery_no_truncate;
--> statement-breakpoint

-- 2. A request is decided once. An approval can then only be replaced or
--    withdrawn, and its own decision never changes. Erasure still deletes rows.
CREATE FUNCTION public.check_assessment_adjustment_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  before_row jsonb := to_jsonb(OLD) - 'updated_at';
  after_row jsonb := to_jsonb(NEW) - 'updated_at';
  may_change text[] := '{}';
BEGIN
  IF before_row = after_row THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'requested' AND NEW.status IN ('approved', 'declined') THEN
    may_change := ARRAY['status', 'percent', 'applied_to_open', 'decided_by', 'decided_at',
      'decision_request_id', 'decision_hash'];
  ELSIF OLD.status = 'approved' AND NEW.status IN ('approved', 'replaced', 'withdrawn') THEN
    -- assessment_adjustments_withdrawn_check says when these can be set.
    may_change := ARRAY['status', 'withdrawn_by', 'withdrawn_at', 'withdrawal_request_id',
      'withdrawal_hash'];
  END IF;
  -- A decision needs its request ID and hash, and only a withdrawal has the
  -- withdrawal hash. Without them, a lost reply could not be replayed.
  IF before_row - may_change = after_row - may_change
    AND (OLD.status <> 'requested'
      OR (NEW.decision_request_id IS NOT NULL AND NEW.decision_hash IS NOT NULL))
    AND (NEW.status = 'withdrawn') = (NEW.withdrawal_hash IS NOT NULL)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'this extra time decision cannot be changed'
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'assessment_adjustment_frozen',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_valid_change
BEFORE UPDATE ON public.assessment_adjustments
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_adjustment_change();
--> statement-breakpoint
ALTER TABLE public.assessment_adjustments ENABLE ALWAYS TRIGGER assessment_adjustments_valid_change;
--> statement-breakpoint

-- 3. Otherwise a decision could be deleted and added again with different
--    details. Erasure marks the expert as erased before it deletes these rows.
--    This takes no lock, because anonymized_at never changes once it is set.
--    users_guard_erasure enforces that, but not in replica mode.
CREATE FUNCTION public.check_assessment_adjustment_removal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM public.users AS u
      WHERE u.id = OLD.expert_id AND u.anonymized_at IS NOT NULL
    ) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'extra time can only be deleted by erasure'
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'assessment_adjustment_frozen',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_no_delete
BEFORE DELETE ON public.assessment_adjustments
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_adjustment_removal();
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_no_truncate
BEFORE TRUNCATE ON public.assessment_adjustments
FOR EACH STATEMENT EXECUTE FUNCTION public.check_assessment_adjustment_removal();
--> statement-breakpoint
ALTER TABLE public.assessment_adjustments ENABLE ALWAYS TRIGGER assessment_adjustments_no_delete;
--> statement-breakpoint
ALTER TABLE public.assessment_adjustments ENABLE ALWAYS TRIGGER assessment_adjustments_no_truncate;
--> statement-breakpoint

-- 4. Section 2 only checks updates. An inserted row needs the same fields, so
--    its decision can be replayed and it cannot get stuck.
CREATE FUNCTION public.check_assessment_adjustment_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.status = 'requested'
      OR (NEW.decision_request_id IS NOT NULL AND NEW.decision_hash IS NOT NULL))
    AND (NEW.status = 'withdrawn') = (NEW.withdrawal_hash IS NOT NULL)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'this extra time is missing what a replay needs'
    USING ERRCODE = 'check_violation',
          CONSTRAINT = 'assessment_adjustment_incomplete',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER assessment_adjustments_valid_insert
BEFORE INSERT ON public.assessment_adjustments
FOR EACH ROW EXECUTE FUNCTION public.check_assessment_adjustment_insert();
--> statement-breakpoint
ALTER TABLE public.assessment_adjustments ENABLE ALWAYS TRIGGER assessment_adjustments_valid_insert;
-- ===== END HAND-WRITTEN =====

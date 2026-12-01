CREATE TABLE "agreement_addenda" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"offer_id" uuid,
	"invitation_id" uuid,
	"consent_id" uuid,
	"project_id" uuid,
	"requirements_revision" integer,
	"consent_generation" integer,
	"test_assessment_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"terms_text" text,
	"accepted_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agreement_addenda_consent_unique" UNIQUE("consent_id"),
	CONSTRAINT "agreement_addenda_source_check" CHECK (num_nonnulls(offer_id, invitation_id) = 1),
	CONSTRAINT "agreement_addenda_project_check" CHECK (num_nonnulls(project_id, consent_id, requirements_revision, consent_generation) IN (0, 4)
        AND (invitation_id IS NULL OR project_id IS NOT NULL)),
	CONSTRAINT "agreement_addenda_terms_text_check" CHECK (terms_text IS NULL OR length(terms_text) BETWEEN 1 AND 20000)
);
--> statement-breakpoint
CREATE TABLE "headcount_challenges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"expert_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"consent_id" uuid NOT NULL,
	"seen_active" integer NOT NULL,
	"seen_target" integer NOT NULL,
	"capacity_revision" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "headcount_challenges_seen_check" CHECK (seen_target > 0 AND seen_active >= seen_target AND capacity_revision >= 1),
	CONSTRAINT "headcount_challenges_expires_at_check" CHECK (expires_at > created_at)
);
--> statement-breakpoint
CREATE TABLE "job_listing_details" (
	"job_id" uuid PRIMARY KEY NOT NULL,
	"requirements" text[] DEFAULT '{}'::text[] NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_listing_details_revision_check" CHECK (revision >= 1)
);
--> statement-breakpoint
CREATE TABLE "offer_supersessions" (
	"old_offer_id" uuid PRIMARY KEY NOT NULL,
	"new_offer_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offer_supersessions_new_offer_unique" UNIQUE("new_offer_id"),
	CONSTRAINT "offer_supersessions_different_check" CHECK (old_offer_id <> new_offer_id)
);
--> statement-breakpoint
CREATE TABLE "pipeline_sweep_cursors" (
	"name" text PRIMARY KEY NOT NULL,
	"last_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pipeline_sweep_cursors_name_check" CHECK (name ~ '^[a-z][a-z0-9_]{2,63}$')
);
--> statement-breakpoint
CREATE TABLE "project_assignment_terms" (
	"assignment_id" uuid PRIMARY KEY NOT NULL,
	"consent_id" uuid NOT NULL,
	"rate_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"rate_unit" text NOT NULL,
	"hours_per_week" smallint,
	"starts_on" date,
	"over_target_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_assignment_terms_consent_unique" UNIQUE("consent_id"),
	CONSTRAINT "project_assignment_terms_rate_minor_check" CHECK (rate_minor >= 0),
	CONSTRAINT "project_assignment_terms_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "project_assignment_terms_rate_unit_check" CHECK ("rate_unit" IN ('hour', 'day', 'task', 'case', 'fixed')),
	CONSTRAINT "project_assignment_terms_hours_per_week_check" CHECK (hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 168),
	CONSTRAINT "project_assignment_terms_reason_check" CHECK ("over_target_reason" IS NULL OR (length(btrim("over_target_reason")) >= 10 AND length("over_target_reason") <= 1000))
);
--> statement-breakpoint
CREATE TABLE "project_consents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"offer_id" uuid,
	"invitation_id" uuid,
	"rate_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"rate_unit" text NOT NULL,
	"hours_per_week" smallint,
	"starts_on" date,
	"consent_generation" integer NOT NULL,
	"requirements_revision" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_consents_owner_unique" UNIQUE("id","expert_id","project_id"),
	CONSTRAINT "project_consents_source_check" CHECK (num_nonnulls(offer_id, invitation_id) = 1),
	CONSTRAINT "project_consents_status_check" CHECK ("status" IN ('active', 'expired', 'withdrawn', 'cancelled', 'used')),
	CONSTRAINT "project_consents_rate_minor_check" CHECK (rate_minor >= 0),
	CONSTRAINT "project_consents_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "project_consents_rate_unit_check" CHECK ("rate_unit" IN ('hour', 'day', 'task', 'case', 'fixed')),
	CONSTRAINT "project_consents_hours_per_week_check" CHECK (hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 168),
	CONSTRAINT "project_consents_counters_check" CHECK (consent_generation >= 1 AND requirements_revision >= 1),
	CONSTRAINT "project_consents_expires_at_check" CHECK (expires_at > accepted_at),
	CONSTRAINT "project_consents_ended_at_check" CHECK ((status = 'active') = (ended_at IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_invitations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"expert_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"rate_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"rate_unit" text NOT NULL,
	"hours_per_week" smallint,
	"starts_on" date,
	"message" text,
	"expires_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_invitations_owner_unique" UNIQUE("id","expert_id","project_id"),
	CONSTRAINT "project_invitations_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined', 'expired', 'withdrawn')),
	CONSTRAINT "project_invitations_rate_minor_check" CHECK (rate_minor >= 0),
	CONSTRAINT "project_invitations_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "project_invitations_rate_unit_check" CHECK ("rate_unit" IN ('hour', 'day', 'task', 'case', 'fixed')),
	CONSTRAINT "project_invitations_hours_per_week_check" CHECK (hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 168),
	CONSTRAINT "project_invitations_message_check" CHECK (message IS NULL OR length(message) BETWEEN 1 AND 2000),
	CONSTRAINT "project_invitations_expires_at_check" CHECK (expires_at > created_at),
	CONSTRAINT "project_invitations_responded_at_check" CHECK ((status IN ('accepted', 'declined')) = (responded_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "project_staffing_state" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"consent_generation" integer DEFAULT 1 NOT NULL,
	"requirements_revision" integer DEFAULT 1 NOT NULL,
	"capacity_revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_staffing_state_counters_check" CHECK (consent_generation >= 1 AND requirements_revision >= 1 AND capacity_revision >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_test_requirements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_test_requirements_unique" UNIQUE("project_id","assessment_id")
);
--> statement-breakpoint
CREATE TABLE "provider_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"contract_id" uuid,
	"identity_verification_id" uuid,
	"state" text DEFAULT 'creating' NOT NULL,
	"provider" text NOT NULL,
	"url" text,
	"handed_in_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"reopened_at" timestamp with time zone,
	"reopened_by" uuid,
	"reopen_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_operations_contract_unique" UNIQUE("contract_id"),
	CONSTRAINT "provider_operations_identity_unique" UNIQUE("identity_verification_id"),
	CONSTRAINT "provider_operations_kind_check" CHECK ("kind" IN ('identity', 'contract')),
	CONSTRAINT "provider_operations_state_check" CHECK ("state" IN ('creating', 'open', 'waiting', 'approved', 'rejected', 'cancelled')),
	CONSTRAINT "provider_operations_target_check" CHECK ((kind = 'contract') = (contract_id IS NOT NULL)
        AND (kind = 'identity' OR identity_verification_id IS NULL)),
	CONSTRAINT "provider_operations_url_check" CHECK ((state IN ('open', 'waiting')) = (url IS NOT NULL)),
	CONSTRAINT "provider_operations_identity_state_check" CHECK (kind = 'contract' OR state IN ('creating', 'cancelled') OR identity_verification_id IS NOT NULL),
	CONSTRAINT "provider_operations_ended_at_check" CHECK ((state IN ('creating', 'open', 'waiting')) = (ended_at IS NULL)),
	CONSTRAINT "provider_operations_waiting_check" CHECK (state <> 'waiting' OR handed_in_at IS NOT NULL),
	CONSTRAINT "provider_operations_reopened_check" CHECK ((reopened_at IS NULL) = (reopened_by IS NULL)
        AND (reopened_at IS NULL OR state = 'rejected')
        AND (reopened_at IS NOT NULL OR reopen_reason IS NULL)),
	CONSTRAINT "provider_operations_reopen_reason_check" CHECK ("reopen_reason" IS NULL OR (length(btrim("reopen_reason")) >= 10 AND length("reopen_reason") <= 1000))
);
--> statement-breakpoint
CREATE TABLE "result_change_notices" (
	"application_step_id" uuid PRIMARY KEY NOT NULL,
	"attempt_id" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	"state" text NOT NULL,
	"score" numeric(5, 2),
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" uuid,
	CONSTRAINT "result_change_notices_revision_check" CHECK (revision >= 1),
	CONSTRAINT "result_change_notices_state_check" CHECK ("state" IN ('locked', 'available', 'in_progress', 'passed', 'failed', 'waived')),
	CONSTRAINT "result_change_notices_score_check" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 100)),
	CONSTRAINT "result_change_notices_acknowledged_check" CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL))
);
--> statement-breakpoint
CREATE TABLE "step_waivers" (
	"application_step_id" uuid PRIMARY KEY NOT NULL,
	"reason" text,
	"waived_by" uuid NOT NULL,
	"waived_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "step_waivers_reason_check" CHECK ("reason" IS NULL OR (length(btrim("reason")) >= 10 AND length("reason") <= 1000))
);
--> statement-breakpoint
ALTER TABLE "agreement_addenda" ADD CONSTRAINT "agreement_addenda_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_addenda" ADD CONSTRAINT "agreement_addenda_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_addenda" ADD CONSTRAINT "agreement_addenda_offer_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."offers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_addenda" ADD CONSTRAINT "agreement_addenda_invitation_fk" FOREIGN KEY ("invitation_id","expert_id","project_id") REFERENCES "public"."project_invitations"("id","expert_id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agreement_addenda" ADD CONSTRAINT "agreement_addenda_consent_fk" FOREIGN KEY ("consent_id","expert_id","project_id") REFERENCES "public"."project_consents"("id","expert_id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "headcount_challenges" ADD CONSTRAINT "headcount_challenges_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "headcount_challenges" ADD CONSTRAINT "headcount_challenges_application_fk" FOREIGN KEY ("application_id","expert_id") REFERENCES "public"."applications"("id","expert_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "headcount_challenges" ADD CONSTRAINT "headcount_challenges_consent_fk" FOREIGN KEY ("consent_id","expert_id","project_id") REFERENCES "public"."project_consents"("id","expert_id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_listing_details" ADD CONSTRAINT "job_listing_details_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_supersessions" ADD CONSTRAINT "offer_supersessions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_supersessions" ADD CONSTRAINT "offer_supersessions_old_offer_fk" FOREIGN KEY ("old_offer_id") REFERENCES "public"."offers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_supersessions" ADD CONSTRAINT "offer_supersessions_new_offer_fk" FOREIGN KEY ("new_offer_id") REFERENCES "public"."offers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignment_terms" ADD CONSTRAINT "project_assignment_terms_assignment_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."project_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignment_terms" ADD CONSTRAINT "project_assignment_terms_consent_fk" FOREIGN KEY ("consent_id") REFERENCES "public"."project_consents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_consents" ADD CONSTRAINT "project_consents_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_consents" ADD CONSTRAINT "project_consents_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_consents" ADD CONSTRAINT "project_consents_offer_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."offers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_consents" ADD CONSTRAINT "project_consents_invitation_fk" FOREIGN KEY ("invitation_id","expert_id","project_id") REFERENCES "public"."project_invitations"("id","expert_id","project_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_invitations" ADD CONSTRAINT "project_invitations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_invitations" ADD CONSTRAINT "project_invitations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_invitations" ADD CONSTRAINT "project_invitations_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_staffing_state" ADD CONSTRAINT "project_staffing_state_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_test_requirements" ADD CONSTRAINT "project_test_requirements_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_test_requirements" ADD CONSTRAINT "project_test_requirements_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_test_requirements" ADD CONSTRAINT "project_test_requirements_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD CONSTRAINT "provider_operations_reopened_by_users_id_fk" FOREIGN KEY ("reopened_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD CONSTRAINT "provider_operations_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD CONSTRAINT "provider_operations_contract_fk" FOREIGN KEY ("contract_id") REFERENCES "public"."contracts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD CONSTRAINT "provider_operations_identity_fk" FOREIGN KEY ("identity_verification_id") REFERENCES "public"."identity_verifications"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_change_notices" ADD CONSTRAINT "result_change_notices_acknowledged_by_users_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_change_notices" ADD CONSTRAINT "result_change_notices_application_step_fk" FOREIGN KEY ("application_step_id") REFERENCES "public"."application_steps"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_change_notices" ADD CONSTRAINT "result_change_notices_attempt_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."assessment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_waivers" ADD CONSTRAINT "step_waivers_waived_by_users_id_fk" FOREIGN KEY ("waived_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "step_waivers" ADD CONSTRAINT "step_waivers_application_step_fk" FOREIGN KEY ("application_step_id") REFERENCES "public"."application_steps"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agreement_addenda_expert_idx" ON "agreement_addenda" USING btree ("expert_id","accepted_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "agreement_addenda_offer_idx" ON "agreement_addenda" USING btree ("offer_id") WHERE offer_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agreement_addenda_invitation_idx" ON "agreement_addenda" USING btree ("invitation_id","expert_id","project_id") WHERE invitation_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agreement_addenda_consent_idx" ON "agreement_addenda" USING btree ("consent_id","expert_id","project_id") WHERE consent_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agreement_addenda_project_idx" ON "agreement_addenda" USING btree ("project_id") WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "headcount_challenges_actor_idx" ON "headcount_challenges" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "headcount_challenges_application_idx" ON "headcount_challenges" USING btree ("application_id","expert_id");--> statement-breakpoint
CREATE INDEX "headcount_challenges_consent_idx" ON "headcount_challenges" USING btree ("consent_id","expert_id","project_id");--> statement-breakpoint
CREATE INDEX "offer_supersessions_created_by_idx" ON "offer_supersessions" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "project_consents_one_active_idx" ON "project_consents" USING btree ("project_id","expert_id") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "project_consents_expert_idx" ON "project_consents" USING btree ("expert_id","accepted_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "project_consents_offer_idx" ON "project_consents" USING btree ("offer_id") WHERE offer_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_consents_invitation_idx" ON "project_consents" USING btree ("invitation_id","expert_id","project_id") WHERE invitation_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_consents_due_idx" ON "project_consents" USING btree ("expires_at","id") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "project_invitations_one_pending_idx" ON "project_invitations" USING btree ("project_id","expert_id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "project_invitations_expert_idx" ON "project_invitations" USING btree ("expert_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "project_invitations_created_by_idx" ON "project_invitations" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "project_invitations_due_idx" ON "project_invitations" USING btree ("expires_at","id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "project_test_requirements_assessment_idx" ON "project_test_requirements" USING btree ("assessment_id");--> statement-breakpoint
CREATE INDEX "project_test_requirements_created_by_idx" ON "project_test_requirements" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_operations_one_live_idx" ON "provider_operations" USING btree ("expert_id","kind") WHERE state IN ('creating', 'open', 'waiting');--> statement-breakpoint
CREATE INDEX "provider_operations_expert_idx" ON "provider_operations" USING btree ("expert_id","kind","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "provider_operations_reopened_by_idx" ON "provider_operations" USING btree ("reopened_by") WHERE reopened_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_operations_live_idx" ON "provider_operations" USING btree ("id") WHERE state IN ('creating', 'open', 'waiting');--> statement-breakpoint
CREATE INDEX "result_change_notices_attempt_idx" ON "result_change_notices" USING btree ("attempt_id") WHERE attempt_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_change_notices_acknowledged_by_idx" ON "result_change_notices" USING btree ("acknowledged_by") WHERE acknowledged_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_change_notices_open_idx" ON "result_change_notices" USING btree ("changed_at","application_step_id") WHERE closed_at IS NULL AND acknowledged_at IS NULL;--> statement-breakpoint
CREATE INDEX "step_waivers_waived_by_idx" ON "step_waivers" USING btree ("waived_by");--> statement-breakpoint

-- Hand-written from here: triggers, which drizzle-kit does not model.

CREATE TRIGGER job_listing_details_set_updated_at BEFORE UPDATE ON public.job_listing_details
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER project_staffing_state_set_updated_at BEFORE UPDATE ON public.project_staffing_state
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER project_invitations_set_updated_at BEFORE UPDATE ON public.project_invitations
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER project_consents_set_updated_at BEFORE UPDATE ON public.project_consents
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER provider_operations_set_updated_at BEFORE UPDATE ON public.provider_operations
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER pipeline_sweep_cursors_set_updated_at BEFORE UPDATE ON public.pipeline_sweep_cursors
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint

-- No personal data comes back after erasure (see integrity_rules).
CREATE TRIGGER project_invitations_refuse_after_erasure
BEFORE INSERT OR UPDATE OF expert_id, message ON public.project_invitations
FOR EACH ROW
WHEN (NEW.message IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('project_invitations_expert_fk');
--> statement-breakpoint
CREATE TRIGGER agreement_addenda_refuse_after_erasure
BEFORE INSERT OR UPDATE OF expert_id, terms_text ON public.agreement_addenda
FOR EACH ROW
WHEN (NEW.terms_text IS NOT NULL)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('agreement_addenda_expert_fk');
--> statement-breakpoint
-- A new operation leads to the provider's copy of the person's data.
CREATE TRIGGER provider_operations_refuse_after_erasure_insert
BEFORE INSERT ON public.provider_operations
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('provider_operations_expert_fk');
--> statement-breakpoint
CREATE TRIGGER provider_operations_refuse_after_erasure_update
BEFORE UPDATE OF expert_id, url, reopen_reason ON public.provider_operations
FOR EACH ROW
WHEN (
  NEW.expert_id IS DISTINCT FROM OLD.expert_id
  OR NEW.url IS NOT NULL OR NEW.reopen_reason IS NOT NULL
)
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('provider_operations_expert_fk');
--> statement-breakpoint

-- Terms an expert was sent or agreed to never change. Status, dates and the
-- message may (erasure clears the message).
CREATE FUNCTION public.freeze_agreed_terms() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% terms cannot be changed', TG_TABLE_NAME
    USING ERRCODE = 'restrict_violation',
          CONSTRAINT = 'agreed_terms_frozen',
          TABLE = TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER project_invitations_freeze_terms
BEFORE UPDATE ON public.project_invitations
FOR EACH ROW
WHEN (
  (OLD.id, OLD.project_id, OLD.expert_id, OLD.rate_minor, OLD.currency, OLD.rate_unit,
   OLD.hours_per_week, OLD.starts_on, OLD.expires_at)
  IS DISTINCT FROM
  (NEW.id, NEW.project_id, NEW.expert_id, NEW.rate_minor, NEW.currency, NEW.rate_unit,
   NEW.hours_per_week, NEW.starts_on, NEW.expires_at)
  OR (OLD.status <> 'pending' AND NEW.status <> OLD.status)
  OR (OLD.responded_at IS NOT NULL AND NEW.responded_at IS DISTINCT FROM OLD.responded_at)
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
-- An offer can be edited until it is sent. It can then be answered or closed,
-- and its message cleared. An accepted offer can later be withdrawn, for
-- example when it is replaced, but it keeps the time it was accepted.
CREATE TRIGGER offers_freeze_sent_terms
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
    OR NEW.status = 'draft'
    OR (OLD.status <> 'sent' AND NEW.status <> OLD.status
        AND NOT (OLD.status = 'accepted' AND NEW.status = 'withdrawn'))
    OR (OLD.responded_at IS NOT NULL AND NEW.responded_at IS DISTINCT FROM OLD.responded_at)
  )
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
CREATE TRIGGER project_consents_freeze_terms
BEFORE UPDATE ON public.project_consents
FOR EACH ROW
WHEN (
  (OLD.id, OLD.expert_id, OLD.project_id, OLD.offer_id, OLD.invitation_id, OLD.rate_minor,
   OLD.currency, OLD.rate_unit, OLD.hours_per_week, OLD.starts_on, OLD.consent_generation,
   OLD.requirements_revision, OLD.accepted_at, OLD.expires_at)
  IS DISTINCT FROM
  (NEW.id, NEW.expert_id, NEW.project_id, NEW.offer_id, NEW.invitation_id, NEW.rate_minor,
   NEW.currency, NEW.rate_unit, NEW.hours_per_week, NEW.starts_on, NEW.consent_generation,
   NEW.requirements_revision, NEW.accepted_at, NEW.expires_at)
  OR (OLD.status <> 'active' AND NEW.status <> OLD.status)
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
-- An addendum can only have its text cleared.
CREATE TRIGGER agreement_addenda_freeze_terms
BEFORE UPDATE ON public.agreement_addenda
FOR EACH ROW
WHEN (
  (to_jsonb(OLD) - 'terms_text') IS DISTINCT FROM (to_jsonb(NEW) - 'terms_text')
  OR (NEW.terms_text IS NOT NULL AND NEW.terms_text IS DISTINCT FROM OLD.terms_text)
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint
CREATE TRIGGER project_assignment_terms_freeze_terms
BEFORE UPDATE ON public.project_assignment_terms
FOR EACH ROW
WHEN (
  (to_jsonb(OLD) - 'over_target_reason') IS DISTINCT FROM (to_jsonb(NEW) - 'over_target_reason')
  OR (NEW.over_target_reason IS NOT NULL
      AND NEW.over_target_reason IS DISTINCT FROM OLD.over_target_reason)
)
EXECUTE FUNCTION public.freeze_agreed_terms();
--> statement-breakpoint

-- Private reasons have no expert_id column, so find the person through the
-- step's application or the assignment. The lock works as it does in
-- refuse_personal_data_after_erasure. Callers still lock the user first.
-- The record could move to someone else before the user lock is taken, so it
-- is then locked and read again. A missing record is refused here, not left to
-- its foreign key: it could be saved in between, after these checks are skipped.
CREATE FUNCTION public.refuse_private_reason_after_erasure() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  person uuid;
  person_now uuid;
  parent uuid;
  erased_at timestamptz;
BEGIN
  IF TG_TABLE_NAME = 'step_waivers' THEN
    SELECT a.id, a.expert_id INTO parent, person
    FROM public.application_steps s
    JOIN public.applications a ON a.id = s.application_id
    WHERE s.id = NEW.application_step_id;
  ELSE
    SELECT id, expert_id INTO parent, person
    FROM public.project_assignments WHERE id = NEW.assignment_id;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION '% refers to a record that does not exist', TG_TABLE_NAME
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = TG_ARGV[0],
            TABLE = TG_TABLE_NAME;
  END IF;
  SELECT anonymized_at INTO erased_at FROM public.users WHERE id = person FOR KEY SHARE;
  IF TG_TABLE_NAME = 'step_waivers' THEN
    SELECT expert_id INTO person_now FROM public.applications WHERE id = parent FOR SHARE;
  ELSE
    -- Consents come before assignments in the lock order.
    PERFORM 1 FROM public.project_consents WHERE id = NEW.consent_id FOR SHARE;
    SELECT expert_id INTO person_now FROM public.project_assignments WHERE id = parent FOR SHARE;
  END IF;
  IF person_now IS DISTINCT FROM person THEN
    RAISE EXCEPTION 'the record moved to another expert while it was being checked'
      USING ERRCODE = 'serialization_failure';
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
CREATE TRIGGER step_waivers_refuse_after_erasure
BEFORE INSERT OR UPDATE OF application_step_id, reason ON public.step_waivers
FOR EACH ROW
WHEN (NEW.reason IS NOT NULL)
EXECUTE FUNCTION public.refuse_private_reason_after_erasure('step_waivers_application_step_fk');
--> statement-breakpoint
CREATE TRIGGER project_assignment_terms_refuse_after_erasure
BEFORE INSERT OR UPDATE OF assignment_id, over_target_reason ON public.project_assignment_terms
FOR EACH ROW
WHEN (NEW.over_target_reason IS NOT NULL)
EXECUTE FUNCTION public.refuse_private_reason_after_erasure(
  'project_assignment_terms_assignment_fk'
);
--> statement-breakpoint

-- Linked records must be about the same person, project and application, and
-- copied terms must match their source exactly. Foreign keys cannot check all
-- of this: an offer only names its expert through its application.
--
-- Each parent is locked FOR SHARE until the transaction ends, so its owner
-- cannot change in the meantime (a plain foreign key would allow that). Not
-- every table here has an erasure guard that locks the user, so callers must
-- lock the users first, then the parents in the order in docs/data-model.md.
-- Where there is a guard, these triggers are named to run after it.
--
-- A missing parent is refused here, using its foreign key's name. Postgres
-- checks foreign keys only at the end of the statement, so a parent saved in
-- between would pass that check after these checks were skipped.
CREATE FUNCTION public.verify_pipeline_links() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  linked_application uuid;
  owner uuid;
  source record;
  other record;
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
          USING ERRCODE = 'serialization_failure';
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
    PERFORM 1 FROM public.offers
    WHERE id IN (NEW.old_offer_id, NEW.new_offer_id) ORDER BY id FOR SHARE;
    SELECT application_id, project_id, status INTO source
    FROM public.offers WHERE id = NEW.old_offer_id;
    IF NOT FOUND THEN
      missing_key := 'offer_supersessions_old_offer_fk';
    END IF;
    SELECT application_id, project_id, status INTO other
    FROM public.offers WHERE id = NEW.new_offer_id;
    IF NOT FOUND THEN
      missing_key := coalesce(missing_key, 'offer_supersessions_new_offer_fk');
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
CREATE TRIGGER project_consents_verify_links
BEFORE INSERT ON public.project_consents
FOR EACH ROW EXECUTE FUNCTION public.verify_pipeline_links();
--> statement-breakpoint
CREATE TRIGGER agreement_addenda_verify_links
BEFORE INSERT ON public.agreement_addenda
FOR EACH ROW EXECUTE FUNCTION public.verify_pipeline_links();
--> statement-breakpoint
CREATE TRIGGER offer_supersessions_verify_links
BEFORE INSERT OR UPDATE ON public.offer_supersessions
FOR EACH ROW EXECUTE FUNCTION public.verify_pipeline_links();
--> statement-breakpoint
CREATE TRIGGER provider_operations_verify_links
BEFORE INSERT OR UPDATE OF expert_id, contract_id, identity_verification_id
ON public.provider_operations
FOR EACH ROW EXECUTE FUNCTION public.verify_pipeline_links();
--> statement-breakpoint
CREATE TRIGGER project_assignment_terms_verify_links
BEFORE INSERT ON public.project_assignment_terms
FOR EACH ROW EXECUTE FUNCTION public.verify_pipeline_links();
--> statement-breakpoint

-- The other half of the same rule: a linked record cannot move to another
-- person or project. The update waits for any link that is being saved, and
-- then sees it. An older snapshot would miss it, so this needs READ COMMITTED.
-- Lock both owners first.
CREATE FUNCTION public.keep_linked_owner() RETURNS trigger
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
        SELECT 1 FROM public.offers o
        WHERE o.application_id = OLD.id
          AND (EXISTS (SELECT 1 FROM public.project_consents c WHERE c.offer_id = o.id)
            OR EXISTS (SELECT 1 FROM public.agreement_addenda d WHERE d.offer_id = o.id))
      );
  END CASE;
  IF linked THEN
    RAISE EXCEPTION '% % has linked agreements or provider work', TG_TABLE_NAME, OLD.id
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'pipeline_linked_owner_frozen',
            TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER applications_keep_linked_owner
BEFORE UPDATE OF expert_id ON public.applications
FOR EACH ROW WHEN (NEW.expert_id <> OLD.expert_id)
EXECUTE FUNCTION public.keep_linked_owner();
--> statement-breakpoint
CREATE TRIGGER contracts_keep_linked_owner
BEFORE UPDATE OF expert_id ON public.contracts
FOR EACH ROW WHEN (NEW.expert_id <> OLD.expert_id)
EXECUTE FUNCTION public.keep_linked_owner();
--> statement-breakpoint
CREATE TRIGGER identity_verifications_keep_linked_owner
BEFORE UPDATE OF expert_id ON public.identity_verifications
FOR EACH ROW WHEN (NEW.expert_id <> OLD.expert_id)
EXECUTE FUNCTION public.keep_linked_owner();
--> statement-breakpoint
CREATE TRIGGER project_assignments_keep_linked_owner
BEFORE UPDATE OF expert_id, project_id ON public.project_assignments
FOR EACH ROW
WHEN ((NEW.expert_id, NEW.project_id) IS DISTINCT FROM (OLD.expert_id, OLD.project_id))
EXECUTE FUNCTION public.keep_linked_owner();

CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"ip" "inet",
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"role" text NOT NULL,
	"email" "citext" NOT NULL,
	"email_normalized" text GENERATED ALWAYS AS (normalize_email(email::text)) STORED NOT NULL,
	"password_hash" text NOT NULL,
	"full_name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"anonymized_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_id_role_unique" UNIQUE("id","role"),
	CONSTRAINT "users_role_check" CHECK ("role" IN ('expert', 'ops')),
	CONSTRAINT "users_status_check" CHECK ("status" IN ('active', 'suspended', 'deactivated')),
	CONSTRAINT "users_email_shape_check" CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
	CONSTRAINT "users_full_name_not_blank_check" CHECK (length(btrim(full_name)) > 0)
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"storage_key" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text,
	"original_filename" text,
	"uploaded_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "files_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "files_kind_check" CHECK ("kind" IN ('cv', 'video', 'document', 'identity_document', 'contract')),
	CONSTRAINT "files_size_bytes_check" CHECK (size_bytes >= 0),
	CONSTRAINT "files_sha256_check" CHECK ("sha256" IS NULL OR "sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "files_purged_after_deleted_check" CHECK (purged_at IS NULL OR deleted_at IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "expert_profiles" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"role" text DEFAULT 'expert' NOT NULL,
	"legal_name" text,
	"phone" text,
	"phone_normalized" text GENERATED ALWAYS AS (nullif(regexp_replace(phone, '[^0-9]', '', 'g'), '')) STORED,
	"country_code" char(2),
	"timezone" text,
	"linkedin_url" text,
	"headline" text,
	"summary" text,
	"years_experience" smallint,
	"skills" text[] DEFAULT '{}'::text[] NOT NULL,
	"domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"hourly_rate_minor" integer,
	"rate_currency" char(3),
	"weekly_hours_available" smallint,
	"pool_status" text DEFAULT 'active' NOT NULL,
	"details_completed_at" timestamp with time zone,
	"cv_file_id" uuid,
	"parsed_cv" jsonb,
	"parsed_cv_at" timestamp with time zone,
	"embedding" vector(1024),
	"embedding_model" text,
	"embedded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expert_profiles_role_check" CHECK (role = 'expert'),
	CONSTRAINT "expert_profiles_pool_status_check" CHECK ("pool_status" IN ('active', 'paused', 'blocked')),
	CONSTRAINT "expert_profiles_country_code_check" CHECK ("country_code" IS NULL OR "country_code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "expert_profiles_years_experience_check" CHECK (years_experience IS NULL OR years_experience BETWEEN 0 AND 80),
	CONSTRAINT "expert_profiles_weekly_hours_check" CHECK (weekly_hours_available IS NULL OR weekly_hours_available BETWEEN 0 AND 168),
	CONSTRAINT "expert_profiles_rate_check" CHECK (hourly_rate_minor IS NULL OR hourly_rate_minor >= 0),
	CONSTRAINT "expert_profiles_rate_pair_check" CHECK ((hourly_rate_minor IS NULL) = (rate_currency IS NULL)),
	CONSTRAINT "expert_profiles_rate_currency_check" CHECK ("rate_currency" IS NULL OR "rate_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "expert_profiles_skills_check" CHECK (tags_are_normalized("skills")),
	CONSTRAINT "expert_profiles_domains_check" CHECK (tags_are_normalized("domains"))
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"client_name" text,
	"description" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"required_skills" text[] DEFAULT '{}'::text[] NOT NULL,
	"required_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"headcount_target" integer,
	"starts_on" date,
	"ends_on" date,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_status_check" CHECK ("status" IN ('draft', 'active', 'paused', 'completed', 'archived')),
	CONSTRAINT "projects_name_not_blank_check" CHECK (length(btrim(name)) > 0),
	CONSTRAINT "projects_headcount_target_check" CHECK (headcount_target IS NULL OR headcount_target > 0),
	CONSTRAINT "projects_dates_check" CHECK (ends_on IS NULL OR starts_on IS NULL OR ends_on >= starts_on),
	CONSTRAINT "projects_required_skills_check" CHECK (tags_are_normalized("required_skills")),
	CONSTRAINT "projects_required_domains_check" CHECK (tags_are_normalized("required_domains"))
);
--> statement-breakpoint
CREATE TABLE "assessment_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"assessment_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"content" jsonb NOT NULL,
	"pass_score" numeric(5, 2) NOT NULL,
	"max_attempts" smallint,
	"retake_cooldown_hours" integer,
	"time_limit_seconds" integer,
	"result_valid_days" integer,
	"published_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_versions_assessment_version_unique" UNIQUE("assessment_id","version"),
	CONSTRAINT "assessment_versions_id_assessment_unique" UNIQUE("id","assessment_id"),
	CONSTRAINT "assessment_versions_version_check" CHECK (version >= 1),
	CONSTRAINT "assessment_versions_pass_score_check" CHECK (pass_score >= 0 AND pass_score <= 100),
	CONSTRAINT "assessment_versions_max_attempts_check" CHECK (max_attempts IS NULL OR max_attempts >= 1),
	CONSTRAINT "assessment_versions_cooldown_check" CHECK (retake_cooldown_hours IS NULL OR retake_cooldown_hours >= 0),
	CONSTRAINT "assessment_versions_time_limit_check" CHECK (time_limit_seconds IS NULL OR time_limit_seconds > 0),
	CONSTRAINT "assessment_versions_valid_days_check" CHECK (result_valid_days IS NULL OR result_valid_days > 0)
);
--> statement-breakpoint
CREATE TABLE "assessments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessments_kind_check" CHECK ("kind" IN ('quiz', 'written', 'video_interview')),
	CONSTRAINT "assessments_status_check" CHECK ("status" IN ('draft', 'active', 'archived')),
	CONSTRAINT "assessments_title_not_blank_check" CHECK (length(btrim(title)) > 0)
);
--> statement-breakpoint
CREATE TABLE "job_steps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	"kind" text NOT NULL,
	"assessment_id" uuid,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_steps_job_position_unique" UNIQUE("job_id","position"),
	CONSTRAINT "job_steps_id_job_unique" UNIQUE("id","job_id"),
	CONSTRAINT "job_steps_job_kind_assessment_unique" UNIQUE NULLS NOT DISTINCT("job_id","kind","assessment_id"),
	CONSTRAINT "job_steps_kind_check" CHECK ("kind" IN ('cv', 'details', 'assessment', 'identity', 'contract', 'project_test')),
	CONSTRAINT "job_steps_position_check" CHECK (position >= 1),
	CONSTRAINT "job_steps_assessment_check" CHECK (("kind" IN ('assessment', 'project_test')) = ("assessment_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"skills" text[] DEFAULT '{}'::text[] NOT NULL,
	"domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"rate_min_minor" integer,
	"rate_max_minor" integer,
	"rate_currency" char(3),
	"published_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_status_check" CHECK ("status" IN ('draft', 'published', 'closed')),
	CONSTRAINT "jobs_title_not_blank_check" CHECK (length(btrim(title)) > 0),
	CONSTRAINT "jobs_rate_range_check" CHECK ((rate_min_minor IS NULL OR rate_min_minor >= 0)
        AND (rate_max_minor IS NULL OR rate_max_minor >= 0)
        AND (rate_min_minor IS NULL OR rate_max_minor IS NULL OR rate_min_minor <= rate_max_minor)),
	CONSTRAINT "jobs_rate_pair_check" CHECK ((rate_min_minor IS NOT NULL OR rate_max_minor IS NOT NULL) = (rate_currency IS NOT NULL)),
	CONSTRAINT "jobs_rate_currency_check" CHECK ("rate_currency" IS NULL OR "rate_currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "jobs_published_at_check" CHECK (status <> 'published' OR published_at IS NOT NULL),
	CONSTRAINT "jobs_closed_at_check" CHECK (status <> 'closed' OR closed_at IS NOT NULL),
	CONSTRAINT "jobs_skills_check" CHECK (tags_are_normalized("skills")),
	CONSTRAINT "jobs_domains_check" CHECK (tags_are_normalized("domains"))
);
--> statement-breakpoint
CREATE TABLE "application_steps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"application_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"job_step_id" uuid NOT NULL,
	"status" text DEFAULT 'locked' NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"carried_over" boolean DEFAULT false NOT NULL,
	"score" numeric(5, 2),
	"started_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_steps_application_step_unique" UNIQUE("application_id","job_id","job_step_id"),
	CONSTRAINT "application_steps_id_application_unique" UNIQUE("id","application_id"),
	CONSTRAINT "application_steps_status_check" CHECK ("status" IN ('locked', 'available', 'in_progress', 'passed', 'failed', 'waived')),
	CONSTRAINT "application_steps_score_check" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 100)),
	CONSTRAINT "application_steps_carried_over_check" CHECK (NOT carried_over OR status = 'passed')
);
--> statement-breakpoint
CREATE TABLE "applications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decline_reason" text,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "applications_expert_job_unique" UNIQUE("expert_id","job_id"),
	CONSTRAINT "applications_id_job_unique" UNIQUE("id","job_id"),
	CONSTRAINT "applications_id_expert_unique" UNIQUE("id","expert_id"),
	CONSTRAINT "applications_status_check" CHECK ("status" IN ('draft', 'submitted', 'in_assessment', 'passed', 'declined', 'offered', 'onboarding', 'ready', 'staffed', 'withdrawn')),
	CONSTRAINT "applications_submitted_at_check" CHECK (status IN ('draft', 'withdrawn') OR submitted_at IS NOT NULL),
	CONSTRAINT "applications_withdrawn_at_check" CHECK (status <> 'withdrawn' OR withdrawn_at IS NOT NULL),
	CONSTRAINT "applications_decided_at_check" CHECK (status <> 'declined' OR decided_at IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "expert_step_results" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"assessment_id" uuid,
	"status" text NOT NULL,
	"score" numeric(5, 2),
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"source_application_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expert_step_results_expert_step_unique" UNIQUE NULLS NOT DISTINCT("expert_id","kind","assessment_id"),
	CONSTRAINT "expert_step_results_kind_check" CHECK ("kind" IN ('cv', 'details', 'assessment', 'identity', 'contract', 'project_test')),
	CONSTRAINT "expert_step_results_status_check" CHECK ("status" IN ('passed', 'failed')),
	CONSTRAINT "expert_step_results_assessment_check" CHECK (("kind" IN ('assessment', 'project_test')) = ("assessment_id" IS NOT NULL)),
	CONSTRAINT "expert_step_results_score_check" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 100)),
	CONSTRAINT "expert_step_results_expiry_check" CHECK (expires_at IS NULL OR expires_at > decided_at)
);
--> statement-breakpoint
CREATE TABLE "assessment_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"assessment_version_id" uuid NOT NULL,
	"application_step_id" uuid,
	"application_id" uuid,
	"project_id" uuid,
	"attempt_number" smallint NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"graded_at" timestamp with time zone,
	"auto_score" numeric(5, 2),
	"final_score" numeric(5, 2),
	"passed" boolean,
	"responses" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"grading" jsonb,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assessment_attempts_number_unique" UNIQUE("expert_id","assessment_id","attempt_number"),
	CONSTRAINT "assessment_attempts_application_pair_check" CHECK ((application_step_id IS NULL) = (application_id IS NULL)),
	CONSTRAINT "assessment_attempts_status_check" CHECK ("status" IN ('in_progress', 'submitted', 'graded', 'expired', 'voided')),
	CONSTRAINT "assessment_attempts_number_check" CHECK (attempt_number >= 1),
	CONSTRAINT "assessment_attempts_auto_score_check" CHECK ("auto_score" IS NULL OR ("auto_score" >= 0 AND "auto_score" <= 100)),
	CONSTRAINT "assessment_attempts_final_score_check" CHECK ("final_score" IS NULL OR ("final_score" >= 0 AND "final_score" <= 100)),
	CONSTRAINT "assessment_attempts_graded_check" CHECK (status <> 'graded' OR (final_score IS NOT NULL AND passed IS NOT NULL AND graded_at IS NOT NULL)),
	CONSTRAINT "assessment_attempts_submitted_at_check" CHECK (status NOT IN ('submitted', 'graded') OR submitted_at IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "contract_template_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"template_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"published_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contract_template_versions_template_version_unique" UNIQUE("template_id","version"),
	CONSTRAINT "contract_template_versions_id_template_unique" UNIQUE("id","template_id"),
	CONSTRAINT "contract_template_versions_version_check" CHECK (version >= 1)
);
--> statement-breakpoint
CREATE TABLE "contract_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contract_templates_key_unique" UNIQUE("key"),
	CONSTRAINT "contract_templates_key_check" CHECK ("key" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE "contracts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"template_id" uuid NOT NULL,
	"template_version_id" uuid NOT NULL,
	"application_id" uuid,
	"offer_id" uuid,
	"status" text DEFAULT 'draft' NOT NULL,
	"merge_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"esign_provider" text,
	"esign_reference" text,
	"sent_at" timestamp with time zone,
	"signed_at" timestamp with time zone,
	"signer_name" text,
	"signer_ip" "inet",
	"signed_file_id" uuid,
	"signed_sha256" text,
	"voided_at" timestamp with time zone,
	"void_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contracts_status_check" CHECK ("status" IN ('draft', 'sent', 'signed', 'declined', 'voided')),
	CONSTRAINT "contracts_signed_at_check" CHECK (status <> 'signed' OR signed_at IS NOT NULL),
	CONSTRAINT "contracts_esign_pair_check" CHECK ((esign_provider IS NULL) = (esign_reference IS NULL)),
	CONSTRAINT "contracts_signed_sha256_check" CHECK ("signed_sha256" IS NULL OR "signed_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "contracts_voided_at_check" CHECK (status <> 'voided' OR voided_at IS NOT NULL),
	CONSTRAINT "contracts_merge_data_check" CHECK (jsonb_typeof("merge_data") = 'object')
);
--> statement-breakpoint
CREATE TABLE "identity_verifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"provider" text NOT NULL,
	"provider_reference" text NOT NULL,
	"document_type" text,
	"document_country" char(2),
	"failure_reason" text,
	"result_summary" jsonb,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identity_verifications_provider_reference_unique" UNIQUE("provider","provider_reference"),
	CONSTRAINT "identity_verifications_status_check" CHECK ("status" IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
	CONSTRAINT "identity_verifications_document_country_check" CHECK ("document_country" IS NULL OR "document_country" ~ '^[A-Z]{2}$'),
	CONSTRAINT "identity_verifications_completed_at_check" CHECK (status NOT IN ('approved', 'rejected') OR completed_at IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"application_id" uuid NOT NULL,
	"project_id" uuid,
	"status" text DEFAULT 'draft' NOT NULL,
	"rate_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"rate_unit" text DEFAULT 'hour' NOT NULL,
	"hours_per_week" smallint,
	"starts_on" date,
	"message" text,
	"sent_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"responded_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "offers_status_check" CHECK ("status" IN ('draft', 'sent', 'accepted', 'declined', 'expired', 'withdrawn')),
	CONSTRAINT "offers_rate_unit_check" CHECK ("rate_unit" IN ('hour', 'day', 'fixed')),
	CONSTRAINT "offers_rate_minor_check" CHECK (rate_minor >= 0),
	CONSTRAINT "offers_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "offers_sent_at_check" CHECK (status IN ('draft', 'withdrawn') OR sent_at IS NOT NULL),
	CONSTRAINT "offers_responded_at_check" CHECK (status NOT IN ('accepted', 'declined') OR responded_at IS NOT NULL),
	CONSTRAINT "offers_hours_per_week_check" CHECK (hours_per_week IS NULL OR hours_per_week BETWEEN 1 AND 168)
);
--> statement-breakpoint
CREATE TABLE "project_assignments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"expert_id" uuid NOT NULL,
	"application_id" uuid,
	"offer_id" uuid,
	"status" text DEFAULT 'active' NOT NULL,
	"role_title" text,
	"assigned_by" uuid NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"removal_reason" text,
	"removal_note" text,
	"removed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_assignments_status_check" CHECK ("status" IN ('active', 'completed', 'removed')),
	CONSTRAINT "project_assignments_removal_reason_check" CHECK (removal_reason IS NULL OR "removal_reason" IN ('performance', 'availability', 'project_ended', 'expert_request', 'integrity', 'other')),
	CONSTRAINT "project_assignments_removed_has_reason_check" CHECK ((status = 'removed') = (removal_reason IS NOT NULL)),
	CONSTRAINT "project_assignments_ended_at_check" CHECK (status = 'active' OR ended_at IS NOT NULL),
	CONSTRAINT "project_assignments_ended_after_assigned_check" CHECK (ended_at IS NULL OR ended_at >= assigned_at)
);
--> statement-breakpoint
CREATE TABLE "notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"application_id" uuid,
	"project_id" uuid,
	"body" text NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notes_body_not_blank_check" CHECK (deleted_at IS NOT NULL OR length(btrim(body)) > 0)
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_user_id" uuid,
	"actor_role" text NOT NULL,
	"type" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"expert_id" uuid,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_id" text,
	CONSTRAINT "events_actor_role_check" CHECK ("actor_role" IN ('expert', 'ops', 'system')),
	CONSTRAINT "events_actor_check" CHECK ((actor_role = 'system') = (actor_user_id IS NULL)),
	CONSTRAINT "events_type_check" CHECK ("type" ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
	CONSTRAINT "events_subject_type_check" CHECK ("subject_type" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "events_payload_object_check" CHECK (jsonb_typeof("payload") = 'object'),
	CONSTRAINT "events_payload_size_check" CHECK (octet_length(payload::text) <= 8192)
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"recipient_user_id" uuid NOT NULL,
	"event_id" uuid,
	"type" text NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"title" text NOT NULL,
	"body" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_event_recipient_channel_unique" UNIQUE("event_id","recipient_user_id","channel"),
	CONSTRAINT "notifications_channel_check" CHECK ("channel" IN ('in_app', 'email')),
	CONSTRAINT "notifications_status_check" CHECK ("status" IN ('pending', 'sent', 'failed')),
	CONSTRAINT "notifications_type_check" CHECK ("type" ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
	CONSTRAINT "notifications_attempts_check" CHECK (attempts >= 0)
);
--> statement-breakpoint
CREATE TABLE "integrity_signals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"severity" text DEFAULT 'medium' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"related_expert_id" uuid,
	"source_event_id" uuid,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"resolution_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integrity_signals_kind_check" CHECK ("kind" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "integrity_signals_severity_check" CHECK ("severity" IN ('low', 'medium', 'high')),
	CONSTRAINT "integrity_signals_status_check" CHECK ("status" IN ('open', 'confirmed', 'dismissed')),
	CONSTRAINT "integrity_signals_resolved_check" CHECK ((status = 'open') = (resolved_at IS NULL)),
	CONSTRAINT "integrity_signals_related_differs_check" CHECK (related_expert_id IS NULL OR related_expert_id <> expert_id)
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_profiles" ADD CONSTRAINT "expert_profiles_cv_file_id_files_id_fk" FOREIGN KEY ("cv_file_id") REFERENCES "public"."files"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_profiles" ADD CONSTRAINT "expert_profiles_user_is_expert_fk" FOREIGN KEY ("user_id","role") REFERENCES "public"."users"("id","role") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_versions" ADD CONSTRAINT "assessment_versions_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_versions" ADD CONSTRAINT "assessment_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessments" ADD CONSTRAINT "assessments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_steps" ADD CONSTRAINT "job_steps_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_steps" ADD CONSTRAINT "job_steps_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_steps" ADD CONSTRAINT "application_steps_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_steps" ADD CONSTRAINT "application_steps_application_fk" FOREIGN KEY ("application_id","job_id") REFERENCES "public"."applications"("id","job_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_steps" ADD CONSTRAINT "application_steps_job_step_fk" FOREIGN KEY ("job_step_id","job_id") REFERENCES "public"."job_steps"("id","job_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_step_results" ADD CONSTRAINT "expert_step_results_source_application_id_applications_id_fk" FOREIGN KEY ("source_application_id") REFERENCES "public"."applications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_version_fk" FOREIGN KEY ("assessment_version_id","assessment_id") REFERENCES "public"."assessment_versions"("id","assessment_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_application_step_fk" FOREIGN KEY ("application_step_id","application_id") REFERENCES "public"."application_steps"("id","application_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assessment_attempts" ADD CONSTRAINT "assessment_attempts_application_fk" FOREIGN KEY ("application_id","expert_id") REFERENCES "public"."applications"("id","expert_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_template_versions" ADD CONSTRAINT "contract_template_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_template_versions" ADD CONSTRAINT "contract_template_versions_template_fk" FOREIGN KEY ("template_id") REFERENCES "public"."contract_templates"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_templates" ADD CONSTRAINT "contract_templates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_offer_id_offers_id_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."offers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_signed_file_id_files_id_fk" FOREIGN KEY ("signed_file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_template_version_fk" FOREIGN KEY ("template_version_id","template_id") REFERENCES "public"."contract_template_versions"("id","template_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_application_fk" FOREIGN KEY ("application_id","expert_id") REFERENCES "public"."applications"("id","expert_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_verifications" ADD CONSTRAINT "identity_verifications_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "offers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignments" ADD CONSTRAINT "project_assignments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignments" ADD CONSTRAINT "project_assignments_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignments" ADD CONSTRAINT "project_assignments_offer_id_offers_id_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."offers"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignments" ADD CONSTRAINT "project_assignments_assigned_by_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignments" ADD CONSTRAINT "project_assignments_removed_by_users_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_assignments" ADD CONSTRAINT "project_assignments_application_fk" FOREIGN KEY ("application_id","expert_id") REFERENCES "public"."applications"("id","expert_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_application_id_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrity_signals" ADD CONSTRAINT "integrity_signals_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrity_signals" ADD CONSTRAINT "integrity_signals_related_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("related_expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrity_signals" ADD CONSTRAINT "integrity_signals_source_event_id_events_id_fk" FOREIGN KEY ("source_event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integrity_signals" ADD CONSTRAINT "integrity_signals_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_at_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "users_email_normalized_idx" ON "users" USING btree ("email_normalized");--> statement-breakpoint
CREATE INDEX "users_full_name_trgm_idx" ON "users" USING gin ("full_name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "files_owner_kind_idx" ON "files" USING btree ("owner_user_id","kind");--> statement-breakpoint
CREATE INDEX "files_sha256_idx" ON "files" USING btree ("sha256") WHERE sha256 IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_profiles_skills_gin_idx" ON "expert_profiles" USING gin ("skills");--> statement-breakpoint
CREATE INDEX "expert_profiles_domains_gin_idx" ON "expert_profiles" USING gin ("domains");--> statement-breakpoint
CREATE INDEX "expert_profiles_embedding_hnsw_idx" ON "expert_profiles" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "expert_profiles_phone_normalized_idx" ON "expert_profiles" USING btree ("phone_normalized") WHERE phone_normalized IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_profiles_cv_file_id_idx" ON "expert_profiles" USING btree ("cv_file_id") WHERE cv_file_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "projects_status_idx" ON "projects" USING btree ("status");--> statement-breakpoint
CREATE INDEX "projects_created_by_idx" ON "projects" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "assessment_versions_created_by_idx" ON "assessment_versions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "assessments_created_by_idx" ON "assessments" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "job_steps_assessment_id_idx" ON "job_steps" USING btree ("assessment_id") WHERE assessment_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "jobs_project_id_idx" ON "jobs" USING btree ("project_id") WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "jobs_created_by_idx" ON "jobs" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "jobs_listing_idx" ON "jobs" USING btree ("status","published_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "application_steps_job_step_idx" ON "application_steps" USING btree ("job_step_id","job_id");--> statement-breakpoint
CREATE INDEX "application_steps_waiting_idx" ON "application_steps" USING btree ("status","status_changed_at") WHERE status IN ('available', 'in_progress');--> statement-breakpoint
CREATE INDEX "application_steps_reviewed_by_idx" ON "application_steps" USING btree ("reviewed_by") WHERE reviewed_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "application_steps_review_queue_idx" ON "application_steps" USING btree ("submitted_at") WHERE status = 'in_progress' AND submitted_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "applications_job_pipeline_idx" ON "applications" USING btree ("job_id","status","status_changed_at");--> statement-breakpoint
CREATE INDEX "applications_status_queue_idx" ON "applications" USING btree ("status","status_changed_at");--> statement-breakpoint
CREATE INDEX "applications_decided_by_idx" ON "applications" USING btree ("decided_by") WHERE decided_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_step_results_assessment_score_idx" ON "expert_step_results" USING btree ("assessment_id","score" DESC NULLS FIRST) WHERE status = 'passed' AND assessment_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_step_results_assessment_id_idx" ON "expert_step_results" USING btree ("assessment_id") WHERE assessment_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_step_results_source_application_idx" ON "expert_step_results" USING btree ("source_application_id") WHERE source_application_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "assessment_attempts_one_open_idx" ON "assessment_attempts" USING btree ("expert_id","assessment_id") WHERE status = 'in_progress';--> statement-breakpoint
CREATE INDEX "assessment_attempts_version_idx" ON "assessment_attempts" USING btree ("assessment_version_id","assessment_id");--> statement-breakpoint
CREATE INDEX "assessment_attempts_application_step_idx" ON "assessment_attempts" USING btree ("application_step_id","application_id") WHERE application_step_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_attempts_application_idx" ON "assessment_attempts" USING btree ("application_id","expert_id") WHERE application_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_attempts_project_id_idx" ON "assessment_attempts" USING btree ("project_id") WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_attempts_reviewed_by_idx" ON "assessment_attempts" USING btree ("reviewed_by") WHERE reviewed_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assessment_attempts_grading_queue_idx" ON "assessment_attempts" USING btree ("submitted_at") WHERE status = 'submitted';--> statement-breakpoint
CREATE INDEX "contract_template_versions_created_by_idx" ON "contract_template_versions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "contract_templates_created_by_idx" ON "contract_templates" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "contracts_one_open_idx" ON "contracts" USING btree ("expert_id","template_id",coalesce(application_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE status IN ('draft', 'sent');--> statement-breakpoint
CREATE UNIQUE INDEX "contracts_esign_reference_idx" ON "contracts" USING btree ("esign_provider","esign_reference") WHERE esign_reference IS NOT NULL;--> statement-breakpoint
CREATE INDEX "contracts_expert_status_idx" ON "contracts" USING btree ("expert_id","status");--> statement-breakpoint
CREATE INDEX "contracts_template_version_idx" ON "contracts" USING btree ("template_version_id","template_id");--> statement-breakpoint
CREATE INDEX "contracts_application_idx" ON "contracts" USING btree ("application_id","expert_id") WHERE application_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "contracts_offer_id_idx" ON "contracts" USING btree ("offer_id") WHERE offer_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "contracts_signed_file_id_idx" ON "contracts" USING btree ("signed_file_id") WHERE signed_file_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "identity_verifications_one_pending_idx" ON "identity_verifications" USING btree ("expert_id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "identity_verifications_expert_idx" ON "identity_verifications" USING btree ("expert_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "offers_one_live_per_application_idx" ON "offers" USING btree ("application_id") WHERE status IN ('draft', 'sent', 'accepted');--> statement-breakpoint
CREATE INDEX "offers_application_id_idx" ON "offers" USING btree ("application_id");--> statement-breakpoint
CREATE INDEX "offers_project_id_idx" ON "offers" USING btree ("project_id") WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "offers_created_by_idx" ON "offers" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "project_assignments_one_active_idx" ON "project_assignments" USING btree ("project_id","expert_id") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "project_assignments_project_status_idx" ON "project_assignments" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "project_assignments_expert_idx" ON "project_assignments" USING btree ("expert_id","assigned_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "project_assignments_application_idx" ON "project_assignments" USING btree ("application_id","expert_id") WHERE application_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_assignments_offer_id_idx" ON "project_assignments" USING btree ("offer_id") WHERE offer_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_assignments_assigned_by_idx" ON "project_assignments" USING btree ("assigned_by");--> statement-breakpoint
CREATE INDEX "project_assignments_removed_by_idx" ON "project_assignments" USING btree ("removed_by") WHERE removed_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notes_expert_idx" ON "notes" USING btree ("expert_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "notes_author_user_id_idx" ON "notes" USING btree ("author_user_id");--> statement-breakpoint
CREATE INDEX "notes_application_id_idx" ON "notes" USING btree ("application_id") WHERE application_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "notes_project_id_idx" ON "notes" USING btree ("project_id") WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_expert_timeline_idx" ON "events" USING btree ("expert_id","occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE expert_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_subject_idx" ON "events" USING btree ("subject_id","occurred_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "events_actor_idx" ON "events" USING btree ("actor_user_id","occurred_at" DESC NULLS FIRST) WHERE actor_user_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_occurred_at_brin_idx" ON "events" USING brin ("occurred_at");--> statement-breakpoint
CREATE INDEX "notifications_inbox_idx" ON "notifications" USING btree ("recipient_user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "notifications_unread_idx" ON "notifications" USING btree ("recipient_user_id","created_at" DESC NULLS FIRST) WHERE channel = 'in_app' AND read_at IS NULL;--> statement-breakpoint
CREATE INDEX "notifications_outbox_idx" ON "notifications" USING btree ("created_at") WHERE status = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "integrity_signals_pair_idx" ON "integrity_signals" USING btree ("expert_id","kind","related_expert_id") WHERE related_expert_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integrity_signals_expert_idx" ON "integrity_signals" USING btree ("expert_id","detected_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "integrity_signals_open_queue_idx" ON "integrity_signals" USING btree ("detected_at") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "integrity_signals_related_expert_id_idx" ON "integrity_signals" USING btree ("related_expert_id") WHERE related_expert_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integrity_signals_source_event_id_idx" ON "integrity_signals" USING btree ("source_event_id") WHERE source_event_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integrity_signals_resolved_by_idx" ON "integrity_signals" USING btree ("resolved_by") WHERE resolved_by IS NOT NULL;
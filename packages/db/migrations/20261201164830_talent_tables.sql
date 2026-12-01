-- BEGIN HAND-WRITTEN TALENT LOCKS (strand 2). Keep this at the top when the file is regenerated.
-- Adding the foreign keys locks these four tables. Lock them first, in the
-- app's lock order. Use the full maintenance window, with writers paused. A
-- transaction can write to tables in a different order from its row locks, so
-- this can still deadlock (40P01), or wait over two seconds for one of these
-- locks (55P03). Either error rolls everything back, and it's safe to run again.
-- Start Talent writers only after this whole migration finishes.
-- It needs the users, projects, expert_profiles and files tables, and the two
-- functions named above the triggers at the end. The new tables are empty.
-- These tables must not hold real people's data until full Talent erasure is
-- finished. The guards stop new writes but don't delete old rows.
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
LOCK TABLE public.users, public.projects, public.expert_profiles, public.files
IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- END HAND-WRITTEN TALENT LOCKS.
CREATE TABLE "credential_reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"tag" text NOT NULL,
	"fact_hash" text NOT NULL,
	"parse_id" uuid,
	"decision" text NOT NULL,
	"reviewed_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "credential_reviews_decision_check" CHECK ("decision" IN ('accepted', 'rejected', 'undone')),
	CONSTRAINT "credential_reviews_fact_hash_check" CHECK ("fact_hash" IS NULL OR "fact_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "credential_reviews_tag_check" CHECK (tag <> '' AND tag = lower(btrim(tag)) AND length(tag) <= 80)
);
--> statement-breakpoint
CREATE TABLE "cv_parses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"upload_order" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"failure_code" text,
	"attempts_used" smallint DEFAULT 0 NOT NULL,
	"attempts_allowed" smallint NOT NULL,
	"manual_retries" smallint DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"lease_token" uuid,
	"lease_expires_at" timestamp with time zone,
	"woken_at" timestamp with time zone,
	"accepted_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"parser_version" text,
	"text" text,
	"truncated" boolean,
	"coverage" jsonb,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cv_parses_expert_file_unique" UNIQUE("expert_id","file_id"),
	CONSTRAINT "cv_parses_expert_order_unique" UNIQUE("expert_id","upload_order"),
	CONSTRAINT "cv_parses_id_expert_unique" UNIQUE("id","expert_id"),
	CONSTRAINT "cv_parses_status_check" CHECK ("status" IN ('queued', 'processing', 'ready', 'superseded', 'failed', 'erased')),
	CONSTRAINT "cv_parses_failure_code_check" CHECK ((status = 'failed') = (failure_code IS NOT NULL)
        AND (failure_code IS NULL OR "failure_code" IN ('no_text', 'encrypted', 'corrupt', 'type_mismatch', 'too_large', 'too_many_pages', 'timeout', 'file_missing', 'unavailable', 'daily_limit'))),
	CONSTRAINT "cv_parses_attempts_check" CHECK (attempts_used >= 0 AND attempts_used <= attempts_allowed AND attempts_allowed <= 11
        AND manual_retries BETWEEN 0 AND 2),
	CONSTRAINT "cv_parses_claim_check" CHECK ((status = 'processing') = (lease_token IS NOT NULL)
        AND (lease_token IS NULL) = (lease_expires_at IS NULL)),
	CONSTRAINT "cv_parses_finished_check" CHECK ((status IN ('queued', 'processing')) = (finished_at IS NULL)),
	CONSTRAINT "cv_parses_result_check" CHECK (
      CASE WHEN status IN ('ready', 'superseded')
        THEN text IS NOT NULL AND result IS NOT NULL AND parser_version IS NOT NULL
          AND truncated IS NOT NULL AND coverage IS NOT NULL
        ELSE text IS NULL AND result IS NULL AND parser_version IS NULL
          AND truncated IS NULL AND coverage IS NULL
      END),
	CONSTRAINT "cv_parses_schedule_check" CHECK (next_attempt_at IS NULL OR status = 'queued'),
	CONSTRAINT "cv_parses_result_size_check" CHECK ((result IS NULL OR octet_length(result::text) <= 2000000)
        AND (coverage IS NULL OR octet_length(coverage::text) <= 100000)),
	CONSTRAINT "cv_parses_text_length_check" CHECK (text IS NULL OR length(text) <= 100000),
	CONSTRAINT "cv_parses_result_object_check" CHECK ((result IS NULL OR jsonb_typeof("result") = 'object') AND (coverage IS NULL OR jsonb_typeof("coverage") = 'object'))
);
--> statement-breakpoint
CREATE TABLE "cv_work_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"parse_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cv_work_grants_kind_check" CHECK ("kind" IN ('initial', 'retry'))
);
--> statement-breakpoint
CREATE TABLE "profile_fields" (
	"expert_id" uuid NOT NULL,
	"field" text NOT NULL,
	"value" jsonb NOT NULL,
	"protected" boolean NOT NULL,
	"source_parse_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profile_fields_expert_id_field_pk" PRIMARY KEY("expert_id","field"),
	CONSTRAINT "profile_fields_field_check" CHECK ("field" IN ('headline', 'summary', 'years_experience', 'skills', 'domains', 'credentials', 'experience', 'education')),
	CONSTRAINT "profile_fields_value_size_check" CHECK (octet_length(value::text) <= 2000000),
	CONSTRAINT "profile_fields_source_check" CHECK (protected OR source_parse_id IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "profile_suggestions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"parse_id" uuid NOT NULL,
	"field" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profile_suggestions_parse_field_unique" UNIQUE("parse_id","field"),
	CONSTRAINT "profile_suggestions_field_check" CHECK ("field" IN ('headline', 'summary', 'years_experience', 'skills', 'domains', 'credentials', 'experience', 'education')),
	CONSTRAINT "profile_suggestions_status_check" CHECK ("status" IN ('open', 'kept', 'replaced', 'added', 'superseded')),
	CONSTRAINT "profile_suggestions_decided_check" CHECK ((status = 'open') = (decided_at IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_match_rules" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"items" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_match_rules_items_check" CHECK (jsonb_typeof(items) = 'array'),
	CONSTRAINT "project_match_rules_revision_check" CHECK (revision >= 1)
);
--> statement-breakpoint
CREATE TABLE "talent_profiles" (
	"expert_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "talent_profiles_revision_check" CHECK (revision >= 0)
);
--> statement-breakpoint
CREATE TABLE "talent_sweep_positions" (
	"name" text PRIMARY KEY NOT NULL,
	"position" uuid
);
--> statement-breakpoint
ALTER TABLE "credential_reviews" ADD CONSTRAINT "credential_reviews_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_reviews" ADD CONSTRAINT "credential_reviews_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_reviews" ADD CONSTRAINT "credential_reviews_parse_fk" FOREIGN KEY ("parse_id","expert_id") REFERENCES "public"."cv_parses"("id","expert_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cv_parses" ADD CONSTRAINT "cv_parses_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cv_parses" ADD CONSTRAINT "cv_parses_file_owner_fk" FOREIGN KEY ("file_id","expert_id") REFERENCES "public"."files"("id","owner_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cv_work_grants" ADD CONSTRAINT "cv_work_grants_parse_fk" FOREIGN KEY ("parse_id","expert_id") REFERENCES "public"."cv_parses"("id","expert_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_fields" ADD CONSTRAINT "profile_fields_expert_id_talent_profiles_expert_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."talent_profiles"("expert_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_fields" ADD CONSTRAINT "profile_fields_parse_fk" FOREIGN KEY ("source_parse_id","expert_id") REFERENCES "public"."cv_parses"("id","expert_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profile_suggestions" ADD CONSTRAINT "profile_suggestions_parse_fk" FOREIGN KEY ("parse_id","expert_id") REFERENCES "public"."cv_parses"("id","expert_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_match_rules" ADD CONSTRAINT "project_match_rules_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_match_rules" ADD CONSTRAINT "project_match_rules_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "talent_profiles" ADD CONSTRAINT "talent_profiles_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credential_reviews_fact_idx" ON "credential_reviews" USING btree ("expert_id","tag","fact_hash","created_at","id");--> statement-breakpoint
CREATE INDEX "credential_reviews_parse_idx" ON "credential_reviews" USING btree ("parse_id","expert_id") WHERE parse_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "credential_reviews_reviewed_by_idx" ON "credential_reviews" USING btree ("reviewed_by");--> statement-breakpoint
CREATE INDEX "cv_parses_file_owner_idx" ON "cv_parses" USING btree ("file_id","expert_id");--> statement-breakpoint
CREATE INDEX "cv_parses_recovery_idx" ON "cv_parses" USING btree ("updated_at","id") WHERE status IN ('queued', 'processing');--> statement-breakpoint
CREATE INDEX "cv_work_grants_parse_idx" ON "cv_work_grants" USING btree ("parse_id","expert_id");--> statement-breakpoint
CREATE INDEX "cv_work_grants_expert_idx" ON "cv_work_grants" USING btree ("expert_id","created_at");--> statement-breakpoint
CREATE INDEX "profile_fields_parse_idx" ON "profile_fields" USING btree ("source_parse_id","expert_id") WHERE source_parse_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "profile_suggestions_parse_idx" ON "profile_suggestions" USING btree ("parse_id","expert_id");--> statement-breakpoint
CREATE UNIQUE INDEX "profile_suggestions_one_open_idx" ON "profile_suggestions" USING btree ("expert_id","field") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "project_match_rules_updated_by_idx" ON "project_match_rules" USING btree ("updated_by");
--> statement-breakpoint
-- BEGIN HAND-WRITTEN TALENT SQL (strand 2). Keep this at the end when the file is regenerated.
-- It must run after everything above, and after these earlier migrations:
--   * 20261130203313_triggers_and_rules: public.set_updated_at()
--   * 20261201010800_integrity_rules: public.refuse_personal_data_after_erasure()
-- Keep the foreign key names of the six guarded tables, because each guard is
-- given its table's key name. Every table is new and empty, so there is no
-- existing data to change. talent_sweep_positions has no guard, and must hold
-- only a fixed sweep name and a parse ID. Nothing may write to it until
-- the recovery code is in.
CREATE TRIGGER talent_profiles_set_updated_at BEFORE UPDATE ON public.talent_profiles
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER cv_parses_set_updated_at BEFORE UPDATE ON public.cv_parses
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER profile_fields_set_updated_at BEFORE UPDATE ON public.profile_fields
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint
CREATE TRIGGER project_match_rules_set_updated_at BEFORE UPDATE ON public.project_match_rules
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
--> statement-breakpoint

-- Nothing about an erased expert can be written again, even by a late worker.
-- Erasure itself sets a parse to 'erased', which holds no personal data.
CREATE TRIGGER talent_profiles_refuse_after_erasure
BEFORE INSERT OR UPDATE ON public.talent_profiles
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'talent_profiles_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER cv_parses_refuse_after_erasure
BEFORE INSERT OR UPDATE ON public.cv_parses
FOR EACH ROW
WHEN (NEW.status <> 'erased')
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'cv_parses_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER profile_fields_refuse_after_erasure
BEFORE INSERT OR UPDATE ON public.profile_fields
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'profile_fields_expert_id_talent_profiles_expert_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER profile_suggestions_refuse_after_erasure
BEFORE INSERT OR UPDATE ON public.profile_suggestions
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('profile_suggestions_parse_fk');
--> statement-breakpoint
CREATE TRIGGER credential_reviews_refuse_after_erasure
BEFORE INSERT OR UPDATE ON public.credential_reviews
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure(
  'credential_reviews_expert_id_expert_profiles_user_id_fk'
);
--> statement-breakpoint
CREATE TRIGGER cv_work_grants_refuse_after_erasure
BEFORE INSERT OR UPDATE ON public.cv_work_grants
FOR EACH ROW
EXECUTE FUNCTION public.refuse_personal_data_after_erasure('cv_work_grants_parse_fk');
-- END HAND-WRITTEN TALENT SQL.
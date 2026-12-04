CREATE TABLE "project_call_invitees" (
	"call_id" uuid NOT NULL,
	"expert_id" uuid NOT NULL,
	"emailed_at" timestamp with time zone,
	CONSTRAINT "project_call_invitees_call_id_expert_id_pk" PRIMARY KEY("call_id","expert_id")
);
--> statement-breakpoint
CREATE TABLE "project_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"duration_minutes" smallint NOT NULL,
	"join_url" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_calls_kind_check" CHECK (kind IN ('group', 'one_to_one')),
	CONSTRAINT "project_calls_title_check" CHECK (length(btrim(title)) BETWEEN 1 AND 200),
	CONSTRAINT "project_calls_duration_minutes_check" CHECK (duration_minutes BETWEEN 5 AND 240),
	CONSTRAINT "project_calls_join_url_check" CHECK (join_url IS NULL OR join_url ~ '^https://')
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "target_pass_rate_pct" smallint;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "expected_units" smallint;--> statement-breakpoint
ALTER TABLE "project_call_invitees" ADD CONSTRAINT "project_call_invitees_call_id_project_calls_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."project_calls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_call_invitees" ADD CONSTRAINT "project_call_invitees_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_calls" ADD CONSTRAINT "project_calls_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_calls" ADD CONSTRAINT "project_calls_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_call_invitees_expert_idx" ON "project_call_invitees" USING btree ("expert_id");--> statement-breakpoint
CREATE INDEX "project_calls_project_starts_idx" ON "project_calls" USING btree ("project_id","starts_at");--> statement-breakpoint
CREATE INDEX "project_calls_created_by_idx" ON "project_calls" USING btree ("created_by");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_target_pass_rate_pct_check" CHECK (target_pass_rate_pct IS NULL OR target_pass_rate_pct BETWEEN 1 AND 100);--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_expected_units_check" CHECK (expected_units IS NULL OR expected_units BETWEEN 1 AND 2000);--> statement-breakpoint
CREATE TRIGGER project_calls_set_updated_at BEFORE UPDATE ON public.project_calls
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE "outreach_builder_template_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"template_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"subject" text NOT NULL,
	"blocks" jsonb NOT NULL,
	"html" text NOT NULL,
	"text" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_builder_template_versions_unique" UNIQUE("template_id","version"),
	CONSTRAINT "outreach_builder_template_versions_version_check" CHECK (version > 0),
	CONSTRAINT "outreach_builder_template_versions_size_check" CHECK (length(subject) BETWEEN 1 AND 200 AND jsonb_typeof(blocks) = 'array'
        AND octet_length(blocks::text) <= 50000 AND length(html) <= 100000
        AND length(text) <= 50000)
);
--> statement-breakpoint
CREATE TABLE "outreach_builder_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_builder_templates_name_unique" UNIQUE("name"),
	CONSTRAINT "outreach_builder_templates_name_check" CHECK (length(btrim(name)) BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE TABLE "outreach_saved_filters" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"search" text,
	"status" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_saved_filters_name_unique" UNIQUE("name"),
	CONSTRAINT "outreach_saved_filters_name_check" CHECK (length(btrim(name)) BETWEEN 1 AND 100),
	CONSTRAINT "outreach_saved_filters_search_check" CHECK (search IS NULL OR length(search) <= 100),
	CONSTRAINT "outreach_saved_filters_status_check" CHECK (status IS NULL OR "status" IN ('new', 'contacted', 'replied', 'converted', 'do_not_contact'))
);
--> statement-breakpoint
CREATE TABLE "outreach_sequence_enrollments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sequence_id" uuid NOT NULL,
	"prospect_id" uuid NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"next_step" integer DEFAULT 1 NOT NULL,
	"next_due_at" timestamp with time zone,
	"time_zone" text,
	"stop_reason" text,
	"enrolled_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "outreach_sequence_enrollments_unique" UNIQUE("sequence_id","prospect_id"),
	CONSTRAINT "outreach_sequence_enrollments_state_check" CHECK ("state" IN ('active', 'sending', 'completed', 'stopped')),
	CONSTRAINT "outreach_sequence_enrollments_stop_check" CHECK ((state = 'stopped') = (stop_reason IS NOT NULL)
        AND (stop_reason IS NULL OR "stop_reason" ~ '^[a-z][a-z0-9_]*$')),
	CONSTRAINT "outreach_sequence_enrollments_due_check" CHECK ((state = 'active') = (next_due_at IS NOT NULL)
        AND (state IN ('completed', 'stopped')) = (ended_at IS NOT NULL)),
	CONSTRAINT "outreach_sequence_enrollments_step_check" CHECK (next_step BETWEEN 1 AND 11),
	CONSTRAINT "outreach_sequence_enrollments_zone_check" CHECK (time_zone IS NULL OR time_zone ~ '^[A-Za-z_]+(/[A-Za-z_+-]+)*$')
);
--> statement-breakpoint
CREATE TABLE "outreach_sequence_sends" (
	"id" uuid PRIMARY KEY NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"template_version_id" uuid NOT NULL,
	"prospect_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invite_token_hash" text,
	"send_attempted_at" timestamp with time zone,
	"send_outcome" text,
	"sent_at" timestamp with time zone,
	"link_opened_at" timestamp with time zone,
	CONSTRAINT "outreach_sequence_sends_step_unique" UNIQUE("enrollment_id","position"),
	CONSTRAINT "outreach_sequence_sends_token_check" CHECK ("invite_token_hash" IS NULL OR "invite_token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "outreach_sequence_sends_outcome_check" CHECK (send_outcome IS NULL OR "send_outcome" IN ('accepted', 'not_accepted', 'unknown')),
	CONSTRAINT "outreach_sequence_sends_sent_check" CHECK (sent_at IS NULL OR send_outcome IS NOT DISTINCT FROM 'accepted')
);
--> statement-breakpoint
CREATE TABLE "outreach_sequence_steps" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sequence_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"template_version_id" uuid NOT NULL,
	"delay_days" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_sequence_steps_position_unique" UNIQUE("sequence_id","position"),
	CONSTRAINT "outreach_sequence_steps_position_check" CHECK (position BETWEEN 1 AND 10),
	CONSTRAINT "outreach_sequence_steps_delay_check" CHECK (delay_days BETWEEN 0 AND 60)
);
--> statement-breakpoint
CREATE TABLE "outreach_sequences" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"project_id" uuid,
	"max_steps" integer NOT NULL,
	"quiet_start_hour" integer,
	"quiet_end_hour" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_sequences_name_unique" UNIQUE("name"),
	CONSTRAINT "outreach_sequences_name_check" CHECK (length(btrim(name)) BETWEEN 1 AND 100),
	CONSTRAINT "outreach_sequences_status_check" CHECK ("status" IN ('active', 'paused')),
	CONSTRAINT "outreach_sequences_max_steps_check" CHECK (max_steps BETWEEN 1 AND 10),
	CONSTRAINT "outreach_sequences_quiet_check" CHECK ((quiet_start_hour IS NULL) = (quiet_end_hour IS NULL)
        AND (quiet_start_hour IS NULL OR (quiet_start_hour BETWEEN 0 AND 23
          AND quiet_end_hour BETWEEN 0 AND 23 AND quiet_start_hour <> quiet_end_hour)))
);
--> statement-breakpoint
ALTER TABLE "outreach_builder_template_versions" ADD CONSTRAINT "outreach_builder_template_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_builder_template_versions" ADD CONSTRAINT "outreach_builder_versions_template_fk" FOREIGN KEY ("template_id") REFERENCES "public"."outreach_builder_templates"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_builder_templates" ADD CONSTRAINT "outreach_builder_templates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_saved_filters" ADD CONSTRAINT "outreach_saved_filters_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_enrollments" ADD CONSTRAINT "outreach_sequence_enrollments_prospect_id_prospects_id_fk" FOREIGN KEY ("prospect_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_enrollments" ADD CONSTRAINT "outreach_sequence_enrollments_enrolled_by_users_id_fk" FOREIGN KEY ("enrolled_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_enrollments" ADD CONSTRAINT "outreach_sequence_enrollments_sequence_fk" FOREIGN KEY ("sequence_id") REFERENCES "public"."outreach_sequences"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_sends" ADD CONSTRAINT "outreach_sequence_sends_prospect_id_prospects_id_fk" FOREIGN KEY ("prospect_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_sends" ADD CONSTRAINT "outreach_sequence_sends_enrollment_fk" FOREIGN KEY ("enrollment_id") REFERENCES "public"."outreach_sequence_enrollments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_sends" ADD CONSTRAINT "outreach_sequence_sends_version_fk" FOREIGN KEY ("template_version_id") REFERENCES "public"."outreach_builder_template_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_steps" ADD CONSTRAINT "outreach_sequence_steps_sequence_fk" FOREIGN KEY ("sequence_id") REFERENCES "public"."outreach_sequences"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequence_steps" ADD CONSTRAINT "outreach_sequence_steps_version_fk" FOREIGN KEY ("template_version_id") REFERENCES "public"."outreach_builder_template_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequences" ADD CONSTRAINT "outreach_sequences_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_sequences" ADD CONSTRAINT "outreach_sequences_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outreach_builder_template_versions_created_by_idx" ON "outreach_builder_template_versions" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "outreach_builder_templates_created_by_idx" ON "outreach_builder_templates" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "outreach_saved_filters_created_by_idx" ON "outreach_saved_filters" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "outreach_sequence_enrollments_prospect_idx" ON "outreach_sequence_enrollments" USING btree ("prospect_id");--> statement-breakpoint
CREATE INDEX "outreach_sequence_enrollments_enrolled_by_idx" ON "outreach_sequence_enrollments" USING btree ("enrolled_by");--> statement-breakpoint
CREATE INDEX "outreach_sequence_enrollments_due_idx" ON "outreach_sequence_enrollments" USING btree ("next_due_at") WHERE state = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_sequence_sends_token_unique" ON "outreach_sequence_sends" USING btree ("invite_token_hash");--> statement-breakpoint
CREATE INDEX "outreach_sequence_sends_template_version_idx" ON "outreach_sequence_sends" USING btree ("template_version_id");--> statement-breakpoint
CREATE INDEX "outreach_sequence_sends_prospect_idx" ON "outreach_sequence_sends" USING btree ("prospect_id","created_at");--> statement-breakpoint
CREATE INDEX "outreach_sequence_steps_template_version_idx" ON "outreach_sequence_steps" USING btree ("template_version_id");--> statement-breakpoint
CREATE INDEX "outreach_sequences_project_idx" ON "outreach_sequences" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "outreach_sequences_created_by_idx" ON "outreach_sequences" USING btree ("created_by");
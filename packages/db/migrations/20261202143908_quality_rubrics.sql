CREATE TABLE "quality_rubric_scores" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rubric_version_id" uuid NOT NULL,
	"assessor" text NOT NULL,
	"label" text NOT NULL,
	"levels" jsonb NOT NULL,
	"overall" numeric(5, 2) NOT NULL,
	"gates_tripped" text[] DEFAULT '{}'::text[] NOT NULL,
	"fallback" text,
	"scored_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quality_rubric_scores_assessor_check" CHECK ("assessor" IN ('fake-v1', 'claude')),
	CONSTRAINT "quality_rubric_scores_label_check" CHECK (length(btrim(label)) BETWEEN 1 AND 80 AND label = btrim(label)),
	CONSTRAINT "quality_rubric_scores_levels_check" CHECK (jsonb_typeof("levels") = 'object'),
	CONSTRAINT "quality_rubric_scores_overall_check" CHECK (overall BETWEEN 0 AND 100),
	CONSTRAINT "quality_rubric_scores_fallback_check" CHECK (fallback IS NULL OR "fallback" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE "quality_rubric_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"rubric_id" uuid NOT NULL,
	"version" smallint NOT NULL,
	"content" jsonb NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_at" timestamp with time zone,
	CONSTRAINT "quality_rubric_versions_number_unique" UNIQUE("rubric_id","version"),
	CONSTRAINT "quality_rubric_versions_version_check" CHECK (version BETWEEN 1 AND 999),
	CONSTRAINT "quality_rubric_versions_content_check" CHECK (jsonb_typeof("content") = 'object'),
	CONSTRAINT "quality_rubric_versions_content_size_check" CHECK (octet_length(content::text) <= 200000)
);
--> statement-breakpoint
CREATE TABLE "quality_rubrics" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"project_id" uuid,
	"task_type" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quality_rubrics_name_unique" UNIQUE("name"),
	CONSTRAINT "quality_rubrics_name_check" CHECK (length(btrim(name)) BETWEEN 3 AND 80 AND name = btrim(name)),
	CONSTRAINT "quality_rubrics_scope_check" CHECK ((project_id IS NULL) <> (task_type IS NULL)),
	CONSTRAINT "quality_rubrics_task_type_check" CHECK (task_type IS NULL OR ("task_type" ~ '^[a-z][a-z0-9_]*$' AND length(task_type) <= 60))
);
--> statement-breakpoint
ALTER TABLE "quality_rubric_scores" ADD CONSTRAINT "quality_rubric_scores_scored_by_users_id_fk" FOREIGN KEY ("scored_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rubric_scores" ADD CONSTRAINT "quality_rubric_scores_version_fk" FOREIGN KEY ("rubric_version_id") REFERENCES "public"."quality_rubric_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rubric_versions" ADD CONSTRAINT "quality_rubric_versions_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rubric_versions" ADD CONSTRAINT "quality_rubric_versions_rubric_fk" FOREIGN KEY ("rubric_id") REFERENCES "public"."quality_rubrics"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rubrics" ADD CONSTRAINT "quality_rubrics_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rubrics" ADD CONSTRAINT "quality_rubrics_project_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quality_rubric_scores_version_idx" ON "quality_rubric_scores" USING btree ("rubric_version_id","created_at");--> statement-breakpoint
CREATE INDEX "quality_rubric_scores_scored_by_idx" ON "quality_rubric_scores" USING btree ("scored_by") WHERE scored_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "quality_rubric_versions_updated_by_idx" ON "quality_rubric_versions" USING btree ("updated_by") WHERE updated_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "quality_rubrics_project_idx" ON "quality_rubrics" USING btree ("project_id") WHERE project_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "quality_rubrics_created_by_idx" ON "quality_rubrics" USING btree ("created_by") WHERE created_by IS NOT NULL;
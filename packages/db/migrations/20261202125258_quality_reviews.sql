CREATE TABLE "ai_assessments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_sample_id" uuid NOT NULL,
	"assessor" text NOT NULL,
	"rubric_version" text NOT NULL,
	"criterion_scores" jsonb NOT NULL,
	"pass" boolean NOT NULL,
	"rationale" text NOT NULL,
	"evidence_quotes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"confidence" numeric(3, 2) NOT NULL,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_assessments_assessor_check" CHECK ("assessor" IN ('fake-v1', 'claude')),
	CONSTRAINT "ai_assessments_rubric_check" CHECK (rubric_version ~ '^rubric-v[0-9]+$'),
	CONSTRAINT "ai_assessments_scores_check" CHECK (jsonb_typeof("criterion_scores") = 'object'),
	CONSTRAINT "ai_assessments_quotes_check" CHECK (jsonb_typeof(evidence_quotes) = 'array'),
	CONSTRAINT "ai_assessments_confidence_check" CHECK (confidence BETWEEN 0 AND 1),
	CONSTRAINT "ai_assessments_rationale_check" CHECK (length(rationale) BETWEEN 1 AND 4000),
	CONSTRAINT "ai_assessments_flags_check" CHECK (flags <@ ARRAY['thin_input', 'hedging', 'off_task', 'no_reference']::text[])
);
--> statement-breakpoint
CREATE TABLE "assignment_quality_reviews" (
	"assignment_id" uuid PRIMARY KEY NOT NULL,
	"metrics" jsonb NOT NULL,
	"dimension_scores" jsonb NOT NULL,
	"composite" numeric(5, 2) NOT NULL,
	"band_low" numeric(5, 2) NOT NULL,
	"band_high" numeric(5, 2) NOT NULL,
	"tier" text NOT NULL,
	"reason_codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"rubric_version" text NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"compliance_breach" boolean DEFAULT false NOT NULL,
	"human_override_tier" text,
	"override_reason" text,
	"override_by" uuid,
	"override_at" timestamp with time zone,
	CONSTRAINT "assignment_quality_reviews_tier_check" CHECK ("tier" IN ('restaff_priority', 'eligible', 'needs_review', 'do_not_restaff', 'provisional')),
	CONSTRAINT "assignment_quality_reviews_override_tier_check" CHECK (human_override_tier IS NULL OR "human_override_tier" IN ('restaff_priority', 'eligible', 'needs_review', 'do_not_restaff', 'provisional')),
	CONSTRAINT "assignment_quality_reviews_reasons_check" CHECK ("reason_codes" <@ ARRAY['LOW_GOLD', 'LOW_N', 'LATE_JOIN_ADJ', 'MISSED_DEADLINE', 'SLOW_RESPONSE', 'REVIEWER_DISAGREE', 'JUDGE_HUMAN_CONFLICT', 'COMPLIANCE', 'THIN_INPUT']::text[]),
	CONSTRAINT "assignment_quality_reviews_scores_check" CHECK (composite BETWEEN 0 AND 100 AND band_low BETWEEN 0 AND 100 AND band_high BETWEEN 0 AND 100 AND band_low <= composite AND composite <= band_high),
	CONSTRAINT "assignment_quality_reviews_override_check" CHECK ((human_override_tier IS NULL) = (override_by IS NULL) AND (override_by IS NULL) = (override_at IS NULL) AND (human_override_tier IS NULL OR override_reason IS NOT NULL)),
	CONSTRAINT "assignment_quality_reviews_override_reason_check" CHECK (override_reason IS NULL OR (length(btrim(override_reason)) >= 10 AND length(override_reason) <= 1000)),
	CONSTRAINT "assignment_quality_reviews_compliance_check" CHECK (NOT compliance_breach OR (tier = 'do_not_restaff' AND (human_override_tier IS NULL OR human_override_tier = 'do_not_restaff'))),
	CONSTRAINT "assignment_quality_reviews_metrics_check" CHECK (jsonb_typeof("metrics") = 'object'),
	CONSTRAINT "assignment_quality_reviews_dimensions_check" CHECK (jsonb_typeof("dimension_scores") = 'object'),
	CONSTRAINT "assignment_quality_reviews_rubric_check" CHECK (rubric_version ~ '^quality-v[0-9]+$')
);
--> statement-breakpoint
CREATE TABLE "assignment_work_samples" (
	"id" uuid PRIMARY KEY NOT NULL,
	"assignment_id" uuid NOT NULL,
	"task_ref" text NOT NULL,
	"assigned_at" timestamp with time zone NOT NULL,
	"due_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"abandoned" boolean DEFAULT false NOT NULL,
	"output_text" text,
	"gold_correct" boolean,
	"reviewer_score" smallint,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assignment_work_samples_task_unique" UNIQUE("assignment_id","task_ref"),
	CONSTRAINT "assignment_work_samples_task_ref_check" CHECK ("task_ref" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "assignment_work_samples_reviewer_score_check" CHECK (reviewer_score IS NULL OR reviewer_score BETWEEN 1 AND 5),
	CONSTRAINT "assignment_work_samples_reviewed_check" CHECK ((reviewer_score IS NULL) = (reviewed_at IS NULL) AND (reviewed_by IS NULL OR reviewed_at IS NOT NULL)),
	CONSTRAINT "assignment_work_samples_submitted_check" CHECK (NOT (abandoned AND submitted_at IS NOT NULL) AND (submitted_at IS NULL OR submitted_at >= assigned_at) AND (due_at IS NULL OR due_at > assigned_at)),
	CONSTRAINT "assignment_work_samples_output_check" CHECK (output_text IS NULL OR length(output_text) <= 20000)
);
--> statement-breakpoint
ALTER TABLE "ai_assessments" ADD CONSTRAINT "ai_assessments_work_sample_id_assignment_work_samples_id_fk" FOREIGN KEY ("work_sample_id") REFERENCES "public"."assignment_work_samples"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignment_quality_reviews" ADD CONSTRAINT "assignment_quality_reviews_override_by_users_id_fk" FOREIGN KEY ("override_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignment_quality_reviews" ADD CONSTRAINT "assignment_quality_reviews_assignment_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."project_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignment_work_samples" ADD CONSTRAINT "assignment_work_samples_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assignment_work_samples" ADD CONSTRAINT "assignment_work_samples_assignment_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."project_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_assessments_sample_idx" ON "ai_assessments" USING btree ("work_sample_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "assignment_quality_reviews_tier_idx" ON "assignment_quality_reviews" USING btree ("tier");--> statement-breakpoint
CREATE INDEX "assignment_quality_reviews_override_by_idx" ON "assignment_quality_reviews" USING btree ("override_by") WHERE override_by IS NOT NULL;--> statement-breakpoint
CREATE INDEX "assignment_work_samples_assignment_idx" ON "assignment_work_samples" USING btree ("assignment_id","assigned_at");--> statement-breakpoint
CREATE INDEX "assignment_work_samples_reviewed_by_idx" ON "assignment_work_samples" USING btree ("reviewed_by") WHERE reviewed_by IS NOT NULL;
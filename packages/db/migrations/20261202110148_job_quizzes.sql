CREATE TABLE "job_quizzes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"assessment_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_quizzes_job_unique" UNIQUE("job_id"),
	CONSTRAINT "job_quizzes_assessment_unique" UNIQUE("assessment_id")
);
--> statement-breakpoint
ALTER TABLE "job_quizzes" ADD CONSTRAINT "job_quizzes_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_quizzes" ADD CONSTRAINT "job_quizzes_assessment_id_assessments_id_fk" FOREIGN KEY ("assessment_id") REFERENCES "public"."assessments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_quizzes_job_id_idx" ON "job_quizzes" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "job_quizzes_assessment_id_idx" ON "job_quizzes" USING btree ("assessment_id");
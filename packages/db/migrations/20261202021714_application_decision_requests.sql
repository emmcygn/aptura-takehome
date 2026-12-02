CREATE TABLE "application_decision_requests" (
	"actor_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"expected_status" text NOT NULL,
	"review_version" text,
	"waiver_used" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_decision_requests_pk" PRIMARY KEY("actor_id","request_id"),
	CONSTRAINT "application_decision_requests_decision_check" CHECK ("decision" IN ('pass', 'decline')),
	CONSTRAINT "application_decision_requests_expected_status_check" CHECK ((decision = 'pass' AND expected_status IN ('submitted', 'in_assessment'))
        OR (decision = 'decline' AND expected_status
          IN ('submitted', 'in_assessment', 'passed', 'offered', 'onboarding'))),
	CONSTRAINT "application_decision_requests_review_version_check" CHECK (review_version IS NULL OR review_version ~ '^v[1-9][0-9]{0,3}:[0-9a-f]{64}$'),
	CONSTRAINT "application_decision_requests_waiver_check" CHECK (decision = 'pass' OR NOT waiver_used)
);
--> statement-breakpoint
ALTER TABLE "application_decision_requests" ADD CONSTRAINT "application_decision_requests_actor_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_decision_requests" ADD CONSTRAINT "application_decision_requests_application_fk" FOREIGN KEY ("application_id") REFERENCES "public"."applications"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "application_decision_requests_application_idx" ON "application_decision_requests" USING btree ("application_id");
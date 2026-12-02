CREATE TABLE "contact_suppressions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email_hash" text,
	"prospect_id" uuid,
	"scope" text DEFAULT 'global' NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_suppressions_hash_check" CHECK ("email_hash" IS NULL OR "email_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "contact_suppressions_target_check" CHECK (email_hash IS NOT NULL OR prospect_id IS NOT NULL),
	CONSTRAINT "contact_suppressions_scope_check" CHECK ("scope" IN ('global')),
	CONSTRAINT "contact_suppressions_reason_check" CHECK ("reason" IN ('unsubscribed', 'bounced', 'complained', 'manual', 'erased'))
);
--> statement-breakpoint
CREATE TABLE "outreach_enrollments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"prospect_id" uuid NOT NULL,
	"campaign" text NOT NULL,
	"template_key" text NOT NULL,
	"template_version" integer NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"invite_token_hash" text,
	"send_attempted_at" timestamp with time zone,
	"send_outcome" text,
	"sent_at" timestamp with time zone,
	"stop_reason" text,
	"converted_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_enrollments_prospect_campaign_unique" UNIQUE("prospect_id","campaign"),
	CONSTRAINT "outreach_enrollments_state_check" CHECK ("state" IN ('queued', 'sent', 'followed_up', 'replied', 'converted', 'stopped')),
	CONSTRAINT "outreach_enrollments_token_check" CHECK ("invite_token_hash" IS NULL OR "invite_token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "outreach_enrollments_outcome_check" CHECK (send_outcome IS NULL OR "send_outcome" IN ('accepted', 'not_accepted', 'unknown')),
	CONSTRAINT "outreach_enrollments_stop_check" CHECK ((state = 'stopped') = (stop_reason IS NOT NULL)
        AND (stop_reason IS NULL OR "stop_reason" ~ '^[a-z][a-z0-9_]*$')),
	CONSTRAINT "outreach_enrollments_campaign_check" CHECK (length(btrim(campaign)) BETWEEN 1 AND 100),
	CONSTRAINT "outreach_enrollments_sent_check" CHECK ((sent_at IS NULL) OR send_outcome = 'accepted')
);
--> statement-breakpoint
CREATE TABLE "outreach_templates" (
	"key" text NOT NULL,
	"version" integer NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outreach_templates_pk" PRIMARY KEY("key","version"),
	CONSTRAINT "outreach_templates_key_check" CHECK (key ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
	CONSTRAINT "outreach_templates_version_check" CHECK (version > 0),
	CONSTRAINT "outreach_templates_size_check" CHECK (length(subject) BETWEEN 1 AND 200 AND length(body) BETWEEN 1 AND 10000)
);
--> statement-breakpoint
CREATE TABLE "prospect_merges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_id" uuid NOT NULL,
	"to_id" uuid NOT NULL,
	"rule" text NOT NULL,
	"score" numeric(5, 4) NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prospect_merges_from_unique" UNIQUE("from_id"),
	CONSTRAINT "prospect_merges_rule_check" CHECK ("rule" IN ('exact_email', 'exact_linkedin', 'exact_npi', 'exact_orcid', 'exact_phone', 'fuzzy_score', 'manual')),
	CONSTRAINT "prospect_merges_distinct_check" CHECK (from_id <> to_id),
	CONSTRAINT "prospect_merges_score_check" CHECK (score >= 0 AND score <= 1)
);
--> statement-breakpoint
CREATE TABLE "prospect_review_pairs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"prospect_a" uuid NOT NULL,
	"prospect_b" uuid NOT NULL,
	"score" numeric(5, 4) NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prospect_review_pairs_pair_unique" UNIQUE("prospect_a","prospect_b"),
	CONSTRAINT "prospect_review_pairs_order_check" CHECK (prospect_a < prospect_b),
	CONSTRAINT "prospect_review_pairs_status_check" CHECK ("status" IN ('open', 'merged', 'dismissed')),
	CONSTRAINT "prospect_review_pairs_score_check" CHECK (score >= 0 AND score <= 1),
	CONSTRAINT "prospect_review_pairs_decided_check" CHECK ((status = 'open') = (decided_at IS NULL))
);
--> statement-breakpoint
CREATE TABLE "prospect_source_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source_id" uuid NOT NULL,
	"source_key" text NOT NULL,
	"raw" jsonb NOT NULL,
	"email_norm" "citext",
	"linkedin_slug" text,
	"npi" text,
	"orcid" text,
	"phone_e164" text,
	"full_name_norm" text,
	"employer_norm" text,
	"title" text,
	"domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"person_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prospect_source_records_source_key_unique" UNIQUE("source_id","source_key"),
	CONSTRAINT "prospect_source_records_raw_check" CHECK (jsonb_typeof("raw") = 'object'),
	CONSTRAINT "prospect_source_records_raw_size_check" CHECK (octet_length(raw::text) <= 20000 AND length(source_key) BETWEEN 1 AND 200),
	CONSTRAINT "prospect_source_records_npi_check" CHECK (npi IS NULL OR npi ~ '^[0-9]{10}$'),
	CONSTRAINT "prospect_source_records_orcid_check" CHECK (orcid IS NULL OR orcid ~ '^[0-9]{4}-[0-9]{4}-[0-9]{4}-[0-9]{3}[0-9X]$'),
	CONSTRAINT "prospect_source_records_phone_check" CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[0-9]{8,15}$'),
	CONSTRAINT "prospect_source_records_domains_check" CHECK (tags_are_normalized("domains"))
);
--> statement-breakpoint
CREATE TABLE "prospect_sources" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"label" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prospect_sources_kind_check" CHECK ("kind" IN ('conference_list', 'publication', 'referral', 'csv_upload', 'agent_run')),
	CONSTRAINT "prospect_sources_label_check" CHECK (length(btrim(label)) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE TABLE "prospects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"display_name" text NOT NULL,
	"primary_email" "citext",
	"headline" text,
	"domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"merged_into" uuid,
	"expert_user_id" uuid,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"converted_at" timestamp with time zone,
	"dedup_checked_at" timestamp with time zone,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prospects_status_check" CHECK ("status" IN ('new', 'contacted', 'replied', 'converted', 'do_not_contact')),
	CONSTRAINT "prospects_domains_check" CHECK (tags_are_normalized("domains")),
	CONSTRAINT "prospects_not_self_merged_check" CHECK (merged_into IS NULL OR merged_into <> id),
	CONSTRAINT "prospects_converted_check" CHECK ((status = 'converted') = (expert_user_id IS NOT NULL)
        AND (expert_user_id IS NULL) = (converted_at IS NULL)),
	CONSTRAINT "prospects_display_name_check" CHECK (length(display_name) BETWEEN 1 AND 200)
);
--> statement-breakpoint
ALTER TABLE "contact_suppressions" ADD CONSTRAINT "contact_suppressions_prospect_id_prospects_id_fk" FOREIGN KEY ("prospect_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_prospect_id_prospects_id_fk" FOREIGN KEY ("prospect_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outreach_enrollments" ADD CONSTRAINT "outreach_enrollments_template_fk" FOREIGN KEY ("template_key","template_version") REFERENCES "public"."outreach_templates"("key","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_merges" ADD CONSTRAINT "prospect_merges_from_id_prospects_id_fk" FOREIGN KEY ("from_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_merges" ADD CONSTRAINT "prospect_merges_to_id_prospects_id_fk" FOREIGN KEY ("to_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_merges" ADD CONSTRAINT "prospect_merges_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_review_pairs" ADD CONSTRAINT "prospect_review_pairs_prospect_a_prospects_id_fk" FOREIGN KEY ("prospect_a") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_review_pairs" ADD CONSTRAINT "prospect_review_pairs_prospect_b_prospects_id_fk" FOREIGN KEY ("prospect_b") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_review_pairs" ADD CONSTRAINT "prospect_review_pairs_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_source_records" ADD CONSTRAINT "prospect_source_records_source_id_prospect_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."prospect_sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_source_records" ADD CONSTRAINT "prospect_source_records_person_id_prospects_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospect_sources" ADD CONSTRAINT "prospect_sources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_merged_into_prospects_id_fk" FOREIGN KEY ("merged_into") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prospects" ADD CONSTRAINT "prospects_expert_user_id_users_id_fk" FOREIGN KEY ("expert_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contact_suppressions_email_unique" ON "contact_suppressions" USING btree ("email_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "contact_suppressions_prospect_unique" ON "contact_suppressions" USING btree ("prospect_id");--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_enrollments_token_unique" ON "outreach_enrollments" USING btree ("invite_token_hash");--> statement-breakpoint
CREATE INDEX "outreach_enrollments_template_idx" ON "outreach_enrollments" USING btree ("template_key","template_version");--> statement-breakpoint
CREATE INDEX "outreach_enrollments_created_by_idx" ON "outreach_enrollments" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "outreach_enrollments_created_at_idx" ON "outreach_enrollments" USING btree ("created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "prospect_merges_to_idx" ON "prospect_merges" USING btree ("to_id");--> statement-breakpoint
CREATE INDEX "prospect_merges_actor_idx" ON "prospect_merges" USING btree ("actor_user_id");--> statement-breakpoint
CREATE INDEX "prospect_review_pairs_b_idx" ON "prospect_review_pairs" USING btree ("prospect_b");--> statement-breakpoint
CREATE INDEX "prospect_review_pairs_decided_by_idx" ON "prospect_review_pairs" USING btree ("decided_by");--> statement-breakpoint
CREATE INDEX "prospect_review_pairs_open_idx" ON "prospect_review_pairs" USING btree ("created_at") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "prospect_source_records_person_idx" ON "prospect_source_records" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "prospect_source_records_email_idx" ON "prospect_source_records" USING btree ("email_norm");--> statement-breakpoint
CREATE INDEX "prospect_source_records_linkedin_idx" ON "prospect_source_records" USING btree ("linkedin_slug");--> statement-breakpoint
CREATE INDEX "prospect_source_records_npi_idx" ON "prospect_source_records" USING btree ("npi");--> statement-breakpoint
CREATE INDEX "prospect_source_records_orcid_idx" ON "prospect_source_records" USING btree ("orcid");--> statement-breakpoint
CREATE INDEX "prospect_source_records_phone_idx" ON "prospect_source_records" USING btree ("phone_e164");--> statement-breakpoint
CREATE INDEX "prospect_source_records_name_trgm_idx" ON "prospect_source_records" USING gin ("full_name_norm" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "prospect_sources_created_by_idx" ON "prospect_sources" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX "prospect_sources_created_at_idx" ON "prospect_sources" USING btree ("created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "prospects_expert_user_unique" ON "prospects" USING btree ("expert_user_id");--> statement-breakpoint
CREATE INDEX "prospects_merged_into_idx" ON "prospects" USING btree ("merged_into");--> statement-breakpoint
CREATE INDEX "prospects_status_idx" ON "prospects" USING btree ("status");--> statement-breakpoint
CREATE INDEX "prospects_primary_email_idx" ON "prospects" USING btree ("primary_email");--> statement-breakpoint
CREATE INDEX "prospects_dedup_pending_idx" ON "prospects" USING btree ("created_at") WHERE dedup_checked_at IS NULL AND merged_into IS NULL;
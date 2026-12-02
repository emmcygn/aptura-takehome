CREATE TABLE "intake_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"source_record_key" text NOT NULL,
	"schema_version" integer NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"stripped_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"candidate" jsonb,
	"held_payload" jsonb,
	"email_hashes" text[] DEFAULT '{}'::text[] NOT NULL,
	"prospect_id" uuid,
	"replay_count" integer DEFAULT 0 NOT NULL,
	"last_received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"imported_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "intake_records_source_key_unique" UNIQUE("source","source_record_key"),
	CONSTRAINT "intake_records_source_check" CHECK ("source" IN ('csv', 'agent_batch', 'webhook', 'referral_form', 'linkedin_export')),
	CONSTRAINT "intake_records_status_check" CHECK ("status" IN ('queued', 'imported', 'quarantined', 'rejected')),
	CONSTRAINT "intake_records_key_check" CHECK ("source_record_key" IS NULL OR "source_record_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "intake_records_schema_version_check" CHECK (schema_version BETWEEN 1 AND 1000),
	CONSTRAINT "intake_records_provenance_check" CHECK (jsonb_typeof("provenance") = 'object'),
	CONSTRAINT "intake_records_reasons_check" CHECK (jsonb_typeof(reasons) = 'array'),
	CONSTRAINT "intake_records_held_check" CHECK ((candidate IS NULL OR status = 'queued')
        AND (held_payload IS NULL OR status = 'quarantined')
        AND (status <> 'imported' OR prospect_id IS NOT NULL)),
	CONSTRAINT "intake_records_size_check" CHECK (octet_length(coalesce(candidate::text, '')) <= 32000
        AND octet_length(coalesce(held_payload::text, '')) <= 32000
        AND octet_length(provenance::text) <= 16000
        AND octet_length(reasons::text) <= 16000)
);
--> statement-breakpoint
CREATE TABLE "intake_source_links" (
	"source" text PRIMARY KEY NOT NULL,
	"prospect_source_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "intake_source_links_prospect_source_unique" UNIQUE("prospect_source_id"),
	CONSTRAINT "intake_source_links_source_check" CHECK ("source" IN ('csv', 'agent_batch', 'webhook', 'referral_form', 'linkedin_export'))
);
--> statement-breakpoint
ALTER TABLE "intake_records" ADD CONSTRAINT "intake_records_prospect_id_prospects_id_fk" FOREIGN KEY ("prospect_id") REFERENCES "public"."prospects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_source_links" ADD CONSTRAINT "intake_source_links_prospect_source_id_prospect_sources_id_fk" FOREIGN KEY ("prospect_source_id") REFERENCES "public"."prospect_sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "intake_records_prospect_idx" ON "intake_records" USING btree ("prospect_id");--> statement-breakpoint
CREATE INDEX "intake_records_status_idx" ON "intake_records" USING btree ("source","status","last_received_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "intake_records_email_hashes_idx" ON "intake_records" USING gin ("email_hashes");
CREATE TABLE "job_dedupe_keys" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_dedupe_keys_key_hash_check" CHECK ("key_hash" IS NULL OR "key_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "outbox_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"job_name" text NOT NULL,
	"payload" jsonb NOT NULL,
	"request_id" text,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_messages_job_name_check" CHECK ("job_name" ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
	CONSTRAINT "outbox_messages_payload_object_check" CHECK (jsonb_typeof("payload") = 'object'),
	CONSTRAINT "outbox_messages_payload_size_check" CHECK (octet_length(payload::text) <= 8192),
	CONSTRAINT "outbox_messages_attempts_check" CHECK (attempts >= 0)
);
--> statement-breakpoint
CREATE TABLE "processed_jobs" (
	"effect" text NOT NULL,
	"job_id" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_jobs_pk" PRIMARY KEY("job_id","effect")
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"hits" timestamp with time zone[] NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_limits_key_hash_check" CHECK ("key_hash" IS NULL OR "key_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "rate_limits_hits_check" CHECK (cardinality(hits) BETWEEN 1 AND 1000)
);
--> statement-breakpoint
CREATE TABLE "fake_provider_states" (
	"ref" text PRIMARY KEY NOT NULL,
	"expert_id" uuid NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fake_provider_states_value_object_check" CHECK (jsonb_typeof("value") = 'object')
);
--> statement-breakpoint
ALTER TABLE "fake_provider_states" ADD CONSTRAINT "fake_provider_states_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_dedupe_keys_expires_at_idx" ON "job_dedupe_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "outbox_messages_due_idx" ON "outbox_messages" USING btree ("next_attempt_at","id") WHERE sent_at IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_messages_sent_at_idx" ON "outbox_messages" USING btree ("sent_at") WHERE sent_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "processed_jobs_processed_at_idx" ON "processed_jobs" USING btree ("processed_at");--> statement-breakpoint
CREATE INDEX "rate_limits_expires_at_idx" ON "rate_limits" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "fake_provider_states_expert_id_idx" ON "fake_provider_states" USING btree ("expert_id");--> statement-breakpoint
CREATE INDEX "fake_provider_states_created_at_idx" ON "fake_provider_states" USING btree ("created_at");
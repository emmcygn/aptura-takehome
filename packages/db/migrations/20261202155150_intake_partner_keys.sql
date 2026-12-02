CREATE TABLE "intake_partner_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"source" text NOT NULL,
	"name" text NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"encryption_key_fingerprint" text NOT NULL,
	"secret_hint" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"request_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "intake_partner_keys_key_id_unique" UNIQUE("key_id"),
	CONSTRAINT "intake_partner_keys_source_check" CHECK ("source" IN ('csv', 'agent_batch', 'webhook', 'referral_form', 'linkedin_export')),
	CONSTRAINT "intake_partner_keys_key_id_check" CHECK (key_id ~ '^ik_[0-9a-f]{24}$'),
	CONSTRAINT "intake_partner_keys_name_check" CHECK (char_length(name) BETWEEN 1 AND 80),
	CONSTRAINT "intake_partner_keys_hint_check" CHECK (secret_hint ~ '^[A-Za-z0-9_-]{4}$'),
	CONSTRAINT "intake_partner_keys_fingerprint_check" CHECK (encryption_key_fingerprint ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "intake_partner_keys_ciphertext_check" CHECK (octet_length(secret_ciphertext) <= 512),
	CONSTRAINT "intake_partner_keys_request_count_check" CHECK (request_count >= 0),
	CONSTRAINT "intake_partner_keys_expiry_check" CHECK (expires_at IS NULL OR expires_at > created_at)
);
--> statement-breakpoint
CREATE INDEX "intake_partner_keys_source_idx" ON "intake_partner_keys" USING btree ("source","created_at" DESC NULLS FIRST);
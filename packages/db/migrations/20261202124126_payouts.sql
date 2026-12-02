CREATE TABLE "expert_invoice_counters" (
	"year" smallint PRIMARY KEY NOT NULL,
	"last_seq" integer NOT NULL,
	CONSTRAINT "expert_invoice_counters_year_check" CHECK (year BETWEEN 2000 AND 9999),
	CONSTRAINT "expert_invoice_counters_seq_check" CHECK (last_seq > 0)
);
--> statement-breakpoint
CREATE TABLE "expert_invoices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"year" smallint NOT NULL,
	"seq" integer NOT NULL,
	"expert_user_id" uuid NOT NULL,
	"assignment_id" uuid NOT NULL,
	"work_ref" text NOT NULL,
	"line_items" jsonb NOT NULL,
	"total_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"self_billing" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"created_by" uuid NOT NULL,
	CONSTRAINT "expert_invoices_number_unique" UNIQUE("number"),
	CONSTRAINT "expert_invoices_year_seq_unique" UNIQUE("year","seq"),
	CONSTRAINT "expert_invoices_work_unique" UNIQUE("assignment_id","work_ref"),
	CONSTRAINT "expert_invoices_status_check" CHECK ("status" IN ('issued', 'paid', 'void')),
	CONSTRAINT "expert_invoices_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "expert_invoices_total_check" CHECK (total_minor > 0),
	CONSTRAINT "expert_invoices_self_billing_check" CHECK (self_billing),
	CONSTRAINT "expert_invoices_work_ref_check" CHECK ("work_ref" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "expert_invoices_number_check" CHECK (number = 'APT-SB-' || year::text || '-' || lpad(seq::text, 4, '0')),
	CONSTRAINT "expert_invoices_seq_check" CHECK (seq > 0),
	CONSTRAINT "expert_invoices_lines_check" CHECK (jsonb_typeof(line_items) = 'array' AND jsonb_array_length(line_items) BETWEEN 1 AND 20),
	CONSTRAINT "expert_invoices_paid_check" CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "fake_payout_records" (
	"ref" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"expert_user_id" uuid NOT NULL,
	"idempotency_key" text,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fake_payout_records_kind_check" CHECK ("kind" IN ('recipient', 'account', 'invoice', 'payment')),
	CONSTRAINT "fake_payout_records_ref_check" CHECK (ref ~ '^fake-(rcp|acc|inv|pmt)-[0-9a-f-]{36}$'),
	CONSTRAINT "fake_payout_records_value_check" CHECK (jsonb_typeof("value") = 'object'),
	CONSTRAINT "fake_payout_records_key_check" CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 200)
);
--> statement-breakpoint
CREATE TABLE "payout_profiles" (
	"expert_user_id" uuid PRIMARY KEY NOT NULL,
	"provider" text DEFAULT 'fake' NOT NULL,
	"provider_recipient_ref" text,
	"status" text DEFAULT 'not_started' NOT NULL,
	"country" char(2),
	"currency" char(3),
	"account_last2" char(2),
	"attention_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_profiles_provider_check" CHECK ("provider" IN ('fake', 'trolley', 'stripe_connect')),
	CONSTRAINT "payout_profiles_status_check" CHECK ("status" IN ('not_started', 'pending', 'ready', 'needs_attention')),
	CONSTRAINT "payout_profiles_country_check" CHECK ("country" IS NULL OR "country" ~ '^[A-Z]{2}$'),
	CONSTRAINT "payout_profiles_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payout_profiles_last2_check" CHECK (account_last2 IS NULL OR account_last2 ~ '^[0-9]{2}$'),
	CONSTRAINT "payout_profiles_recipient_ref_check" CHECK (provider_recipient_ref IS NULL OR provider_recipient_ref ~ '^[A-Za-z0-9_-]{3,80}$'),
	CONSTRAINT "payout_profiles_ready_check" CHECK (status NOT IN ('ready', 'needs_attention') OR (provider_recipient_ref IS NOT NULL AND country IS NOT NULL AND currency IS NOT NULL AND account_last2 IS NOT NULL)),
	CONSTRAINT "payout_profiles_attention_check" CHECK ((status = 'needs_attention') = (attention_code IS NOT NULL)),
	CONSTRAINT "payout_profiles_attention_code_check" CHECK (attention_code IS NULL OR "attention_code" ~ '^[a-z][a-z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"invoice_id" uuid NOT NULL,
	"expert_user_id" uuid NOT NULL,
	"provider" text DEFAULT 'fake' NOT NULL,
	"provider_invoice_ref" text,
	"provider_payment_ref" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt" smallint DEFAULT 1 NOT NULL,
	"failure_code" text,
	"amount_minor" integer NOT NULL,
	"currency" char(3) NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "payouts_invoice_unique" UNIQUE("invoice_id"),
	CONSTRAINT "payouts_status_check" CHECK ("status" IN ('queued', 'processing', 'paid', 'returned', 'failed')),
	CONSTRAINT "payouts_provider_check" CHECK ("provider" IN ('fake', 'trolley', 'stripe_connect')),
	CONSTRAINT "payouts_currency_check" CHECK ("currency" IS NULL OR "currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payouts_amount_check" CHECK (amount_minor > 0),
	CONSTRAINT "payouts_attempt_check" CHECK (attempt BETWEEN 1 AND 20),
	CONSTRAINT "payouts_paid_check" CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
	CONSTRAINT "payouts_failure_check" CHECK ((status IN ('returned', 'failed')) = (failure_code IS NOT NULL)),
	CONSTRAINT "payouts_failure_code_check" CHECK (failure_code IS NULL OR "failure_code" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "payouts_payment_ref_check" CHECK (status IN ('queued', 'failed') OR provider_payment_ref IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "expert_invoices" ADD CONSTRAINT "expert_invoices_expert_user_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_user_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_invoices" ADD CONSTRAINT "expert_invoices_assignment_id_project_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."project_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_invoices" ADD CONSTRAINT "expert_invoices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fake_payout_records" ADD CONSTRAINT "fake_payout_records_expert_user_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_user_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_profiles" ADD CONSTRAINT "payout_profiles_expert_user_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_user_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_invoice_id_expert_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."expert_invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_expert_user_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_user_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "expert_invoices_expert_idx" ON "expert_invoices" USING btree ("expert_user_id","issued_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "expert_invoices_created_by_idx" ON "expert_invoices" USING btree ("created_by");--> statement-breakpoint
CREATE UNIQUE INDEX "fake_payout_records_key_unique" ON "fake_payout_records" USING btree ("idempotency_key") WHERE idempotency_key IS NOT NULL;--> statement-breakpoint
CREATE INDEX "fake_payout_records_expert_idx" ON "fake_payout_records" USING btree ("expert_user_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "payout_profiles_recipient_unique" ON "payout_profiles" USING btree ("provider","provider_recipient_ref") WHERE provider_recipient_ref IS NOT NULL;--> statement-breakpoint
CREATE INDEX "payouts_expert_idx" ON "payouts" USING btree ("expert_user_id","requested_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "payouts_open_idx" ON "payouts" USING btree ("status","status_changed_at") WHERE status IN ('queued', 'processing');
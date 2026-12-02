CREATE TABLE "expert_availability" (
	"expert_id" uuid PRIMARY KEY NOT NULL,
	"available_from" date,
	"available_until" date,
	"unavailable" boolean DEFAULT false NOT NULL,
	"returns_on" date,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expert_availability_window_check" CHECK (available_from IS NULL OR available_until IS NULL OR available_until >= available_from),
	CONSTRAINT "expert_availability_returns_on_check" CHECK (returns_on IS NULL OR unavailable)
);
--> statement-breakpoint
CREATE TABLE "expert_contact_preferences" (
	"expert_id" uuid PRIMARY KEY NOT NULL,
	"channels" text[] DEFAULT '{email}'::text[] NOT NULL,
	"frequency" text DEFAULT 'any' NOT NULL,
	"topics" text[] DEFAULT '{new_projects,bring_back,reminders}'::text[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expert_contact_preferences_channels_check" CHECK (channels <@ ARRAY['email','sms','whatsapp','slack']::text[]),
	CONSTRAINT "expert_contact_preferences_frequency_check" CHECK ("frequency" IN ('any', 'weekly_digest', 'matching_only')),
	CONSTRAINT "expert_contact_preferences_topics_check" CHECK (topics <@ ARRAY['new_projects','bring_back','reminders']::text[])
);
--> statement-breakpoint
ALTER TABLE "expert_availability" ADD CONSTRAINT "expert_availability_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_contact_preferences" ADD CONSTRAINT "expert_contact_preferences_expert_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE TRIGGER expert_availability_set_updated_at BEFORE UPDATE ON public.expert_availability
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();--> statement-breakpoint
CREATE TRIGGER expert_contact_preferences_set_updated_at BEFORE UPDATE ON public.expert_contact_preferences
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

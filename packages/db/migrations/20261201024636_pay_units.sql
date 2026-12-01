-- Keep the backfill and constraints atomic during the pay-unit maintenance window.
ALTER TABLE public.jobs ADD COLUMN rate_unit text;
--> statement-breakpoint
-- Only suspend the timestamp trigger. ADD COLUMN holds ACCESS EXCLUSIVE until
-- commit, so another session cannot write jobs while the trigger is disabled.
ALTER TABLE public.jobs DISABLE TRIGGER jobs_set_updated_at;
--> statement-breakpoint
UPDATE public.jobs
SET rate_unit = 'hour'
WHERE rate_min_minor IS NOT NULL OR rate_max_minor IS NOT NULL;
--> statement-breakpoint
ALTER TABLE public.jobs ENABLE TRIGGER jobs_set_updated_at;
--> statement-breakpoint
ALTER TABLE public.jobs
  ADD CONSTRAINT jobs_rate_unit_check CHECK (rate_unit IN ('hour', 'task', 'case')) NOT VALID,
  ADD CONSTRAINT jobs_rate_unit_pair_check
    CHECK ((rate_min_minor IS NOT NULL OR rate_max_minor IS NOT NULL) = (rate_unit IS NOT NULL)) NOT VALID;
--> statement-breakpoint
ALTER TABLE public.jobs
  VALIDATE CONSTRAINT jobs_rate_unit_check,
  VALIDATE CONSTRAINT jobs_rate_unit_pair_check;
--> statement-breakpoint
ALTER TABLE public.offers DROP CONSTRAINT offers_rate_unit_check;
--> statement-breakpoint
ALTER TABLE public.offers ADD CONSTRAINT offers_rate_unit_check
  CHECK (rate_unit IN ('hour', 'day', 'task', 'case', 'fixed')) NOT VALID;
--> statement-breakpoint
ALTER TABLE public.offers VALIDATE CONSTRAINT offers_rate_unit_check;

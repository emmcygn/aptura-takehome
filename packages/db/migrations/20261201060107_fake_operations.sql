CREATE TABLE "fake_operations" (
	"ref" text PRIMARY KEY NOT NULL,
	CONSTRAINT "fake_operations_ref_check" CHECK ("fake_operations"."ref" ~ '^fake-(idv|env)-[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
);
--> statement-breakpoint
ALTER TABLE "fake_pdf_artifacts" ALTER COLUMN "next_cleanup_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "fake_pdf_artifacts" ADD COLUMN "cleanup_ref" text;--> statement-breakpoint
ALTER TABLE "fake_pdf_artifacts" ADD COLUMN "cleanup_token" uuid;--> statement-breakpoint
ALTER TABLE "fake_pdf_artifacts" ADD COLUMN "cleanup_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "fake_pdf_artifacts_cleanup_ref_idx" ON "fake_pdf_artifacts" USING btree ("cleanup_ref") WHERE cleanup_ref IS NOT NULL;
--> statement-breakpoint
-- BEGIN HAND-WRITTEN SQL
-- Legacy fake references used random UUIDs. Reserve them without copying any state or owner.
INSERT INTO public.fake_operations (ref)
SELECT ref
FROM public.fake_provider_states
WHERE ref ~ '^fake-(idv|env)-[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
ON CONFLICT DO NOTHING;
-- END HAND-WRITTEN SQL

-- A linked file must belong to the same expert (step 3 of 4: validate).
-- VALIDATE allows reads and writes while it checks existing rows. If a row
-- breaks the key it fails with 23503 naming the key, and the old keys stay.
ALTER TABLE public."expert_profiles" VALIDATE CONSTRAINT "expert_profiles_cv_file_fk";
--> statement-breakpoint
ALTER TABLE public."contracts" VALIDATE CONSTRAINT "contracts_signed_file_fk";
--> statement-breakpoint
ALTER TABLE public."expert_profiles" DROP CONSTRAINT "expert_profiles_cv_file_id_files_id_fk";
--> statement-breakpoint
ALTER TABLE public."contracts" DROP CONSTRAINT "contracts_signed_file_id_files_id_fk";

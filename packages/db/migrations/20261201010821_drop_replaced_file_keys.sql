-- aptura:no-transaction
-- A linked file must belong to the same expert (step 4 of 4: clean up).
-- The composite indexes from step 1 lead with the same column and replace these.
DROP INDEX CONCURRENTLY IF EXISTS public."expert_profiles_cv_file_id_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS public."contracts_signed_file_id_idx";

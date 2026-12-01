-- aptura:no-transaction
-- A linked file must belong to the same expert (step 1 of 4: indexes).
-- drizzle-kit generated this change as one blocking file. It is split so that
-- no step holds a lock while it reads a table:
--   1. this file: build the indexes without blocking writes;
--   2. file_owner_keys: add the keys NOT VALID (new rows are checked at once);
--   3. validate_file_owner_keys: check the existing rows, drop the old keys;
--   4. drop_replaced_file_keys: drop the indexes of the old keys.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "files_id_owner_unique" ON public."files" USING btree ("id","owner_user_id");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "expert_profiles_cv_file_idx" ON public."expert_profiles" USING btree ("cv_file_id","user_id") WHERE cv_file_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "contracts_signed_file_idx" ON public."contracts" USING btree ("signed_file_id","expert_id") WHERE signed_file_id IS NOT NULL;

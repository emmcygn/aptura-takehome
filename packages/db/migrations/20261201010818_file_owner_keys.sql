-- A linked file must belong to the same expert (step 2 of 4: keys).
-- NOT VALID skips the scan of existing rows, so the locks are brief. The old
-- keys stay until step 3 has checked those rows.
ALTER TABLE public."files" ADD CONSTRAINT "files_id_owner_unique" UNIQUE USING INDEX "files_id_owner_unique";
--> statement-breakpoint
-- The column list matters: a plain SET NULL would also null user_id, the
-- primary key, and make the file undeletable.
ALTER TABLE public."expert_profiles" ADD CONSTRAINT "expert_profiles_cv_file_fk" FOREIGN KEY ("cv_file_id","user_id") REFERENCES public."files"("id","owner_user_id") ON DELETE SET NULL ("cv_file_id") ON UPDATE NO ACTION NOT VALID;
--> statement-breakpoint
ALTER TABLE public."contracts" ADD CONSTRAINT "contracts_signed_file_fk" FOREIGN KEY ("signed_file_id","expert_id") REFERENCES public."files"("id","owner_user_id") ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;

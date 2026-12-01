-- A linked file must belong to the same expert (step 2 of 4: keys).
-- Block writers before the ownership scan and keep the locks through commit.
-- The unique constraint will need ACCESS EXCLUSIVE on files, so take it at
-- full strength here. The runner commits this file and its journal row together.
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
LOCK TABLE public.expert_profiles, public.contracts IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
LOCK TABLE public.files IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
  bad_contract uuid;
  bad_profile uuid;
BEGIN
  SELECT c.id INTO bad_contract
  FROM public.contracts c JOIN public.files f ON f.id = c.signed_file_id
  WHERE f.owner_user_id <> c.expert_id
  LIMIT 1;

  SELECT p.user_id INTO bad_profile
  FROM public.expert_profiles p JOIN public.files f ON f.id = p.cv_file_id
  WHERE f.owner_user_id <> p.user_id
  LIMIT 1;

  IF bad_contract IS NOT NULL OR bad_profile IS NOT NULL THEN
    RAISE EXCEPTION 'files must belong to the linked expert (contracts.signed_file_id, example contract: %; expert_profiles.cv_file_id, example profile: %)',
                    bad_contract, bad_profile
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'file_owner_keys_existing_rows',
            HINT = 'Reconcile the listed links and retry. See the file ownership upgrade in docs/data-model.md.';
  END IF;
END
$$;
--> statement-breakpoint
ALTER TABLE public."files" ADD CONSTRAINT "files_id_owner_unique" UNIQUE USING INDEX "files_id_owner_unique";
--> statement-breakpoint
-- The column list matters: a plain SET NULL would also null user_id, the
-- primary key, and make the file undeletable.
ALTER TABLE public."expert_profiles" ADD CONSTRAINT "expert_profiles_cv_file_fk" FOREIGN KEY ("cv_file_id","user_id") REFERENCES public."files"("id","owner_user_id") ON DELETE SET NULL ("cv_file_id") ON UPDATE NO ACTION NOT VALID;
--> statement-breakpoint
ALTER TABLE public."contracts" ADD CONSTRAINT "contracts_signed_file_fk" FOREIGN KEY ("signed_file_id","expert_id") REFERENCES public."files"("id","owner_user_id") ON DELETE RESTRICT ON UPDATE NO ACTION NOT VALID;

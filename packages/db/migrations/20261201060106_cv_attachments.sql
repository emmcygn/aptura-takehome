CREATE TABLE "upload_objects" (
	"storage_key" text PRIMARY KEY NOT NULL,
	"file_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"next_cleanup_at" timestamp with time zone,
	"write_started_at" timestamp with time zone,
	"write_settled_at" timestamp with time zone,
	"cleanup_attempts" integer DEFAULT 0 NOT NULL,
	"cleanup_token" uuid,
	CONSTRAINT "upload_objects_kind_check" CHECK ("kind" IN ('staging', 'legacy_staging', 'candidate'))
);
--> statement-breakpoint
CREATE TABLE "expert_cv_attachments" (
	"expert_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"first_attached_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expert_cv_attachments_expert_id_file_id_pk" PRIMARY KEY("expert_id","file_id")
);
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "cv_file_id" uuid;--> statement-breakpoint
ALTER TABLE "upload_objects" ADD CONSTRAINT "upload_objects_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_cv_attachments" ADD CONSTRAINT "expert_cv_attachments_expert_id_expert_profiles_user_id_fk" FOREIGN KEY ("expert_id") REFERENCES "public"."expert_profiles"("user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expert_cv_attachments" ADD CONSTRAINT "expert_cv_attachments_file_owner_fk" FOREIGN KEY ("file_id","expert_id") REFERENCES "public"."files"("id","owner_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "upload_objects_file_idx" ON "upload_objects" USING btree ("file_id");--> statement-breakpoint
CREATE INDEX "upload_objects_due_idx" ON "upload_objects" USING btree ("next_cleanup_at","storage_key") WHERE next_cleanup_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "expert_cv_attachments_file_idx" ON "expert_cv_attachments" USING btree ("file_id","expert_id");--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_cv_file_owner_fk" FOREIGN KEY ("cv_file_id","expert_id") REFERENCES "public"."files"("id","owner_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "applications_cv_file_idx" ON "applications" USING btree ("cv_file_id","expert_id") WHERE cv_file_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_checked_upload_check" CHECK (checked_at IS NULL OR
      (uploaded_at IS NOT NULL AND kind IN ('cv', 'document') AND size_bytes > 0));
--> statement-breakpoint
-- BEGIN HAND-WRITTEN CV ATTACHMENTS SQL (carry forward when regenerating).
-- Old file metadata is not a byte check. Recover only keys that the old
-- requestUpload route could actually have signed, without backdating expiry.
INSERT INTO public.upload_objects (storage_key, file_id, kind, next_cleanup_at)
SELECT storage_key, id, 'legacy_staging',
  CASE WHEN uploaded_at IS NULL OR deleted_at IS NOT NULL THEN clock_timestamp() END
FROM public.files AS f
WHERE f.kind IN ('cv', 'document', 'video')
  AND f.storage_key = f.kind || '/' || f.owner_user_id || '/' || f.id;
--> statement-breakpoint

CREATE FUNCTION public.guard_cv_attachment_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'CV attachment history is append-only'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'expert_cv_attachments_append_only';
  END IF;
  -- Application writers take this lock before the profile and file. Fail
  -- immediately if a direct writer attempts to take it out of order.
  PERFORM 1 FROM public.users AS u WHERE u.id = NEW.expert_id
    AND u.status = 'active' AND u.anonymized_at IS NULL FOR UPDATE NOWAIT;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CV attachment account is unavailable'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'expert_cv_attachment_unavailable';
  END IF;
  PERFORM 1 FROM public.files AS f WHERE f.id = NEW.file_id AND f.owner_user_id = NEW.expert_id
    AND f.kind = 'cv' AND f.checked_at IS NOT NULL AND f.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CV attachment file is unavailable'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'expert_cv_attachment_unavailable';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER expert_cv_attachments_guard BEFORE INSERT OR UPDATE OR DELETE
ON public.expert_cv_attachments FOR EACH ROW EXECUTE FUNCTION public.guard_cv_attachment_history();
--> statement-breakpoint
CREATE TRIGGER expert_cv_attachments_no_truncate BEFORE TRUNCATE
ON public.expert_cv_attachments FOR EACH STATEMENT EXECUTE FUNCTION public.guard_cv_attachment_history();
--> statement-breakpoint
ALTER TABLE public.expert_cv_attachments ENABLE ALWAYS TRIGGER expert_cv_attachments_guard;
--> statement-breakpoint
ALTER TABLE public.expert_cv_attachments ENABLE ALWAYS TRIGGER expert_cv_attachments_no_truncate;
--> statement-breakpoint

CREATE FUNCTION public.capture_application_cv() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  seed_cv uuid := NEW.cv_file_id;
  erased_at timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.submitted_at IS NOT NULL THEN
    IF NEW.cv_file_id IS DISTINCT FROM OLD.cv_file_id
        OR (OLD.cv_file_id IS NOT NULL AND NEW.expert_id IS DISTINCT FROM OLD.expert_id)
        OR NEW.submitted_at IS NULL THEN
      RAISE EXCEPTION 'The submitted application CV cannot change'
        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'applications_cv_link_immutable';
    END IF;
    RETURN NEW;
  END IF;

  NEW.cv_file_id := NULL;
  IF NEW.submitted_at IS NULL THEN RETURN NEW; END IF;

  -- Submitters prelock this user before any child row. NOWAIT also prevents
  -- an out-of-order direct writer from deadlocking with erasure.
  BEGIN
    SELECT u.anonymized_at INTO erased_at
      FROM public.users AS u WHERE u.id = NEW.expert_id FOR NO KEY UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'Application CV selection is busy'
      USING ERRCODE = 'lock_not_available', CONSTRAINT = 'applications_cv_user_busy';
  END;
  IF NOT FOUND OR erased_at IS NOT NULL THEN
    -- Existing history may acquire a submission timestamp after erasure.
    -- Leave its CV empty and let the personal-data guard check the other fields.
    IF FOUND AND TG_OP = 'UPDATE' AND OLD.expert_id = NEW.expert_id AND seed_cv IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Application account is unavailable'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'expert_personal_data_erased';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'CV selection requires READ COMMITTED'
      USING ERRCODE = 'invalid_transaction_state', CONSTRAINT = 'applications_cv_read_committed';
  END IF;
  SELECT f.id INTO NEW.cv_file_id
    FROM public.expert_profiles AS p JOIN public.files AS f
      ON f.id = p.cv_file_id AND f.owner_user_id = p.user_id
    WHERE p.user_id = NEW.expert_id AND f.kind = 'cv' AND f.deleted_at IS NULL
      AND (f.checked_at IS NOT NULL OR (
        f.id = seed_cv AND f.storage_key ~ '^cv/demo/reset-[0-9]+[.]txt$'
      ))
    FOR SHARE OF f;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER applications_capture_cv BEFORE INSERT OR UPDATE OF submitted_at, cv_file_id, expert_id
ON public.applications FOR EACH ROW EXECUTE FUNCTION public.capture_application_cv();
--> statement-breakpoint
ALTER TABLE public.applications ENABLE ALWAYS TRIGGER applications_capture_cv;
--> statement-breakpoint

CREATE FUNCTION public.guard_checked_upload_copy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.owner_user_id, NEW.kind, NEW.storage_key, NEW.content_type,
      NEW.size_bytes, NEW.uploaded_at, NEW.checked_at) IS DISTINCT FROM
     (OLD.id, OLD.owner_user_id, OLD.kind, OLD.storage_key, OLD.content_type,
      OLD.size_bytes, OLD.uploaded_at, OLD.checked_at) THEN
    RAISE EXCEPTION 'The checked copy cannot change'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_checked_copy_immutable';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER files_guard_checked_copy BEFORE UPDATE ON public.files FOR EACH ROW
WHEN (OLD.checked_at IS NOT NULL) EXECUTE FUNCTION public.guard_checked_upload_copy();
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_guard_checked_copy;
--> statement-breakpoint

CREATE FUNCTION public.queue_retired_upload_copy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.upload_objects SET next_cleanup_at = clock_timestamp()
    WHERE storage_key = NEW.storage_key AND file_id = NEW.id AND kind IN ('candidate', 'legacy_staging');
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER files_queue_retired_upload_copy AFTER UPDATE OF deleted_at ON public.files FOR EACH ROW
WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION public.queue_retired_upload_copy();
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_queue_retired_upload_copy;
--> statement-breakpoint

CREATE FUNCTION public.guard_upload_object_reservation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.storage_key, NEW.file_id, NEW.kind) IS NOT DISTINCT FROM
       (OLD.storage_key, OLD.file_id, OLD.kind)
       AND (OLD.cleanup_token IS NULL OR NEW.cleanup_token IS NOT NULL)
       AND (OLD.write_started_at IS NULL OR NEW.write_started_at IS NOT DISTINCT FROM OLD.write_started_at)
       AND (OLD.write_settled_at IS NULL OR NEW.write_settled_at IS NOT DISTINCT FROM OLD.write_settled_at)
       AND (NEW.write_settled_at IS NULL OR NEW.write_started_at IS NOT NULL)
       AND NEW.cleanup_attempts >= OLD.cleanup_attempts THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Upload storage keys and fences are permanent'
    USING ERRCODE = 'restrict_violation', CONSTRAINT = 'upload_object_reservation_immutable';
END
$$;
--> statement-breakpoint
CREATE TRIGGER upload_objects_guard BEFORE UPDATE OR DELETE ON public.upload_objects
FOR EACH ROW EXECUTE FUNCTION public.guard_upload_object_reservation();
--> statement-breakpoint
CREATE TRIGGER upload_objects_no_truncate BEFORE TRUNCATE ON public.upload_objects
FOR EACH STATEMENT EXECUTE FUNCTION public.guard_upload_object_reservation();
--> statement-breakpoint
ALTER TABLE public.upload_objects ENABLE ALWAYS TRIGGER upload_objects_guard;
--> statement-breakpoint
ALTER TABLE public.upload_objects ENABLE ALWAYS TRIGGER upload_objects_no_truncate;
--> statement-breakpoint
-- Lifecycle expiry is unconditional for staging/. Keep that namespace out of
-- checked files and legal holds, including for direct database writers.
CREATE FUNCTION public.guard_client_staging_key() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.kind NOT IN ('cv', 'document', 'video')
      OR NEW.storage_key <> 'staging/' || NEW.kind || '/' || NEW.owner_user_id || '/' || NEW.id
      OR NEW.uploaded_at IS NOT NULL OR NEW.checked_at IS NOT NULL THEN
    RAISE EXCEPTION 'staging keys are reserved for pending uploads'
      USING ERRCODE = 'restrict_violation', CONSTRAINT = 'files_staging_key_reserved';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER files_guard_client_staging_key
BEFORE INSERT OR UPDATE OF storage_key, owner_user_id, id, kind, uploaded_at, checked_at
ON public.files FOR EACH ROW WHEN (NEW.storage_key LIKE 'staging/%')
EXECUTE FUNCTION public.guard_client_staging_key();
--> statement-breakpoint
ALTER TABLE public.files ENABLE ALWAYS TRIGGER files_guard_client_staging_key;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.require_available_contract_pdf() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  deleted timestamptz;
  object_key text;
BEGIN
  IF NEW.signed_file_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.signed_file_id, NEW.expert_id, NEW.signed_at)
       IS NOT DISTINCT FROM (OLD.signed_file_id, OLD.expert_id, OLD.signed_at)
     AND NOT (NEW.status = 'signed' AND NEW.status <> OLD.status)
  THEN
    RETURN NEW;
  END IF;

  SELECT deleted_at, storage_key INTO deleted, object_key
  FROM public.files WHERE id = NEW.signed_file_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contract evidence must use an existing file'
      USING ERRCODE = 'foreign_key_violation',
            CONSTRAINT = 'contracts_signed_file_fk', TABLE = 'contracts';
  END IF;
  IF deleted IS NOT NULL OR object_key LIKE 'staging/%' THEN
    RAISE EXCEPTION 'contract evidence must use an available final file'
      USING ERRCODE = 'restrict_violation',
            CONSTRAINT = 'contracts_signed_file_available', TABLE = 'contracts';
  END IF;
  RETURN NEW;
END
$$;
-- END HAND-WRITTEN CV ATTACHMENTS SQL.

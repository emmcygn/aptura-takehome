-- Quality rubric versions: once a version has scored anything, its content
-- can't change. Scoring locks the version in the same statement, and a locked
-- version refuses content edits and deletes. Ops makes a new version instead.
CREATE TRIGGER quality_rubric_versions_set_updated_at
BEFORE UPDATE ON public.quality_rubric_versions
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE FUNCTION public.refuse_locked_rubric_version_change() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.locked_at IS NOT NULL THEN
      RAISE EXCEPTION 'a rubric version that has scored work cannot be deleted'
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'quality_rubric_versions_locked',
              TABLE = 'quality_rubric_versions';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.locked_at IS NOT NULL AND (
    NEW.content IS DISTINCT FROM OLD.content
    OR NEW.rubric_id IS DISTINCT FROM OLD.rubric_id
    OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.locked_at IS DISTINCT FROM OLD.locked_at
  ) THEN
    RAISE EXCEPTION 'a rubric version that has scored work cannot change; make a new version'
      USING ERRCODE = 'check_violation',
            CONSTRAINT = 'quality_rubric_versions_locked',
            TABLE = 'quality_rubric_versions';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER quality_rubric_versions_locked
BEFORE UPDATE OR DELETE ON public.quality_rubric_versions
FOR EACH ROW EXECUTE FUNCTION public.refuse_locked_rubric_version_change();
--> statement-breakpoint
ALTER TABLE public.quality_rubric_versions ENABLE ALWAYS TRIGGER quality_rubric_versions_locked;
--> statement-breakpoint
CREATE FUNCTION public.lock_scored_rubric_version() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE public.quality_rubric_versions
  SET locked_at = pg_catalog.now()
  WHERE id = NEW.rubric_version_id AND locked_at IS NULL;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER quality_rubric_scores_lock_version
AFTER INSERT ON public.quality_rubric_scores
FOR EACH ROW EXECUTE FUNCTION public.lock_scored_rubric_version();
--> statement-breakpoint
ALTER TABLE public.quality_rubric_scores ENABLE ALWAYS TRIGGER quality_rubric_scores_lock_version;

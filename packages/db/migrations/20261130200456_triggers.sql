-- Triggers. Hand-written: drizzle-kit does not model triggers.
-- Each one enforces a rule that must hold for every writer, including raw SQL.

SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- 1. updated_at is always the time of the last change.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint

DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT table_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'updated_at'
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      target.table_name || '_set_updated_at',
      target.table_name
    );
  END LOOP;
END
$$;
--> statement-breakpoint

-- 2. Every expert user has exactly one profile, from the moment they exist.
CREATE FUNCTION create_expert_profile() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO expert_profiles (user_id) VALUES (NEW.id);
  RETURN NULL;
END
$$;
--> statement-breakpoint

CREATE TRIGGER users_create_expert_profile
AFTER INSERT ON users
FOR EACH ROW
WHEN (NEW.role = 'expert')
EXECUTE FUNCTION create_expert_profile();
--> statement-breakpoint

-- 3. events is append-only.
CREATE FUNCTION forbid_events_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'restrict_violation',
          HINT = 'Record a new event instead of changing history.';
END
$$;
--> statement-breakpoint

CREATE TRIGGER events_append_only
BEFORE UPDATE OR DELETE ON events
FOR EACH ROW
EXECUTE FUNCTION forbid_events_change();
--> statement-breakpoint

CREATE TRIGGER events_no_truncate
BEFORE TRUNCATE ON events
FOR EACH STATEMENT
EXECUTE FUNCTION forbid_events_change();
--> statement-breakpoint

-- 4. A published assessment version or contract template version never
--    changes: graded attempts and signed contracts point at it.
CREATE FUNCTION forbid_change_after_publish() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% row % is published and can no longer be changed', TG_TABLE_NAME, OLD.id
    USING ERRCODE = 'restrict_violation',
          HINT = 'Create a new version instead.';
END
$$;
--> statement-breakpoint

CREATE TRIGGER assessment_versions_immutable_once_published
BEFORE UPDATE ON assessment_versions
FOR EACH ROW
WHEN (OLD.published_at IS NOT NULL)
EXECUTE FUNCTION forbid_change_after_publish();
--> statement-breakpoint

CREATE TRIGGER contract_template_versions_immutable_once_published
BEFORE UPDATE ON contract_template_versions
FOR EACH ROW
WHEN (OLD.published_at IS NOT NULL)
EXECUTE FUNCTION forbid_change_after_publish();

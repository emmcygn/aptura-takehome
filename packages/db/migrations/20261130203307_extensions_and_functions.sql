-- Extensions and the functions that table definitions depend on.
-- Hand-written: drizzle-kit does not model extensions or functions.
-- The migration runner sets lock_timeout; do not set it here.

-- `vector` is not a trusted extension: creating it needs a superuser. Locally
-- docker/postgres/init.sql and the superuser role cover it; on RDS run it once
-- per database as a member of rds_superuser. IF NOT EXISTS makes these no-ops
-- afterwards, so the migration role itself needs no special rights.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint

-- hnsw.iterative_scan (filtered vector search) arrived in pgvector 0.8.0.
DO $$
DECLARE
  installed text := (SELECT extversion FROM pg_extension WHERE extname = 'vector');
BEGIN
  IF string_to_array(installed, '.')::int[] < ARRAY[0, 8, 0] THEN
    RAISE EXCEPTION 'pgvector % is installed; 0.8.0 or newer is required', installed
      USING HINT = 'Run ALTER EXTENSION vector UPDATE as a superuser (rds_superuser on RDS).';
  END IF;
END
$$;
--> statement-breakpoint

-- Canonical form of an email address for duplicate-account detection.
-- Lower-cases, drops a "+tag" suffix, and for Gmail also drops dots and
-- unifies googlemail.com with gmail.com. Feeds the generated column
-- users.email_normalized, so it must stay IMMUTABLE; to change the rules, drop
-- and re-add that column (a rewrite of users).
CREATE FUNCTION normalize_email(email text) RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
RETURN (
  CASE
    WHEN split_part(lower(btrim(email)), '@', 2) IN ('gmail.com', 'googlemail.com') THEN
      replace(split_part(split_part(lower(btrim(email)), '@', 1), '+', 1), '.', '') || '@gmail.com'
    ELSE
      split_part(split_part(lower(btrim(email)), '@', 1), '+', 1)
        || '@' || split_part(lower(btrim(email)), '@', 2)
  END
);
--> statement-breakpoint

-- True when every tag is lower-case, trimmed and not empty, and no tag appears
-- twice. Used by CHECK constraints on every skills/domains column: GIN array
-- matching is exact, so 'Python' would never match a search for 'python'.
CREATE FUNCTION tags_are_normalized(tags text[]) RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
RETURN (
  NOT EXISTS (
    SELECT 1
    FROM unnest(tags) AS tag
    WHERE tag IS NULL OR tag = '' OR tag <> lower(btrim(tag))
  )
  AND cardinality(tags) = (SELECT count(DISTINCT tag) FROM unnest(tags) AS tag)
);

-- Extensions and the functions that table definitions depend on.
-- Hand-written: drizzle-kit does not model extensions or functions.

-- Fail fast instead of queueing behind a long transaction.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- `vector` is not a trusted extension: creating it needs a superuser. Locally
-- docker/postgres/init.sql and the superuser role cover it; on RDS run it once
-- as rds_superuser. IF NOT EXISTS makes these no-ops afterwards.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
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

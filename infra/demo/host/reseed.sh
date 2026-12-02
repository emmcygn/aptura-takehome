#!/bin/bash
# Empties the demo's own database so `live.sh seed --reset` can seed it fresh.
# Not demo-reset.sh, which walks applications back a stage (`pnpm demo:reset`).
# live.sh sends this through AWS-RunShellScript. The release document never runs it.
#
# It refuses any database release.sh didn't create, saves a backup to the backup bucket,
# stops the app, then drops and recreates only the app's schemas (`public` and
# `drizzle`). Roles, the database itself and the Postgres container stay. It prints the
# running api and worker digests, so live.sh can release and seed that same app again.
#
# Exit codes: 10 database refused, 11 nothing released yet, 12 check failed.
set -euo pipefail
umask 077

state=${APTURA_STATE:-/var/lib/aptura}
pg=aptura-demo-postgres
fail() {
  echo "$2" >&2
  exit "$1"
}

# The same lock release.sh takes, so a release can't run during a reset.
exec 9>"$state/release.lock"
flock -n 9 || fail 12 'a release is running'

config() { jq -er --arg key "$1" '.[$key]' "$state/config.json"; }
AWS_DEFAULT_REGION=$(config region)
export AWS_DEFAULT_REGION

found=$(docker exec "$pg" psql -U postgres -d aptura -Atc \
  'SELECT system_identifier FROM pg_control_system()') || fail 12 'postgres is not running'
[[ -s $state/database-approved && -n $found && $found == "$(cat "$state/database-approved")" ]] ||
  fail 10 'reset refused: this is not the database release.sh created'
[[ -s $state/current ]] || fail 11 'reset refused: release the app first'
read -r api worker <"$state/current"
digest='^sha256:[0-9a-f]{64}$'
[[ $api =~ $digest && $worker =~ $digest ]] || fail 12 'the current release has unexpected digests'

docker stop -t 120 aptura-demo-worker aptura-demo-api >/dev/null 2>&1 || true
[[ -z $(docker ps -q --filter name=aptura-demo-api --filter name=aptura-demo-worker) ]] ||
  fail 12 'the app is still running'

backup=$state/reset-backup.dump
docker exec "$pg" pg_dump -U postgres -Fc aptura >"$backup"
docker exec -i "$pg" pg_restore --list <"$backup" >/dev/null
aws s3 cp --only-show-errors "$backup" \
  "s3://$(config backupBucket)/pre-reset-$(date -u +%Y%m%dT%H%M%SZ).dump"
rm -f "$backup"

# Same owner and extensions as the first release in release.sh.
docker exec -i "$pg" psql -q -v ON_ERROR_STOP=1 -U postgres -d aptura >/dev/null <<'SQL'
BEGIN;
DROP SCHEMA IF EXISTS drizzle CASCADE;
DROP SCHEMA public CASCADE;
CREATE SCHEMA public AUTHORIZATION aptura;
GRANT USAGE ON SCHEMA public TO PUBLIC;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
COMMIT;
SQL

# The next release migrates from empty and the seed may run once more.
rm -f "$state/seeded" "$state/previous"
echo unknown >"$state/last-migrations"
echo "digests $api $worker"

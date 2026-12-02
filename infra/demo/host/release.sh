#!/bin/bash
# Sets up, releases, rolls back or seeds the demo on its server. SSM runs it.
# It never resets or wipes a database. It creates one only on a server that has none.
#
# Exit codes: 2 bad input, 10 database refused, 11 rollback or seed refused,
# 12 check failed, 20 migration failed (app left stopped), 21 app failed.
set -euo pipefail
umask 077

# Tests change these three folders. SSM never sets them.
state=${APTURA_STATE:-/var/lib/aptura}
scripts=${APTURA_SCRIPTS:-/opt/aptura}
proxy_config=${APTURA_PROXY_CONFIG:-/etc/nginx/nginx.conf}
action=${1:-}
api=${2:-}
worker=${3:-}
postgres=${4:-}
digest='^sha256:[0-9a-f]{64}$'
if [[ $# -ne 4 || ! $action =~ ^(release|rollback|seed)$ || ! $api =~ $digest ||
  ! $worker =~ $digest || ! $postgres =~ $digest ]]; then
  echo 'usage: release.sh release|rollback|seed <api> <worker> <postgres digest>' >&2
  exit 2
fi
fail() {
  echo "$2" >&2
  exit "$1"
}

exec 9>"$state/release.lock"
flock -n 9 || fail 12 'another release is running'

config() { jq -er --arg key "$1" '.[$key]' "$state/config.json"; }
AWS_DEFAULT_REGION=$(config region)
export AWS_DEFAULT_REGION
pg=aptura-demo-postgres
volume=aptura-demo-pgdata

# Server-only secrets: letters and digits, so they're safe in URLs and files.
secret() {
  local file="$state/secrets/$1"
  if [[ ! -s $file ]]; then
    mkdir -p "$state/secrets"
    openssl rand -hex 32 >"$file"
  fi
  local value
  value=$(cat "$file")
  [[ $value =~ ^[0-9a-f]{64}$ ]] || fail 12 "$1 has an unexpected format"
  printf '%s' "$value"
}

pull() {
  local image
  for image in "$@"; do docker pull -q "$image" >/dev/null; done
}
api_image=$(config apiRepository)@$api
worker_image=$(config workerRepository)@$worker
postgres_image=$(config postgresRepository)@$postgres
registry=${api_image%%/*}
aws ecr get-login-password | docker login --username AWS --password-stdin "$registry" >/dev/null
pull "$api_image" "$worker_image" "$postgres_image"
docker logout "$registry" >/dev/null
docker network inspect aptura-demo >/dev/null 2>&1 || docker network create aptura-demo >/dev/null

# The database belongs to this stack only. It's created once, on an empty server, and
# anything else is refused.
if ! docker inspect "$pg" >/dev/null 2>&1; then
  if docker volume inspect "$volume" >/dev/null 2>&1 || [[ -e $state/database-approved ]]; then
    fail 10 'the database is not approved: a volume or approval exists without this database'
  fi
  secret postgres >/dev/null
  # The image's postgres user (999) may read this before it starts.
  chown 999:999 "$state/secrets/postgres"
  chmod 0400 "$state/secrets/postgres"
  docker run -d --name "$pg" --network aptura-demo --restart unless-stopped \
    --memory 1g --memory-swap 1g --shm-size 256m -v "$volume:/var/lib/postgresql/data" \
    -e POSTGRES_PASSWORD_FILE=/run/aptura/postgres -e POSTGRES_DB=aptura \
    -v "$state/secrets/postgres:/run/aptura/postgres:ro" \
    --health-cmd 'pg_isready -h 127.0.0.1 -U postgres -d aptura' --health-interval 5s \
    --health-retries 30 "$postgres_image" >/dev/null
  for _ in {1..60}; do
    [[ $(docker inspect -f '{{.State.Health.Status}}' "$pg") == healthy ]] && break
    sleep 2
  done
  # The app's login owns the database but isn't a superuser. Extensions need one.
  printf "CREATE ROLE aptura LOGIN PASSWORD '%s';\nALTER DATABASE aptura OWNER TO aptura;\nALTER SCHEMA public OWNER TO aptura;\nCREATE EXTENSION IF NOT EXISTS vector;\nCREATE EXTENSION IF NOT EXISTS citext;\nCREATE EXTENSION IF NOT EXISTS pg_trgm;\n" \
    "$(secret database)" | docker exec -i "$pg" psql -q -v ON_ERROR_STOP=1 -U postgres -d aptura >/dev/null
  docker exec "$pg" psql -U postgres -d aptura -Atc \
    'SELECT system_identifier FROM pg_control_system()' >"$state/database-approved"
fi

found=$(docker exec "$pg" psql -U postgres -d aptura -Atc \
  'SELECT system_identifier FROM pg_control_system()') || fail 12 'postgres is not running'
[[ -s $state/database-approved && -n $found && $found == "$(cat "$state/database-approved")" ]] ||
  fail 10 'the database is not approved: this is not the database this script created'

"$scripts/credentials.sh"

write_proxy() {
  cat >"$proxy_config" <<'NGINX'
user nginx;
worker_processes 1;
pid /run/nginx.pid;
events { worker_connections 256; }
http {
  access_log off;
  error_log /var/log/nginx/error.log crit;
  server_tokens off;
  client_max_body_size 1m;
  # CloudFront sets this header on the way to the server, replacing any viewer copy.
  map $http_x_aptura_edge $aptura_edge {
    default "";
    expert expert;
    ops ops;
  }
  server {
    listen 80 default_server;
    server_name _;
    if ($aptura_edge = "") { return 403; }
    location /api/ {
      proxy_pass http://127.0.0.1:4000;
      proxy_http_version 1.1;
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Aptura-Edge $aptura_edge;
      proxy_set_header Authorization "";
      proxy_read_timeout 60s;
    }
    location / { return 404; }
  }
}
NGINX
  nginx -t -q
  systemctl enable nginx
  systemctl restart nginx
}

write_env() {
  local expert_url ops_url bucket queue id
  expert_url=$(config expertUrl)
  ops_url=$(config opsUrl)
  bucket=$(config uploadsBucket)
  queue=$(config queueUrl)
  # Ties demo mode to this exact deployment. packages/config/src/demo.ts checks it.
  id=$(printf '%s\n' "$expert_url" "$ops_url" "$bucket" "$queue" | sha256sum | cut -d' ' -f1)
  cat >"$state/app.env" <<ENV
NODE_ENV=production
DEMO_DEPLOYMENT_ID=$id
DATABASE_URL=postgres://aptura:$(secret database)@$pg:5432/aptura
S3_REGION=$AWS_DEFAULT_REGION
S3_BUCKET=$bucket
SQS_REGION=$AWS_DEFAULT_REGION
SQS_QUEUE_URL=$queue
SMTP_URL=smtps://mail.invalid:465
EMAIL_FROM=demo@example.invalid
API_URL=$expert_url/api
EXPERT_APP_URL=$expert_url
OPS_APP_URL=$ops_url
SESSION_SECRET=$(secret session)
SEED_PASSWORD=not-used-by-the-running-app
LLM_PROVIDER=fake
EMBEDDING_PROVIDER=fake
IDENTITY_PROVIDER=fake
ESIGN_PROVIDER=fake
TRANSCRIPTION_PROVIDER=fake
AWS_CONFIG_FILE=/aws/config
AWS_EC2_METADATA_DISABLED=true
ENV
}

start() {
  local service=$1 image=$2 memory=$3 health=$4
  shift 4
  docker rm -f "aptura-demo-$service" >/dev/null 2>&1 || true
  docker run -d --name "aptura-demo-$service" --network aptura-demo --restart unless-stopped \
    --memory "$memory" --memory-swap "$memory" --pids-limit 256 --read-only \
    --tmpfs /tmp:size=64m --cap-drop ALL --security-opt no-new-privileges \
    --env-file "$state/app.env" -v "$state/credentials/$service:/aws:ro" --stop-timeout 120 \
    --health-cmd "$health" --health-interval 10s --health-timeout 5s --health-retries 3 \
    --health-start-period 60s "$@" "$image" >/dev/null
  for _ in {1..30}; do
    [[ $(docker inspect -f '{{.State.Health.Status}}' "aptura-demo-$service") == healthy ]] && return
    sleep 5
  done
  echo "$service did not become healthy" >&2
  return 1
}

start_app() {
  start api "$api_image" 1g \
    "node -e \"fetch('http://127.0.0.1:4000/readyz',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))\"" \
    -p 127.0.0.1:4000:4000 &&
    start worker "$worker_image" 1g \
      "node -e \"process.exit(Date.now()-require('node:fs').statSync('/tmp/aptura-worker-heartbeat',{throwIfNoEntry:false})?.mtimeMs<45000?0:1)\"" &&
    smoke
}

smoke() {
  local code site
  # A container must never be able to ask for the server's own AWS access.
  docker exec aptura-demo-api node -e \
    "fetch('http://169.254.169.254/latest/api/token',{method:'PUT',headers:{'X-aws-ec2-metadata-token-ttl-seconds':'60'},signal:AbortSignal.timeout(3000)}).then(()=>process.exit(1),()=>process.exit(0))" ||
    return 1
  local url=http://127.0.0.1/api/trpc/auth.me
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$url")
  [[ $code == 403 ]] || return 1
  code=$(curl -sS -o /dev/null -w '%{http_code}' -H 'X-Aptura-Edge: admin' "$url")
  [[ $code == 403 ]] || return 1
  for site in expert ops; do
    code=$(curl -sS -o /dev/null -w '%{http_code}' -H "X-Aptura-Edge: $site" "$url")
    [[ $code == 200 ]] || return 1
  done
}

write_proxy
write_env

if [[ $action == seed ]]; then
  [[ ! -e $state/seeded ]] || fail 11 'seed refused: this database was already seeded'
  [[ -s $state/current ]] || fail 11 'seed refused: release the app first'
  password=$(aws ssm get-parameter --with-decryption --name "$(config seedPasswordParameter)" \
    --query Parameter.Value --output text)
  [[ $password =~ ^[A-Za-z0-9]{24,}$ ]] || fail 12 'the seed password has an unexpected format'
  sed 's/^SEED_PASSWORD=.*/SEED_PASSWORD='"$password"'/' "$state/app.env" >"$state/seed.env"
  status=0
  docker run --rm --name aptura-demo-seed --network aptura-demo --memory 768m \
    --cap-drop ALL --security-opt no-new-privileges --env-file "$state/seed.env" \
    -v "$state/credentials/seed:/aws:ro" "$api_image" node demo-seed.js || status=$?
  rm -f "$state/seed.env"
  [[ $status == 0 ]] || fail 12 'the demo seed failed'
  date -u +%FT%TZ >"$state/seeded"
  echo 'seeded'
  exit 0
fi

if [[ $action == rollback ]]; then
  [[ -s $state/previous && $(cat "$state/last-migrations" 2>/dev/null) == 0 ]] ||
    fail 11 'rollback refused: the last release changed the database, or there is no older release'
  read -r api worker <"$state/previous"
  api_image=$(config apiRepository)@$api
  worker_image=$(config workerRepository)@$worker
  pull "$api_image" "$worker_image"
  start_app || fail 21 'the older app did not start'
  echo "$api $worker" >"$state/current"
  rm -f "$state/previous"
  echo 'rolled back'
  exit 0
fi

# Stop writers before the backup, so it matches the database the migrations change.
docker stop -t 120 aptura-demo-worker aptura-demo-api >/dev/null 2>&1 || true
[[ -z $(docker ps -q --filter name=aptura-demo-api --filter name=aptura-demo-worker) ]] ||
  fail 12 'the old app is still running'
backup=$state/backup.dump
docker exec "$pg" pg_dump -U postgres -Fc aptura >"$backup"
docker exec -i "$pg" pg_restore --list <"$backup" >/dev/null
aws s3 cp --only-show-errors "$backup" "s3://$(config backupBucket)/$(date -u +%Y%m%dT%H%M%SZ).dump"
rm -f "$backup"

# From here the database may be newer than `previous` expects, so forget it. It comes
# back only after this release works. Anything except 0 also blocks an app rollback.
rm -f "$state/previous"
echo unknown >"$state/last-migrations"
if ! output=$(docker run --rm --name aptura-demo-migrate --network aptura-demo --memory 512m \
  --cap-drop ALL --security-opt no-new-privileges --env-file "$state/app.env" \
  "$api_image" node migrate.js); then
  fail 20 'migration failed: the app stays stopped. Follow the guide before doing anything else'
fi
applied=$(jq -er '.applied | numbers' <<<"$output")
echo "$applied" >"$state/last-migrations"

if start_app; then
  if [[ -s $state/current ]]; then mv -f "$state/current" "$state/previous"; fi
  echo "$api $worker" >"$state/current"
  docker image prune -af --filter until=72h >/dev/null || true
  echo "released, $applied migrations"
  exit 0
fi
docker stop -t 120 aptura-demo-worker aptura-demo-api >/dev/null 2>&1 || true
if [[ $applied == 0 && -s $state/current ]]; then
  read -r api worker <"$state/current"
  api_image=$(config apiRepository)@$api
  worker_image=$(config workerRepository)@$worker
  start_app || fail 21 'the new app failed and the older app did not start either'
  fail 21 'the new app failed, so the older app is running again'
fi
fail 21 'the new app failed and stays stopped. The database changed or there is no older app'

#!/bin/bash
# Runs `pnpm demo:reset` (node demo-reset.js) with the running app's image. SSM runs it
# (live.sh reset, through AWS-RunShellScript). It saves nothing without --yes and never wipes the database.
# Exit codes: 2 bad input, 11 not released or seeded, 12 check failed or reset stopped.
set -euo pipefail
umask 077
state=${APTURA_STATE:-/var/lib/aptura} # Tests change this. SSM never sets it.
encoded=${1:-}
fail() {
  echo "$2" >&2
  exit "$1"
}

# Base64 of a JSON list of the arguments, so nothing in them reaches a shell.
[[ $# -eq 1 && $encoded =~ ^[A-Za-z0-9+/=]+$ && ${#encoded} -le 4096 ]] ||
  fail 2 'usage: reset.sh <base64 of a JSON list of demo:reset arguments>'
json=$(base64 -d <<<"$encoded" 2>/dev/null) || fail 2 'not base64'
jq -e 'type == "array" and length > 0 and length <= 12 and
  all(.[]; type == "string" and length > 0 and length <= 200 and (test("[\\n\\r]") | not))' \
  <<<"$json" >/dev/null 2>&1 || fail 2 'the arguments must be a short list of one-line values'

exec 9>"$state/release.lock"
flock -n 9 || fail 12 'a release is running'
[[ -s $state/current && -e $state/seeded && -s $state/app.env ]] ||
  fail 11 'reset refused: release and seed the demo first'
read -r api _ <"$state/current"
[[ $api =~ ^sha256:[0-9a-f]{64}$ ]] || fail 12 'unexpected current release'
image=$(jq -er '.apiRepository' "$state/config.json")@$api
docker image inspect "$image" >/dev/null 2>&1 || fail 12 'the running app image is missing'

args=()
while IFS= read -r arg; do args+=("$arg"); done < <(jq -r '.[]' <<<"$json")
docker run --rm --name aptura-demo-reset --network aptura-demo --memory 512m \
  --cap-drop ALL --security-opt no-new-privileges --env-file "$state/app.env" \
  "$image" node demo-reset.js "${args[@]}" || fail 12 'the demo reset stopped (see above)'

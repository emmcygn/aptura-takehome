#!/bin/bash
# Gives each container short-lived AWS access for its own role only. Containers
# can't reach the instance metadata service, so they never get the server's role.
set -euo pipefail
umask 077
state=${APTURA_STATE:-/var/lib/aptura}

for service in api worker seed; do
  dir="$state/credentials/$service"
  install -d -m 0700 -o 1000 -g 1000 "$dir"
  role=$(jq -er --arg key "${service}RoleArn" '.[$key]' "$state/config.json")
  next=$(mktemp "$dir/.next.XXXXXX")
  aws sts assume-role --role-arn "$role" --role-session-name "$service" \
    --duration-seconds 3600 --output json |
    jq -e '.Credentials | {Version: 1, AccessKeyId, SecretAccessKey, SessionToken, Expiration}' >"$next"
  chown 1000:1000 "$next"
  # A rename, so a container never reads a half-written file.
  mv -f "$next" "$dir/credentials.json"
  printf '[default]\ncredential_process = cat /aws/credentials.json\n' >"$dir/config"
  chown 1000:1000 "$dir/config"
done

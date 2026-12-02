#!/bin/bash
# DO NOT RUN WITHOUT APPROVAL. Permanently deletes the demo's app stack and all its data.
# It only touches buckets that the tagged demo stack owns and that have the demo tag.
# It leaves the bootstrap stack alone. docs/demo-deploy.md covers the rest.
set -euo pipefail
# shellcheck source=infra/demo/scripts/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
check_region "$@"
check_account

is_demo='any(.[]?; .Key == "project" and .Value == "aptura-demo")'
details=$(aws cloudformation describe-stacks --stack-name "$app_stack" --output json)
jq -e ".Stacks | length == 1 and (.[0].Tags | $is_demo)" <<<"$details" >/dev/null ||
  stop 4 'This stack does not have the demo tag. Nothing changed.'
# The stack's full ID, so a new stack with the same name is never deleted by mistake.
stack_id=$(jq -er '.Stacks[0].StackId' <<<"$details")
resources=$(aws cloudformation list-stack-resources --stack-name "$stack_id" --output json)
jq -e '.NextToken == null' <<<"$resources" >/dev/null || stop 4 'The list is incomplete.'

buckets=()
while IFS= read -r bucket; do
  [[ -n $bucket ]] || continue
  tags=$(aws s3api get-bucket-tagging --bucket "$bucket" --output json) ||
    stop 4 "Could not check the tags on $bucket. Nothing changed."
  jq -e ".TagSet | $is_demo" <<<"$tags" >/dev/null ||
    stop 4 "$bucket does not have the demo tag. Nothing changed."
  buckets+=("$bucket")
done < <(jq -r '.StackResourceSummaries[]
  | select(.ResourceType == "AWS::S3::Bucket") | .PhysicalResourceId // empty' <<<"$resources")
server=$(jq -r '[.StackResourceSummaries[]
  | select(.ResourceType == "AWS::EC2::Instance") | .PhysicalResourceId // empty][0] // ""' <<<"$resources")

echo 'This permanently deletes these resources:'
jq -r '.StackResourceSummaries[] | "  \(.ResourceType)  \(.LogicalResourceId)  \(.PhysicalResourceId // "-")"' \
  <<<"$resources"
cat <<'TEXT'
It also deletes every file in those buckets, including the backups. The database is on
the server's disk, so it's lost too. None of this can be undone.
Delete the server's DNS record first. Otherwise someone else could get its old address
and answer for your name.
TEXT
ask 'Type "delete the aptura demo and all its data" to continue:' answer
# shellcheck disable=SC2154 # `ask` sets this.
[[ $answer == 'delete the aptura demo and all its data' ]] || stop 5 'Stopped. Nothing changed.'

# Stop new uploads first, so the buckets stay empty.
if [[ -n $server ]]; then
  aws ec2 stop-instances --instance-ids "$server" >/dev/null
  aws ec2 wait instance-stopped --instance-ids "$server"
fi
for bucket in ${buckets[@]+"${buckets[@]}"}; do
  aws s3 rm --only-show-errors --recursive "s3://$bucket"
done
if [[ -n $server ]]; then
  aws ec2 modify-instance-attribute --instance-id "$server" --no-disable-api-termination
fi
aws cloudformation delete-stack --stack-name "$stack_id"
aws cloudformation wait stack-delete-complete --stack-name "$stack_id"
echo 'The app stack is gone. Follow the leftovers list in docs/demo-deploy.md, then run status.sh.'

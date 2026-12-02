#!/bin/bash
# Read-only, but it calls AWS: DO NOT RUN WITHOUT APPROVAL.
# Shows what exists and can still cost money. It can't show your bill or your credit.
set -euo pipefail
# shellcheck source=infra/demo/scripts/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
check_region "$@"
check_account

for stack in "$app_stack" "$bootstrap_stack"; do
  echo "== $stack"
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query 'Stacks[0].[StackStatus,CreationTime]' --output text || echo 'not found, or not allowed'
done
filter='Name=tag:project,Values=aptura-demo'
echo '== Servers'
aws ec2 describe-instances --filters "$filter" --output table \
  --query 'Reservations[].Instances[].[InstanceId,InstanceType,State.Name,LaunchTime]'
echo '== Disks (charged while they exist)'
aws ec2 describe-volumes --filters "$filter" --output table \
  --query 'Volumes[].[VolumeId,Size,State]'
echo '== Snapshots (charged while they exist)'
aws ec2 describe-snapshots --owner-ids self --filters "$filter" --output table \
  --query 'Snapshots[].[SnapshotId,VolumeSize,StartTime]'
echo '== Public addresses (charged even when the server is stopped)'
aws ec2 describe-addresses --filters "$filter" --output table \
  --query 'Addresses[].[AllocationId,AssociationId]'
echo '== Stored images (bytes)'
for name in api worker; do
  aws ecr describe-images --repository-name "aptura-demo/$name" \
    --query 'sum(imageDetails[].imageSizeInBytes)' --output text || echo 'not found, or not allowed'
done
echo 'Untagged leftovers are not listed. Check Billing > Bills and Billing > Credits too.'
echo 'Billing can be many hours behind, so a low total there is not proof that you are safe.'

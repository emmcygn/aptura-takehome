#!/bin/bash
# DO NOT RUN WITHOUT APPROVAL. Creates the sign-in, roles and image storage that CI needs.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/../../.." && pwd)
# shellcheck source=infra/demo/scripts/common.sh
source "$here/common.sh"
check_region "$@"
node_bin=$(command -v node || true)
if [[ -z $node_bin ]]; then
  echo 'blocked: Node 22 is needed to check the release gates' >&2
  exit 6
fi
"$node_bin" "$root/infra/lib/demo/gates.ts" || stop 6 'The release gates are closed.'
check_account

ask 'GitHub owner name:' owner
ask 'GitHub owner number:' owner_id
ask 'GitHub repository name:' repository
ask 'GitHub repository number:' repository_id
ask 'Subject format from the guide (immutable or names):' format
# shellcheck disable=SC2154 # `ask` sets these.
[[ $owner =~ ^[A-Za-z0-9-]+$ && $repository =~ ^[A-Za-z0-9._-]+$ && $owner_id =~ ^[0-9]+$ &&
  $repository_id =~ ^[0-9]+$ && $format =~ ^(immutable|names)$ ]] || stop 2 'Check those answers.'

if aws cloudformation describe-stacks --stack-name "$bootstrap_stack" >/dev/null 2>&1; then
  stop 7 'The bootstrap stack already exists. Nothing changed.'
fi
# An account can have only one GitHub provider, and other work may already use it.
provider=$(aws iam list-open-id-connect-providers \
  --query "OpenIDConnectProviderList[?ends_with(Arn, ':oidc-provider/token.actions.githubusercontent.com')].Arn | [0]" \
  --output text)
if [[ $provider == None ]]; then
  provider=''
else
  audience=$(aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$provider" \
    --query "contains(ClientIDList, 'sts.amazonaws.com')" --output text)
  [[ $audience == True ]] || stop 7 'The existing provider does not allow sts.amazonaws.com. Nothing changed.'
  echo 'The existing GitHub provider will be used and left as it is.'
fi

cat <<'TEXT'
This creates 3 roles, 1 permission limit and 2 image repositories. If the account has
no GitHub sign-in provider, it creates one too. These cost nothing until images are
stored (about $0.10 per GB a month). Your credit is not a spending limit, and
neither is a budget alert.
First it creates a change set, which shows the exact changes without making them.
TEXT
ask 'Type "plan" to create the change set:' answer
# shellcheck disable=SC2154
[[ $answer == plan ]] || stop 5 'Stopped. Nothing changed.'
aws cloudformation create-change-set --stack-name "$bootstrap_stack" --change-set-name first \
  --change-set-type CREATE --template-body "file://$root/infra/demo/bootstrap.template.json" \
  --capabilities CAPABILITY_NAMED_IAM --tags Key=project,Value=aptura-demo --parameters \
  "ParameterKey=GitHubOwner,ParameterValue=$owner" \
  "ParameterKey=GitHubOwnerId,ParameterValue=$owner_id" \
  "ParameterKey=GitHubRepository,ParameterValue=$repository" \
  "ParameterKey=GitHubRepositoryId,ParameterValue=$repository_id" \
  "ParameterKey=SubjectFormat,ParameterValue=$format" \
  "ParameterKey=ExistingProviderArn,ParameterValue=$provider" >/dev/null
aws cloudformation wait change-set-create-complete --stack-name "$bootstrap_stack" \
  --change-set-name first
aws cloudformation describe-change-set --stack-name "$bootstrap_stack" --change-set-name first \
  --query 'Changes[].ResourceChange.[Action,ResourceType,LogicalResourceId]' --output table
ask 'Type "create these resources" to continue:' answer
if [[ $answer != 'create these resources' ]]; then
  stop 5 'Stopped. An empty stack and its change set are left for review. They cost nothing.'
fi
aws cloudformation execute-change-set --stack-name "$bootstrap_stack" --change-set-name first
aws cloudformation wait stack-create-complete --stack-name "$bootstrap_stack"
aws cloudformation update-termination-protection --enable-termination-protection \
  --stack-name "$bootstrap_stack" >/dev/null
echo 'Created. Follow the next step in docs/demo-deploy.md.'

#!/bin/bash
# Deploys, checks and tears down the short AWS demo from this machine.
#
# DO NOT RUN WITHOUT APPROVAL. Every command except `estimate` and `plan-teardown`
# uses the AWS sign-in already set up on this machine. This script never reads,
# prints or saves credentials, and never prints the account number. Commands that
# change AWS need their exact --confirm phrase.
#
# Usage: live.sh <command> --region <region> [--confirm "<phrase>"] [--reset]
#        live.sh reset --region us-east-1 [--confirm "reset aptura-demo-app"] -- <pnpm demo:reset arguments>
#
# `reset` runs `pnpm demo:reset` on the server, through SSM, with the running app's
# image. Without --yes among its arguments it only prints the plan and needs no phrase.
# It sends infra/demo/host/demo-reset.sh through AWS-RunShellScript, like `seed --reset`,
# and needs an app image built after demo:reset was added (`images`, then `release`).
#
# Two different resets:
# - `seed --reset` drops and recreates the demo schema, then seeds it fresh
#   (infra/demo/host/reseed.sh).
# - `reset -- <args>` walks demo applications back a stage, keeping the database
#   (infra/demo/host/demo-reset.sh, `pnpm demo:reset`).
set -euo pipefail
umask 077
export AWS_PAGER=''

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
demo=$(cd "$here/.." && pwd)
root=$(cd "$demo/../.." && pwd)
stack=aptura-demo-app
budget=aptura-demo-10usd
parameter=/aptura-demo/seed-password
# Optional. The CV reader uses it with CV_PARSING=claude, and shows demo suggestions without it.
claude_parameter=/aptura-demo/anthropic-api-key
# Optional. With both, every email goes through Resend to the one redirect inbox.
resend_parameter=/aptura-demo/resend-api-key
redirect_parameter=/aptura-demo/email-redirect-to
access_file=$demo/.demo-access.local.md
deploy_file=$demo/.demo-deploy.local
images_file=$demo/.demo-images.local
# The pinned pgvector image from docker-compose.yml.
pgvector=pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f
# The shared memory lock for heavy steps on this Mac. Tests point it elsewhere.
lock=${APTURA_LOCK_DIR:-"/Users/emmanuelcuyugan/Library/Application Support/Claude/side-session-notes/local_3b81a3fa-6610-4a57-8de1-e0b17507ab0d"}

stop() {
  echo "$2" >&2
  exit "$1"
}

command=${1:-}
shift || true
region=''
confirm=''
reset=false
reset_args=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --region) region=${2:-}; shift 2 ;;
    --confirm) confirm=${2:-}; shift 2 ;;
    --reset) reset=true; shift ;;
    --) shift; reset_args=("$@"); break ;;
    *) stop 2 "unknown argument" ;;
  esac
done
[[ $command =~ ^(estimate|plan-teardown|check|budget|access|claude-key|resend-key|deploy|update|images|release|seed|reset|sites|smoke|status|teardown)$ ]] ||
  stop 2 'usage: live.sh estimate|plan-teardown|check|budget|access|claude-key|resend-key|deploy|update|images|release|seed|reset|sites|smoke|status|teardown --region <region> [--confirm "<phrase>"] [--reset] [-- <demo:reset arguments>]'
[[ $reset == false || $command == seed ]] || stop 2 '--reset only goes with seed.'
[[ $command == reset || ${#reset_args[@]} -eq 0 ]] || stop 2 'Only reset takes arguments after --.'
[[ $region == us-east-1 ]] || stop 2 'This demo is priced and tested for --region us-east-1 only.'
export AWS_REGION=$region AWS_DEFAULT_REGION=$region

require() {
  [[ $confirm == "$1" ]] || stop 5 "Nothing changed. To continue, add: --confirm \"$1\""
}
# Heavy steps take the shared lock and refuse to start when memory is low.
heavy() {
  if [[ -d $lock ]]; then
    lockf -k "$lock/heavy-check.lock" zsh "$lock/guarded.sh" "$@"
  else
    "$@"
  fi
}
output() {
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
# Only a stack with the demo tag counts as ours.
check_stack() {
  local tags
  tags=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].Tags' --output json)
  jq -e 'any(.[]?; .Key == "project" and .Value == "aptura-demo")' <<<"$tags" >/dev/null ||
    stop 4 'The stack does not have the demo tag. Nothing changed.'
}
# Fails if the sign-in doesn't work. The account number stays inside this function.
signed_in() {
  aws sts get-caller-identity --query Account --output text >/dev/null ||
    stop 3 'The AWS CLI could not sign in. Nothing changed.'
}
synth() {
  local out
  out=$(mktemp -d)
  heavy node --import tsx "$root/infra/bin/demo-live.ts" "$out" >/dev/null
  jq -c . "$out/$stack.template.json" >"$1"
  rm -rf "$out"
  [[ $(wc -c <"$1") -le 51200 ]] || stop 6 'The template is too big to send inline.'
}

# One place for the 48-hour estimate, in US cents, from the prices in docs/demo-deploy.md.
estimate() {
  local server=201 endpoints=336 disk=11 images=1 nat=216 nat_data=5 address=24 parameters=0
  local cloudfront=0 margin=50
  local total=$((server + endpoints + disk + images + nat + nat_data + address + parameters + cloudfront + margin))
  printf 'Server (c7i-flex.large or t3.medium), 48 h: $%d.%02d\n' $((server / 100)) $((server % 100))
  printf '7 interface endpoints, 48 h:         $%d.%02d\n' $((endpoints / 100)) $((endpoints % 100))
  printf '20 GB encrypted disk, 48 h:          $%d.%02d\n' $((disk / 100)) $((disk % 100))
  printf 'Images (about 1.5 GB), 48 h:         $%d.%02d\n' $((images / 100)) $((images % 100))
  printf 'NAT gateway, 48 h:                   $%d.%02d\n' $((nat / 100)) $((nat % 100))
  printf 'NAT data (about 1 GB):               $%d.%02d\n' $((nat_data / 100)) $((nat_data % 100))
  printf 'NAT public IPv4 address, 48 h:       $%d.%02d\n' $((address / 100)) $((address % 100))
  printf 'Margin for unchecked small charges:  $%d.%02d\n' $((margin / 100)) $((margin % 100))
  printf 'Estimated total for 48 hours:        $%d.%02d\n' $((total / 100)) $((total % 100))
  ((total <= 1200)) || stop 7 "The estimate is over \$12. Nothing changed."
}

case $command in
  estimate)
    estimate
    ;;

  plan-teardown)
    # Offline: lists what the stack contains, so it shows what teardown removes.
    template=$(mktemp)
    synth "$template"
    echo "Teardown deletes stack $stack, which holds:"
    jq -r '.Resources | to_entries[] | "  \(.value.Type)  \(.key)"' "$template" | sort
    echo "It also deletes the SSM parameters $parameter, $claude_parameter, $resend_parameter and"
    echo "$redirect_parameter, and the budget $budget."
    echo 'It empties the four buckets first. The image repositories empty themselves.'
    rm -f "$template"
    ;;

  check)
    signed_in
    echo "Signed in. Region $region."
    aws cloudformation describe-stacks --stack-name "$stack" \
      --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo 'No demo stack yet.'
    ;;

  budget)
    require "create budget $budget"
    signed_in
    account=$(aws sts get-caller-identity --query Account --output text)
    # No email address is given, so this budget has no alert. Billing shows it.
    aws budgets create-budget --account-id "$account" \
      --budget "{\"BudgetName\":\"$budget\",\"BudgetLimit\":{\"Amount\":\"10\",\"Unit\":\"USD\"},\"TimeUnit\":\"MONTHLY\",\"BudgetType\":\"COST\"}" \
      --resource-tags Key=project,Value=aptura-demo
    unset account
    echo "Created budget $budget (10 USD a month, no alert, tagged)."
    ;;

  access)
    require 'create demo access'
    signed_in
    [[ ! -e $access_file ]] || stop 4 "$access_file already exists. Nothing changed."
    # Read a fixed amount first. Cutting off an endless pipe trips pipefail (exit 141).
    random() {
      local chars
      chars=$(head -c 1024 /dev/urandom | LC_ALL=C tr -dc "${2:-A-Za-z0-9}")
      ((${#chars} >= $1)) || stop 6 'Could not make a random value.'
      printf '%s' "${chars:0:$1}"
    }
    seed_password=$(random 32)
    input=$(mktemp)
    jq -n --arg name "$parameter" --arg value "$seed_password" \
      '{Name: $name, Value: $value, Type: "SecureString", Tier: "Standard",
        Tags: [{Key: "project", Value: "aptura-demo"}]}' >"$input"
    aws ssm put-parameter --cli-input-json "file://$input" >/dev/null
    rm -f "$input"
    emails=$(cd "$root" && heavy node --import tsx -e \
      "import('./packages/db/src/seed.ts').then((m) => console.log(JSON.stringify(m.SEED_EMAILS, null, 2)))" |
      sed -n '/^{/,/^}/p')
    cat >"$access_file" <<TEXT
# Aptura AWS demo: sign-in details (local only, never commit)

Made-up data only. Delete this file after teardown.

## App accounts

Every seeded account uses this password: $seed_password

Seeded accounts (from SEED_EMAILS in packages/db/src/seed.ts):

\`\`\`json
$emails
\`\`\`
TEXT
    chmod 0600 "$access_file"
    unset seed_password
    echo "Wrote $access_file and the SecureString parameter $parameter."
    ;;

  claude-key)
    # Stores or replaces the Claude key for the CV reader. Made-up CVs only. The key
    # is typed at a hidden prompt, and never goes on a command line, into output or
    # into a file that stays. The next release puts it in the server's env file.
    require "store the Claude key in $claude_parameter"
    [[ -t 0 ]] || stop 2 'Run this in a terminal, so the key can be typed at a hidden prompt.'
    signed_in
    read -rs -p 'Claude API key (hidden): ' key
    echo
    [[ $key =~ ^[A-Za-z0-9_-]{20,200}$ ]] || { unset key; stop 2 'That does not look like an API key. Nothing changed.'; }
    if aws ssm get-parameter --name "$claude_parameter" --query Parameter.Name --output text >/dev/null 2>&1; then
      fields='{Name: $name, Value: ., Type: "SecureString", Overwrite: true}'
    else
      fields='{Name: $name, Value: ., Type: "SecureString", Tier: "Standard",
        Tags: [{Key: "project", Value: "aptura-demo"}]}'
    fi
    input=$(mktemp)
    # printf is a shell builtin, so the key never appears in a process list.
    printf '%s' "$key" | jq -Rs --arg name "$claude_parameter" "$fields" >"$input"
    unset key
    status=0
    aws ssm put-parameter --cli-input-json "file://$input" >/dev/null || status=$?
    rm -f "$input"
    ((status == 0)) || stop 6 'Could not store the key. Nothing else changed.'
    echo "Stored the SecureString $claude_parameter. Run release to use it."
    ;;

  resend-key)
    # Stores or replaces the Resend key and the one inbox every email is redirected to.
    # Both are typed at hidden prompts and never go on a command line, into output or into
    # a file that stays. The next release switches email to Resend when both are present.
    require "store the Resend key in $resend_parameter"
    [[ -t 0 ]] || stop 2 'Run this in a terminal, so the key can be typed at a hidden prompt.'
    signed_in
    read -rs -p 'Resend API key (hidden, Enter keeps the stored one): ' key
    echo
    if [[ -z $key ]]; then
      aws ssm get-parameter --name "$resend_parameter" --query Parameter.Name --output text >/dev/null 2>&1 ||
        stop 2 "There is no stored key in $resend_parameter. Nothing changed."
    elif [[ ! $key =~ ^re_[A-Za-z0-9_]{10,200}$ ]]; then
      unset key
      stop 2 'That does not look like a Resend key. Nothing changed.'
    fi
    read -rs -p 'Inbox that receives every demo email (hidden): ' redirect
    echo
    [[ $redirect =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] ||
      { unset key redirect; stop 2 'That does not look like an email address. Nothing changed.'; }
    store() {
      local name=$1 value=$2 fields input status=0
      if aws ssm get-parameter --name "$name" --query Parameter.Name --output text >/dev/null 2>&1; then
        fields='{Name: $name, Value: ., Type: "SecureString", Overwrite: true}'
      else
        fields='{Name: $name, Value: ., Type: "SecureString", Tier: "Standard",
          Tags: [{Key: "project", Value: "aptura-demo"}]}'
      fi
      input=$(mktemp)
      # printf is a shell builtin, so the value never appears in a process list.
      printf '%s' "$value" | jq -Rs --arg name "$name" "$fields" >"$input"
      aws ssm put-parameter --cli-input-json "file://$input" >/dev/null || status=$?
      rm -f "$input"
      return $status
    }
    if [[ -n $key ]]; then
      store "$resend_parameter" "$key" || { unset key redirect; stop 6 'Could not store the key. Nothing else changed.'; }
    fi
    unset key
    store "$redirect_parameter" "$redirect" || { unset redirect; stop 6 'Stored the key, but not the redirect address. Email stays unsent.'; }
    unset redirect
    echo "Stored $resend_parameter and $redirect_parameter. Run release to use them."
    ;;

  deploy)
    require "deploy $stack"
    estimate
    signed_in
    [[ -s $access_file ]] || stop 4 'Run access first.'
    aws ssm get-parameter --name "$parameter" --query Parameter.Name --output text >/dev/null ||
      stop 4 'The seed password parameter is missing. Run access first.'
    template=$(mktemp)
    synth "$template"
    ami=$(aws ssm get-parameter \
      --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
      --query Parameter.Value --output text)
    prefix=$(aws ec2 describe-managed-prefix-lists \
      --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing \
      --query 'PrefixLists[0].PrefixListId' --output text)
    [[ $ami =~ ^ami-[0-9a-f]+$ && $prefix =~ ^pl-[0-9a-f]+$ ]] || stop 6 'Could not find the image or prefix list.'
    if aws cloudformation describe-stacks --stack-name "$stack" >/dev/null 2>&1; then
      stop 4 'The stack already exists. Tear it down first, or update it by hand.'
    fi
    deployed=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    stop_at=$(date -u -v+48H +%Y-%m-%dT%H:%M:00 2>/dev/null || date -u -d '+48 hours' +%Y-%m-%dT%H:%M:00)
    aws cloudformation create-change-set --stack-name "$stack" --change-set-name first \
      --change-set-type CREATE --template-body "file://$template" --capabilities CAPABILITY_IAM \
      --tags Key=project,Value=aptura-demo --parameters \
      "ParameterKey=AmiId,ParameterValue=$ami" \
      "ParameterKey=InstanceType,ParameterValue=${DEMO_INSTANCE_TYPE:-c7i-flex.large}" \
      "ParameterKey=CloudFrontPrefixListId,ParameterValue=$prefix" \
      "ParameterKey=StopAt,ParameterValue=$stop_at" >/dev/null
    rm -f "$template"
    aws cloudformation wait change-set-create-complete --stack-name "$stack" --change-set-name first
    aws cloudformation describe-change-set --stack-name "$stack" --change-set-name first \
      --query 'Changes[].ResourceChange.[Action,ResourceType,LogicalResourceId]' --output text
    aws cloudformation execute-change-set --stack-name "$stack" --change-set-name first
    printf 'deployed=%s\nserver_stops=%sZ\nteardown_by=%sZ\n' "$deployed" "$stop_at" "$stop_at" >"$deploy_file"
    aws cloudformation wait stack-create-complete --stack-name "$stack"
    echo "Deployed at $deployed. The server stops at ${stop_at}Z. Tear down by then."
    ;;

  update)
    require "update $stack"
    signed_in
    check_stack
    template=$(mktemp)
    changes=$(mktemp)
    synth "$template"
    change_set="site-login-$(date -u +%Y%m%d%H%M%S)"
    aws cloudformation create-change-set --stack-name "$stack" --change-set-name "$change_set" \
      --change-set-type UPDATE --template-body "file://$template" --capabilities CAPABILITY_IAM \
      --parameters \
      'ParameterKey=AmiId,UsePreviousValue=true' \
      'ParameterKey=InstanceType,UsePreviousValue=true' \
      'ParameterKey=CloudFrontPrefixListId,UsePreviousValue=true' \
      'ParameterKey=StopAt,UsePreviousValue=true' >/dev/null
    rm -f "$template"
    if ! aws cloudformation wait change-set-create-complete --stack-name "$stack" \
      --change-set-name "$change_set"; then
      reason=$(aws cloudformation describe-change-set --stack-name "$stack" \
        --change-set-name "$change_set" --query StatusReason --output text 2>/dev/null || true)
      if [[ $reason == *"didn't contain changes"* || $reason == *"No updates are to be performed"* ]]; then
        aws cloudformation delete-change-set --stack-name "$stack" --change-set-name "$change_set" \
          2>/dev/null || true
        rm -f "$changes"
        echo 'The stack is already up to date.'
        exit 0
      fi
      rm -f "$changes"
      stop 6 "The update change set failed: $reason"
    fi
    aws cloudformation describe-change-set --stack-name "$stack" --change-set-name "$change_set" \
      --output json >"$changes"
    jq -r '.Changes[]?.ResourceChange | [.Action, .Replacement // "", .ResourceType, .LogicalResourceId] | @tsv' "$changes"
    # Changing the function makes CloudFormation re-check everything that reads the
    # distributions' attributes. Those show as Dynamic and can say Conditional, but the
    # template for them is unchanged. Adding resources is fine. Refused: removing any
    # resource but the edge function and store or the retired Claude-only egress (two
    # routes and the server's Elastic IP, replaced by the NAT gateway), any replacement, and
    # any direct (Static)
    # change that could recreate a resource. A direct in-place edit is allowed only on the
    # security groups, the IAM roles, and the release document, which CloudFormation
    # updates with a new version (UpdateMethod NewVersion) instead of replacing it.
    if jq -e '
      def edge: .ResourceType == "AWS::CloudFront::Function" or .ResourceType == "AWS::CloudFront::KeyValueStore";
      def retired: .Action == "Remove" and
        (.LogicalResourceId as $id | ["ClaudeRoute1", "ClaudeRoute2", "ServerAddress", "ServerAddressAssociation"] | index($id) != null);
      def document: .ResourceType == "AWS::SSM::Document";
      def in_place: .ResourceType as $type |
        ["AWS::EC2::SecurityGroup", "AWS::IAM::Role", "AWS::SSM::Document"] | index($type) != null;
      any(.Changes[]?.ResourceChange; (edge | not) and (retired | not) and
        (.Action == "Remove" or .Replacement == "True" or
          (. as $change | any(.Details[]?; .Evaluation == "Static" and
            ((.Target.RequiresRecreation // "Never") == "Always" or
              ((.Target.RequiresRecreation // "Never") == "Conditionally" and ($change | document | not)) or
              (.ChangeSource == "DirectModification" and ($change | in_place | not)))))))' \
      "$changes" >/dev/null; then
      aws cloudformation delete-change-set --stack-name "$stack" --change-set-name "$change_set"
      rm -f "$changes"
      stop 7 'Refused the update because it could replace or remove another resource.'
    fi
    rm -f "$changes"
    aws cloudformation execute-change-set --stack-name "$stack" --change-set-name "$change_set"
    aws cloudformation wait stack-update-complete --stack-name "$stack"
    echo "Updated $stack."
    ;;

  images)
    require 'push demo images'
    signed_in
    check_stack
    registry=$(output apiRepositoryUri)
    registry=${registry%%/*}
    aws ecr get-login-password | docker login --username AWS --password-stdin "$registry" >/dev/null
    tag=$(git -C "$root" rev-parse --short=12 HEAD)-$(date -u +%Y%m%d%H%M%S)
    push() {
      local name=$1 uri
      uri=$(output "${name}RepositoryUri")
      docker tag "$2" "$uri:$tag"
      docker push -q "$uri:$tag" >/dev/null
      aws ecr describe-images --repository-name "aptura-demo/$name" --image-ids "imageTag=$tag" \
        --query 'imageDetails[0].imageDigest' --output text
    }
    for name in api worker; do
      (cd "$root" && heavy docker build -q --platform linux/amd64 -t "aptura-demo-$name:local" \
        -f "apps/$name/Dockerfile" . >/dev/null)
    done
    heavy docker pull -q --platform linux/amd64 "$pgvector" >/dev/null
    {
      echo "api=$(push api aptura-demo-api:local)"
      echo "worker=$(push worker aptura-demo-worker:local)"
      echo "postgres=$(push postgres "$pgvector")"
    } >"$images_file"
    docker logout "$registry" >/dev/null
    grep -Eq '^api=sha256:[0-9a-f]{64}$' "$images_file" || stop 6 'Image push failed.'
    cat "$images_file"
    ;;

  release | seed)
    if [[ $reset == true ]]; then
      require "reset and seed $stack"
    else
      require "$command $stack"
    fi
    signed_in
    check_stack
    instance=$(output ServerId)
    # Waits for one SSM command and prints its output. Fails unless it succeeded.
    wait_for() {
      local id=$1 status
      for _ in {1..170}; do
        sleep 10
        status=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
          --query Status --output text 2>/dev/null) || continue
        case $status in
          Success)
            aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
              --query StandardOutputContent --output text
            return 0
            ;;
          Pending | InProgress | Delayed) ;;
          *) break ;;
        esac
      done
      aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
        --query '{Status: Status, Code: ResponseCode, Output: StandardOutputContent, Error: StandardErrorContent}' >&2
      return 1
    }
    run_document() {
      local id
      id=$(aws ssm send-command --document-name aptura-demo-release --instance-ids "$instance" \
        --parameters "Action=$1,ApiDigest=$api,WorkerDigest=$worker,PostgresDigest=$postgres" \
        --query Command.CommandId --output text)
      wait_for "$id" >/dev/null || exit 1
      echo "$1 finished"
    }
    api='' worker='' postgres=''
    digests_ok() {
      [[ $api =~ ^sha256:[0-9a-f]{64}$ && $worker =~ ^sha256:[0-9a-f]{64}$ && $postgres =~ ^sha256:[0-9a-f]{64}$ ]]
    }
    if [[ $reset == true ]]; then
      # Re-release and seed the app that is running now, not an older local image list.
      postgres=$(aws ecr describe-images --repository-name aptura-demo/postgres \
        --query 'sort_by(imageDetails, &imagePushedAt)[-1].imageDigest' --output text)
      [[ $postgres =~ ^sha256:[0-9a-f]{64}$ ]] || stop 6 'Could not find the postgres image. Nothing changed.'
      parameters=$(mktemp)
      jq -n --arg script "$(base64 <"$demo/host/reseed.sh" | tr -d '\n')" \
        '{commands: ["printf %s \($script | @sh) | base64 -d > /opt/aptura/reseed.sh",
          "chmod 0700 /opt/aptura/reseed.sh", "/opt/aptura/reseed.sh"]}' >"$parameters"
      id=$(aws ssm send-command --document-name AWS-RunShellScript --instance-ids "$instance" \
        --comment 'aptura demo database reset' --parameters "file://$parameters" \
        --query Command.CommandId --output text)
      rm -f "$parameters"
      result=$(wait_for "$id") || stop 1 'The reset failed. The seed did not run.'
      read -r _ api worker < <(grep "^digests " <<<"$result") || true
      digests_ok || stop 6 'The reset did not report the running digests. The seed did not run.'
      echo "reset finished"
      run_document release
    else
      # shellcheck disable=SC1090
      source "$images_file"
    fi
    digests_ok || stop 6 'The image digests are missing or malformed.'
    run_document "$command"
    ;;

  reset)
    ((${#reset_args[@]} > 0)) ||
      stop 2 'usage: live.sh reset --region us-east-1 [--confirm "reset aptura-demo-app"] -- --all-demo [--yes]'
    applying=0
    for arg in "${reset_args[@]}"; do
      [[ $arg != *$'\n'* && $arg != *$'\r'* && -n $arg ]] || stop 2 'Reset arguments must be one-line values.'
      [[ $arg != --yes ]] || applying=1
    done
    # A dry run changes nothing, so only an applied reset needs the phrase.
    ((applying == 0)) || require "reset $stack"
    signed_in
    check_stack
    # The arguments go as base64 of a JSON list, so nothing in them reaches a shell.
    # demo-reset.sh checks the list again on the server.
    encoded=$(jq -cn '$ARGS.positional' --args -- "${reset_args[@]}" | base64 | tr -d '\n')
    ((${#encoded} <= 4096)) || stop 2 'The reset arguments are too long.'
    instance=$(output ServerId)
    parameters=$(mktemp)
    jq -cn --arg script "$(base64 <"$demo/host/demo-reset.sh" | tr -d '\n')" --arg args "$encoded" \
      '{commands: ["printf %s \($script | @sh) | base64 -d > /opt/aptura/demo-reset.sh",
        "chmod 0700 /opt/aptura/demo-reset.sh", "/opt/aptura/demo-reset.sh \($args | @sh)"]}' \
      >"$parameters"
    id=$(aws ssm send-command --document-name AWS-RunShellScript --instance-ids "$instance" \
      --comment 'aptura demo:reset' --parameters "file://$parameters" \
      --query Command.CommandId --output text)
    rm -f "$parameters"
    for _ in {1..60}; do
      sleep 5
      status=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
        --query Status --output text 2>/dev/null) || continue
      case $status in
        Success)
          aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
            --query StandardOutputContent --output text
          exit 0
          ;;
        Pending | InProgress | Delayed) ;;
        *) break ;;
      esac
    done
    aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
      --query '{Status: Status, Code: ResponseCode, Output: StandardOutputContent, Error: StandardErrorContent}'
    exit 1
    ;;

  sites)
    require "publish $stack sites"
    signed_in
    check_stack
    for app in expert ops; do
      (cd "$root" && heavy pnpm --filter "@aptura/$app" run build >/dev/null)
    done
    expert_url=$(output ExpertUrl)
    ops_url=$(output OpsUrl)
    for site in Expert Ops; do
      app=$(tr '[:upper:]' '[:lower:]' <<<"$site")
      dist=$(mktemp -d)
      cp -R "$root/apps/$app/dist/." "$dist/"
      if [[ $site == Expert ]]; then
        node "$root/infra/lib/demo/banner.ts" "$dist/index.html" "$ops_url" ops
      else
        node "$root/infra/lib/demo/banner.ts" "$dist/index.html" "$expert_url" expert
      fi
      bucket=$(output "${site}BucketName")
      aws s3 cp --only-show-errors --recursive "$dist/assets/" "s3://$bucket/assets/" \
        --cache-control 'public, max-age=31536000, immutable'
      aws s3 cp --only-show-errors "$dist/index.html" "s3://$bucket/index.html" \
        --content-type 'text/html; charset=utf-8' --cache-control 'no-store'
      rm -rf "$dist"
    done
    store=$(output ReviewersArn)
    if [[ $store == None || -z $store || ! -s $access_file ]] ||
      ! grep -q '^- User: reviewer-' "$access_file"; then
      echo 'Published both sites. No site login is configured.'
      exit 0
    fi
    login=$(sed -n 's/^- User: //p;s/^- Password: //p' "$access_file" | paste -sd: -)
    reviewer=${login%%:*}
    hash=$(printf '%s' "$login" | shasum -a 256 | cut -d' ' -f1)
    unset login
    etag=$(aws cloudfront-keyvaluestore describe-key-value-store --kvs-arn "$store" --query ETag --output text)
    aws cloudfront-keyvaluestore put-key --kvs-arn "$store" --key "$reviewer" --value "$hash" \
      --if-match "$etag" >/dev/null
    echo 'Published both sites and the reviewer login.'
    ;;

  smoke)
    signed_in
    check_stack
    failed=0
    headers=$(mktemp)
    body=$(mktemp)
    request() {
      curl -sS -D "$headers" -o "$body" -w '%{http_code}' "$1"
    }
    no_challenge() {
      ! grep -qi '^www-authenticate:' "$headers"
    }
    for site in Expert Ops; do
      url=$(output "${site}Url")
      code=$(request "$url/") || code=000
      if [[ $code == 200 ]] && grep -q 'Demo: use made-up data only' "$body" && no_challenge; then
        echo "$site /: 200, banner present, no Basic-auth challenge"
      else
        echo "$site /: FAILED (HTTP $code, banner or headers wrong)"; failed=1
      fi
      code=$(request "$url/api/trpc/auth.me") || code=000
      if [[ $code == 200 ]] && grep -q '"user":null' "$body" && no_challenge; then
        echo "$site auth.me: 200, signed out, no Basic-auth challenge"
      else
        echo "$site auth.me: FAILED (HTTP $code, body or headers wrong)"; failed=1
      fi
      code=$(request "$url/sign-in") || code=000
      if [[ $code == 200 ]] && no_challenge; then
        echo "$site /sign-in: 200, SPA rewrite works, no Basic-auth challenge"
      else
        echo "$site /sign-in: FAILED (HTTP $code or headers wrong)"; failed=1
      fi
    done
    rm -f "$headers" "$body"
    echo "Expert: $(output ExpertUrl)"
    echo "Ops:    $(output OpsUrl)"
    exit "$failed"
    ;;

  status)
    signed_in
    aws cloudformation describe-stacks --stack-name "$stack" \
      --query 'Stacks[0].[StackStatus,CreationTime]' --output text || echo 'No demo stack.'
    aws ec2 describe-instances --filters Name=tag:project,Values=aptura-demo --output table \
      --query 'Reservations[].Instances[].[InstanceId,InstanceType,State.Name]'
    [[ ! -s $deploy_file ]] || cat "$deploy_file"
    echo 'Check Billing > Bills and Billing > Credits too. Billing is hours behind.'
    ;;

  teardown)
    require "delete $stack and all its data"
    signed_in
    if aws cloudformation describe-stacks --stack-name "$stack" >/dev/null 2>&1; then
      check_stack
      stack_id=$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].StackId' --output text)
      resources=$(aws cloudformation list-stack-resources --stack-name "$stack_id" --output json)
      jq -e '.NextToken == null' <<<"$resources" >/dev/null || stop 4 'The list is incomplete.'
      server=$(jq -r '[.StackResourceSummaries[] | select(.ResourceType == "AWS::EC2::Instance") | .PhysicalResourceId // empty][0] // ""' <<<"$resources")
      if [[ -n $server ]]; then
        aws ec2 stop-instances --instance-ids "$server" >/dev/null || true
        aws ec2 wait instance-stopped --instance-ids "$server" || true
        aws ec2 modify-instance-attribute --instance-id "$server" --no-disable-api-termination
      fi
      while IFS= read -r bucket; do
        [[ -n $bucket ]] || continue
        tags=$(aws s3api get-bucket-tagging --bucket "$bucket" --output json)
        jq -e 'any(.TagSet[]?; .Key == "project" and .Value == "aptura-demo")' <<<"$tags" >/dev/null ||
          stop 4 "$bucket does not have the demo tag. Stopped."
        aws s3 rm --only-show-errors --recursive "s3://$bucket"
      done < <(jq -r '.StackResourceSummaries[] | select(.ResourceType == "AWS::S3::Bucket") | .PhysicalResourceId // empty' <<<"$resources")
      aws cloudformation delete-stack --stack-name "$stack_id"
      aws cloudformation wait stack-delete-complete --stack-name "$stack_id"
      echo "Deleted $stack."
    else
      echo "No stack $stack."
    fi
    aws ssm delete-parameter --name "$parameter" 2>/dev/null && echo "Deleted $parameter." || true
    aws ssm delete-parameter --name "$claude_parameter" 2>/dev/null && echo "Deleted $claude_parameter." || true
    aws ssm delete-parameter --name "$resend_parameter" 2>/dev/null && echo "Deleted $resend_parameter." || true
    aws ssm delete-parameter --name "$redirect_parameter" 2>/dev/null && echo "Deleted $redirect_parameter." || true
    account=$(aws sts get-caller-identity --query Account --output text)
    aws budgets delete-budget --account-id "$account" --budget-name "$budget" 2>/dev/null &&
      echo "Deleted budget $budget." || true
    unset account
    rm -f "$images_file"
    echo "Delete $access_file once you no longer need it. Then run status and check Billing."
    ;;
esac

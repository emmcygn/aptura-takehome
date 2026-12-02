# shellcheck shell=bash
# Shared by the demo scripts. They use whichever AWS sign-in the person already has.
# They never read, print or store it. The account number is only shown in the terminal.
set -euo pipefail
export AWS_PAGER=''
# shellcheck disable=SC2034 # The scripts that load this file use both names.
app_stack=aptura-demo-app
# shellcheck disable=SC2034
bootstrap_stack=aptura-demo-bootstrap

stop() {
  echo "$2" >&2
  exit "$1"
}

# Every answer must come from a person at a terminal. There is no way to skip this.
ask() {
  [[ -t 0 && -t 1 ]] || stop 2 'Run this yourself, in a terminal.'
  IFS= read -r -p "$1 " "$2"
}

check_region() {
  [[ $# -eq 1 && $1 =~ ^[a-z]{2}-[a-z]+-[0-9]$ ]] || stop 2 "usage: $(basename "$0") <region>"
  export AWS_REGION=$1 AWS_DEFAULT_REGION=$1
}

check_account() {
  local typed actual again
  ask 'Type the AWS account number you mean to use:' typed
  [[ $typed =~ ^[0-9]{12}$ ]] || stop 3 'That is not an account number.'
  actual=$(aws sts get-caller-identity --query Account --output text)
  [[ $actual == "$typed" ]] || stop 3 'You are signed in to a different account. Nothing changed.'
  echo "Account $actual, region $AWS_REGION" >/dev/tty
  ask 'Type the region again:' again
  [[ $again == "$AWS_REGION" ]] || stop 3 'The regions do not match. Nothing changed.'
}

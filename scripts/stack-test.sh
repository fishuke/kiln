#!/usr/bin/env bash
# Runs Kiln end to end on this machine the way a server runs it: the API process, real Claude Code agents in Docker
# sandboxes behind the egress proxy, a Simple factory, a task filed through the API, and a pull request with evidence.
# The repository is a local git one; nothing is pushed anywhere. Costs a few dollars of model usage.
#
#   pnpm test:stack                                  # Bedrock through your AWS profile, or a Claude token if one is set
#   KILN_LIVE_AWS_PROFILE=<profile> pnpm test:stack  # Bedrock through that AWS profile (default: AWS_PROFILE)
#   pnpm test:stack -t "small bug"                   # one case; extra arguments go to vitest
#   KILN_STACK_URL=https://kiln.example.com KILN_STACK_TOKEN=… KILN_STACK_FACTORY=smoke pnpm test:stack
#                                                    # a Kiln that is already deployed (or put the three in .env.stack.local)
#   pnpm test:stack seed <folder>                    # write the sample shop into that deployed Kiln's test repository
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "✗ $*" >&2; exit 1; }
ok() { echo "✓ $*"; }
IMAGE="${KILN_RUNNER_IMAGE:-kiln-runner-node:local}"

# `pnpm test:stack seed <folder>` writes the sample shop the test works on, for the test repository of a deployed Kiln.
if [ "${1:-}" = "seed" ]; then
  [ -n "${2:-}" ] || fail "Give the folder to write the sample shop to: pnpm test:stack seed <folder>"
  KILN_SEED_DIR="$2" node --import tsx scripts/stack-seed.ts
  exit 0
fi

# A deployed Kiln: nothing to start here. The token and URL may live in .env.stack.local (not committed).
if [ -f .env.stack.local ]; then set -a; . ./.env.stack.local; set +a; fi
if [ -n "${KILN_STACK_URL:-}" ]; then
  [ -n "${KILN_STACK_TOKEN:-}" ] || fail "KILN_STACK_TOKEN is not set. Create an API token in Kiln that may send to the test factory and put it in .env.stack.local."
  ok "deployed Kiln at $KILN_STACK_URL, factory ${KILN_STACK_FACTORY:-web}"
  [ -d node_modules ] || pnpm install --frozen-lockfile
  echo "Running the live stack test against the deployed Kiln. Each task takes a few minutes."
  KILN_LIVE_STACK=1 pnpm exec vitest run e2e/stack-live.test.ts "$@"
  exit $?
fi

command -v git >/dev/null || fail "git not found."
docker info >/dev/null 2>&1 || fail "Docker is not running. Start Docker Desktop and try again."
ok "docker"

# The runner image carries the agent CLIs. Build it when it is missing; KILN_STACK_REBUILD=1 builds it again.
if [ "${KILN_STACK_REBUILD:-}" = "1" ] || ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  [ "$IMAGE" = "kiln-runner-node:local" ] || fail "Runner image $IMAGE not found. Pull or build it first."
  echo "Building the runner image $IMAGE (a few minutes)…"
  docker build -q -t "$IMAGE" runners/images/node >/dev/null || fail "Could not build the runner image."
fi
docker run --rm "$IMAGE" sh -c 'command -v claude && command -v playwright-mcp' >/dev/null 2>&1 || fail "Runner image $IMAGE has no claude or playwright-mcp."
ok "runner image $IMAGE"

docker compose up -d egress-proxy >/dev/null 2>&1 || fail "Could not start the sandbox egress proxy: docker compose up -d --build egress-proxy"
[ -n "$(docker ps -q --filter label=kiln.egress-proxy=1 --filter network=kiln-egress)" ] || fail "The egress proxy is not running on the kiln-egress network."
ok "egress proxy"

# Model credentials: a Claude token or API key that is already set, else short-lived Bedrock keys from an AWS profile.
if [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}${AWS_ACCESS_KEY_ID:-}" ]; then
  command -v aws >/dev/null || fail "No model credentials. Set CLAUDE_CODE_OAUTH_TOKEN (from: claude setup-token), or install the AWS CLI for Bedrock."
  profile="${KILN_LIVE_AWS_PROFILE:-${AWS_PROFILE:-}}"
  [ -n "$profile" ] || fail "No model credentials. Set KILN_LIVE_AWS_PROFILE to an AWS profile that may use Bedrock, or CLAUDE_CODE_OAUTH_TOKEN (from: claude setup-token)."
  if ! aws sts get-caller-identity --profile "$profile" >/dev/null 2>&1; then
    echo "Signing in to AWS for profile $profile (a browser page opens)…"
    aws sso login --profile "$profile" >/dev/null || fail "AWS sign-in failed for profile $profile."
  fi
  eval "$(aws configure export-credentials --profile "$profile" --format env)" || fail "Could not get credentials for AWS profile $profile."
  export AWS_REGION="${AWS_REGION:-$(aws configure get region --profile "$profile" || echo eu-central-1)}"
  ok "Bedrock through AWS profile $profile in $AWS_REGION"
else
  ok "model credentials from the environment"
fi

[ -d node_modules ] || pnpm install --frozen-lockfile
echo "Running the live stack test. Each task takes a few minutes."
KILN_LIVE_STACK=1 pnpm exec vitest run e2e/stack-live.test.ts "$@"

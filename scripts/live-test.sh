#!/usr/bin/env bash
# Runs the Simple factory pipeline end to end on this machine with a real Claude Code agent:
# a small bug fix, a small refactor and a visible change with a video, each ending in a pull request,
# plus a question the agent asks and a person answers. The agent works in temp folders on this machine
# against local git repositories; nothing is pushed anywhere. Costs a few dollars of model usage.
#
#   pnpm test:live                      # your Claude login (run `claude` once to sign in)
#   CLAUDE_CODE_USE_BEDROCK=1 AWS_REGION=eu-central-1 KILN_LIVE_MODEL=<Bedrock model id> pnpm test:live
#   pnpm test:live -t "small bug"       # one case; extra arguments go to vitest
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "✗ $*" >&2; exit 1; }
ok() { echo "✓ $*"; }

command -v git >/dev/null || fail "git not found."
command -v claude >/dev/null || fail "Claude Code CLI not found. Install it with: npm i -g @anthropic-ai/claude-code, then run claude once to sign in."
ok "claude $(claude --version 2>/dev/null | head -1)"

# The video case records the page with Playwright. Let a global install count.
export NODE_PATH="${NODE_PATH:+$NODE_PATH:}$(npm root -g)"
node -e "require('playwright')" 2>/dev/null || fail "Playwright not found. Install it with: npm i -g playwright && npx playwright install chromium"
node -e "require('playwright').chromium.launch().then(b => b.close())" >/dev/null 2>&1 || fail "Playwright has no Chromium. Run: npx playwright install chromium"
ok "playwright with chromium"

if ! claude -p "Reply with OK" ${KILN_LIVE_MODEL:+--model "$KILN_LIVE_MODEL"} >/dev/null 2>&1; then
  fail "claude could not answer${KILN_LIVE_MODEL:+ with model $KILN_LIVE_MODEL}. Sign in by running claude, or for Bedrock set CLAUDE_CODE_USE_BEDROCK=1, AWS_REGION, AWS credentials and KILN_LIVE_MODEL."
fi
ok "claude answers${KILN_LIVE_MODEL:+ with $KILN_LIVE_MODEL}"

[ -d node_modules ] || pnpm install --frozen-lockfile
echo "Running the live pipeline. This takes a few minutes."
KILN_LIVE_CLAUDE=1 pnpm exec vitest run e2e/live-factory-pipeline.test.ts e2e/live-session-question.test.ts "$@"

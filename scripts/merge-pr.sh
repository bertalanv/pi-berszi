#!/usr/bin/env bash
# merge-pr.sh — thin wrapper so the guard's hint works verbatim in this repo.
#
# The bigpowers guard (extensions/omp-hooks.ts) blocks `gh pr merge` and
# tells the agent to `bash scripts/merge-pr.sh <pr-number>`. This repo does
# not vendor the bigpowers scripts, so delegate to the installed copy:
# it classifies the PR by specs/risk-paths.yaml (read from the base
# branch), waits for the `local-preflight` commit status, and merges
# low/medium tiers with --squash. High tiers exit 3 with the pinned
# command for a human to run.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="$REPO_ROOT/node_modules/bigpowers/scripts/merge-pr.sh"
if [ ! -x "$TARGET" ]; then
  echo "merge-pr: $TARGET not found - run 'npm install' first" >&2
  exit 1
fi
exec "$TARGET" "$@"

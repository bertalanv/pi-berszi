#!/usr/bin/env bash
# local-preflight.sh — the merge gate (CI on demand, local).
#
# GitHub Actions deliberately does not run on PRs here (paid credits).
# Instead, before an agent merges, it runs this script on the PR's head
# commit in a fresh detached worktree, then posts the result as a
# `local-preflight` commit status via `gh api` (free metadata, no
# Actions minutes). `gh pr checks` reports commit statuses, so
# scripts/merge-pr.sh (bigpowers) sees it as a real check.
#
# The result binds to one commit: the worktree is created from the
# resolved SHA and removed afterwards, so edits made after the run
# cannot be smuggled in under a green status.
#
# usage: scripts/local-preflight.sh [<ref>] [--no-status]
#   <ref>        commit to test (default HEAD; use the PR head SHA)
#   --no-status  do not post the commit status (e.g. an unpushed commit)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REF="HEAD"
POST_STATUS=1
for arg in "$@"; do
  case "$arg" in
    --no-status) POST_STATUS=0 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    -*) echo "local-preflight: unknown option $arg" >&2; exit 64 ;;
    *) REF="$arg" ;;
  esac
done

command -v gh >/dev/null || echo "local-preflight: WARN: gh not found - status will not be posted"
command -v node >/dev/null || { echo "local-preflight: node is required" >&2; exit 1; }

SHA="$(git -C "$REPO_ROOT" rev-parse --verify "$REF^{commit}")"
SHORT="${SHA:0:12}"
WORK_BASE="${LOCAL_PREFLIGHT_DIR:-${TMPDIR:-/tmp}/pi-berszi-local-preflight}"
WT="$WORK_BASE/$SHORT-$$"
LOG="$WORK_BASE/$SHORT-$$.log"
HOST="$(hostname)"
SLUG="$(git -C "$REPO_ROOT" remote get-url origin | sed -E 's#(\.git)?$##; s#^.*github\.com[:/]##')"
mkdir -p "$WORK_BASE"

log() { printf '[local-preflight] %s\n' "$*"; }

post_status() { # <state> <description>
  [ "$POST_STATUS" = 1 ] || return 0
  command -v gh >/dev/null || return 0
  local try ok=0
  for try in 1 2 3; do
    if gh api -X POST "repos/$SLUG/statuses/$SHA" \
        -f state="$1" -f context=local-preflight -f description="$2" >/dev/null 2>&1; then
      ok=1; break
    fi
    sleep $((try * 3))
  done
  [ "$ok" = 1 ] || log "WARN: posting $1 commit status failed (is $SHORT pushed? does gh have write access?)"
}

FINISHED=0
cleanup() {
  [ "$FINISHED" = 1 ] || post_status error "local preflight interrupted on $HOST"
  git -C "$REPO_ROOT" worktree remove --force "$WT" >/dev/null 2>&1 || true
}
trap cleanup EXIT

log "testing $SHORT ($REF) on $HOST - log: $LOG"
post_status pending "local preflight running on $HOST"
START=$(date +%s)

git -C "$REPO_ROOT" worktree add --detach --quiet "$WT" "$SHA"

# Light by design: only what this repo actually configures.
# npm ci first: tsc and the bigpowers git dependency need node_modules.
RC=0
{
  ( cd "$WT" && npm ci --no-audit --no-fund )

  shopt -s nullglob
  TEST_FILES=( "$WT"/extensions/*.test.ts )
  if [ ${#TEST_FILES[@]} -gt 0 ]; then
    log "running node --test (${#TEST_FILES[@]} file(s))"
    ( cd "$WT" && node --test "${TEST_FILES[@]}" )
  else
    log "no extensions/*.test.ts - skipping tests"
  fi

  if [ -f "$WT/tsconfig.json" ]; then
    log "running typecheck"
    ( cd "$WT" && npx tsc --noEmit )
  else
    log "no tsconfig.json - skipping typecheck"
  fi
} 2>&1 | tee -a "$LOG" || RC=$?

if [ "$RC" -ne 0 ]; then
  FINISHED=1
  post_status failure "local preflight FAIL on $HOST - see $LOG"
  log "FAIL $SHORT (exit $RC) - log: $LOG"
  exit "$RC"
fi

ELAPSED=$(( $(date +%s) - START ))
FINISHED=1
post_status success "local preflight PASS on $HOST (${ELAPSED}s)"
log "PASS $SHORT in ${ELAPSED}s"

#!/bin/bash
# Tests for bin/friction-report. Everything lives in a sandbox: HOME, the friction wiki, the
# coach state dir and a git wiki the real wiki-commit commits into. No real queue, ledger or
# wiki is ever touched.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/friction-report"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_has() { case "$2" in *"$1"*) pass "$3" ;; *) fail "$3" "[$1] not in [$2]" ;; esac; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${SANDBOX:?}"' EXIT
export HOME="$SANDBOX/home"
export GIT_CONFIG_GLOBAL="$SANDBOX/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --file "$GIT_CONFIG_GLOBAL" user.name "Test"
git config --file "$GIT_CONFIG_GLOBAL" user.email "test@example.invalid"
git config --file "$GIT_CONFIG_GLOBAL" init.defaultBranch main
export WIKI_DIR="$SANDBOX/home/wiki"
export FRICTION_WIKI="$WIKI_DIR/work/friction"
export COACH_STATE_DIR="$SANDBOX/state/coach"
export WIKI_COMMIT="$TEST_DIR/wiki-commit"
Q="$COACH_STATE_DIR/queue"
TODAY="$(date +%F)"
REPORT="$FRICTION_WIKI/reports/$TODAY.md"

mkdir -p "$FRICTION_WIKI" "$Q" "$COACH_STATE_DIR/logs" "$WIKI_DIR"
git -C "$WIKI_DIR" init -q
printf 'ledger\n' >"$WIKI_DIR/ledger.md"

mkentry() { # id status safety eli5(0|1)
  cat >"$FRICTION_WIKI/$1.md" <<EOT
---
id: $1
signature: "tool_error:tool:sample"
class: script
status: $2
first: 2026-10-01
last: 2026-10-20
days: 2
fix:
rung: script
safety: $3
---

# $1

## Evidence
- 2026-10-20 (3×): sample — /p/a.jsonl:1

## Diagnosis
The watcher gave up too early.

## Proposal
Retry the watcher once before failing.
EOT
  if [ "$4" = 1 ]; then
    cat >>"$FRICTION_WIKI/$1.md" <<'EOT'

## ELI5
What went wrong: the watcher timed out and the day stalled.
Why: the health check had no retry, so one slow answer ended the watch.
Suggested fix: retry the health check once before giving up.
Fixable: yes
EOT
  fi
}

mkqueue() { # id state json-extras
  jq -nc --arg id "$1" --arg st "$2" --arg t "2026-10-20T08:00:00Z" \
    "{id: \$id, repo: \"dotfiles\", approved_safety: false, queued_at: \$t, state: \$st,
      branch: \"coach-\$id\", worktree: null, test_cmd: null, mr: null, head: null,
      tested: null, fix: null, reason: null, updated_at: \$t} + $3" >"$Q/$1.json"
}

mkentry F-901 landed false 1
mkentry F-902 failed false 0
mkentry F-903 proposed true 1
mkentry F-904 offered true 0
mkentry F-905 landing false 1
mkqueue F-901 landed '{"fix": "abc1234..def5678", "test_cmd": "bash bin/watch.test.sh && bash bin/day.test.sh", "tested": "def5678", "head": "def5678"}'
mkqueue F-902 failed '{"test_cmd": "bash bin/watch.test.sh", "reason": "tests failed on the rebased branch: bash bin/watch.test.sh (log: /l/F-902.land.log)"}'
mkqueue F-903 held '{"reason": "needs the user: touches a safety control: bin/watch-guard; needs an approved safety suggestion"}'
mkqueue F-905 running '{"pid": null}'
: >"$COACH_STATE_DIR/logs/F-901.job.log"
: >"$COACH_STATE_DIR/logs/F-901.land.log"
git -C "$WIKI_DIR" add -A && git -C "$WIKI_DIR" commit -qm fixtures

snapshot() { find "$Q" "$FRICTION_WIKI" -type f ! -path "$FRICTION_WIKI/reports/*" -exec shasum {} \; | sort; }
before="$(snapshot)"

out="$("$SCRIPT" 2>"$SANDBOX/stderr")"; rc=$?
assert_eq 0 "$rc" "exits 0"
assert_eq "$REPORT" "$(tail -1 <<<"$out")" "prints the report path"
r="$(cat "$REPORT" 2>/dev/null)"

assert_has "What went wrong: the watcher timed out and the day stalled." "$r" "ELI5 what"
assert_has "Why: the health check had no retry" "$r" "ELI5 why"
assert_has "Suggested fix: retry the health check once before giving up." "$r" "ELI5 suggested fix"
assert_has "Fixable: yes" "$r" "ELI5 fixable"
assert_has "abc1234..def5678" "$r" "the fix diff range"
assert_has 'bash bin/watch.test.sh && bash bin/day.test.sh' "$r" "the test command"
assert_has "passed at def5678" "$r" "the test result"
assert_has "tests failed on the rebased branch" "$r" "the failed entry's reason"
assert_has "F-903 · held" "$r" "the held entry"
assert_has "touches a safety control: bin/watch-guard" "$r" "the held reason"
assert_has "F-904: safety change awaiting the owner's yes" "$r" "a safety entry waiting outside the queue"
assert_has "F-905 · running" "$r" "an in-flight job"
assert_has "job $COACH_STATE_DIR/logs/F-901.job.log" "$r" "the job log path"
assert_has "land $COACH_STATE_DIR/logs/F-901.land.log" "$r" "the land log path"
assert_has "- What: Retry the watcher once before failing." "$r" "no ELI5 block falls back to the proposal"
case "$r" in *"### F-901"*"### F-902"*"### F-903"*"### F-905"*) pass "landed, failed, held before in flight" ;;
  *) fail "landed, failed, held before in flight" "order wrong" ;; esac

assert_eq "$before" "$(snapshot)" "read-only: queue and F-files unchanged"
assert_eq "" "$(git -C "$WIKI_DIR" status --porcelain)" "the wiki commit took the report"
assert_has "friction report $TODAY" "$(git -C "$WIKI_DIR" log -1 --format=%s)" "committed via wiki-commit"
assert_eq "work/friction/reports/$TODAY.md" "$(git -C "$WIKI_DIR" show --name-only --format= HEAD | tail -1)" "only the report file committed"

# an empty queue still reports, with nothing in it
rm -f "$Q"/F-*.json
"$SCRIPT" >/dev/null 2>&1
assert_has "Nothing in the fix queue." "$(cat "$REPORT")" "empty queue reports nothing"
assert_has "F-904: safety change awaiting the owner's yes" "$(cat "$REPORT")" "held safety items survive an empty queue"

# --by: the author follows the harness that launched the session (a changed report so
# wiki-commit makes a new commit; an identical one is "nothing to commit")
mkqueue F-902 failed '{"reason": "author check"}'
"$SCRIPT" --by claude >/dev/null 2>&1
assert_has "Agent-edit: claude" "$(git -C "$WIKI_DIR" log -1 --format=%B)" "--by claude reaches wiki-commit"
rm -f "$Q"/F-*.json
"$SCRIPT" >/dev/null 2>&1
assert_has "Agent-edit: pi" "$(git -C "$WIKI_DIR" log -1 --format=%B)" "the default author is pi"
"$SCRIPT" --by bogus >/dev/null 2>&1; assert_eq 2 "$?" "a bad --by is refused"
"$SCRIPT" --by >/dev/null 2>&1; assert_eq 2 "$?" "--by without a value is refused"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

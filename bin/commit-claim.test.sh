#!/bin/bash
# Tests for bin/commit-claim with real Git repositories in a temporary sandbox.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/commit-claim"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL+1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${SANDBOX:?}"' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com

REPO="$SANDBOX/repo"
git init -q "$REPO"
git -C "$REPO" commit -q --allow-empty -m first
FIRST=$(git -C "$REPO" rev-parse HEAD)
git -C "$REPO" commit -q --allow-empty -m second
HEAD=$(git -C "$REPO" rev-parse HEAD)
git -C "$REPO" worktree add -q -b old "$SANDBOX/old" "$FIRST"

run() { "$SCRIPT" "$@" 2>&1; }

echo "commit-claim"
out=$(run "$REPO" "$HEAD"); rc=$?
assert_eq "0" "$rc" "current HEAD full SHA accepted"
assert_contains "$out" "is worktree HEAD $HEAD" "success names the resolved commit"

out=$(run "$REPO" "${HEAD:0:10}"); rc=$?
assert_eq "0" "$rc" "current HEAD short SHA accepted"
assert_contains "$out" "is worktree HEAD $HEAD" "short SHA resolves to full HEAD"

out=$(run "$REPO" 87b4041e07); rc=$?
assert_eq "1" "$rc" "nonexistent reported SHA rejected"
assert_contains "$out" "does not resolve" "says the SHA is missing"

out=$(run "$REPO" "$FIRST"); rc=$?
assert_eq "1" "$rc" "valid stale SHA rejected"
assert_contains "$out" "not worktree HEAD" "says it differs from HEAD"
assert_contains "$out" "$FIRST" "names the resolved stale commit"

out=$(run "$SANDBOX/old" "$HEAD"); rc=$?
assert_eq "1" "$rc" "wrong worktree with distinct head rejected"
assert_contains "$out" "not worktree HEAD" "says it differs from that worktree's HEAD"
assert_eq "$FIRST" "$(git -C "$SANDBOX/old" rev-parse HEAD)" "the wrong worktree was not moved"

for bad in HEAD not-a-sha abc123 --help 'HEAD; touch pwned' '$(touch pwned)' ''; do
  out=$(run "$REPO" "$bad"); rc=$?
  assert_eq "1" "$rc" "invalid claim [$bad] rejected"
done
assert_eq "no" "$([ -e "$REPO/pwned" ] || [ -e "$PWD/pwned" ] && echo yes || echo no)" "untrusted claim text is not executed"

out=$(run "$SANDBOX" "$HEAD"); rc=$?
assert_eq "2" "$rc" "non-worktree path rejected"
assert_contains "$out" "not a git worktree" "says the path is not a worktree"

out=$(run "$SANDBOX/missing" "$HEAD"); rc=$?
assert_eq "2" "$rc" "missing worktree rejected"

run "$REPO" >/dev/null; assert_eq "2" "$?" "missing SHA is bad usage"
run "$REPO" "$HEAD" extra >/dev/null; assert_eq "2" "$?" "extra argument is bad usage"
run >/dev/null; assert_eq "2" "$?" "missing arguments are bad usage"

grep -q 'create_symlink "$DOTFILES_DIR/bin/commit-claim" "$HOME/.local/bin/commit-claim"' \
  "$TEST_DIR/../install.sh" \
  && pass "install.sh links commit-claim onto PATH" \
  || fail "install.sh links commit-claim onto PATH" "no create_symlink line"

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

#!/bin/bash
# Tests for bin/obligation: append-only durable work obligations.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/obligation"
PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_lacks() { case "$1" in *"$2"*) fail "$3" "[$2] unexpectedly in [$1]" ;; *) pass "$3" ;; esac; }
run() { "$SCRIPT" "$@" 2>&1; }
run_rc() { out=$("$SCRIPT" "$@" 2>&1); rc=$?; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$SANDBOX"' EXIT
export RUN_DAY_STATE_DIR="$SANDBOX/state"
STORE="$RUN_DAY_STATE_DIR/obligations.jsonl"
TODAY=$(date +%F)

echo "obligation — add validates required fields and triggers"
out=$(run add --key ECFX-1 --action 'reply to Bob' --owner user --trigger 'date:2026-01-05'); rc=$?
assert_eq 0 "$rc" "add exits 0"
assert_eq "O-1" "$out" "add prints its id"
[ -f "$STORE" ] && pass "store is created under RUN_DAY_STATE_DIR" || fail "store is created" "missing $STORE"
assert_eq "$TODAY" "$(tail -1 "$STORE" | jq -r .created)" "created defaults to today's local date"
assert_eq "O-2" "$(run add --key ECFX-2 --action 'watch pipeline' --owner external:ECFX-2 --trigger 'event:pipeline_failed:dashboard!22,ecfx-backend!9')" "event trigger with ticket and MR subjects"

out=$(run add --key ECFX-3 --action 'answer Levi' --owner main --trigger 'check: Levi replies' --check-by 2026-01-04); rc=$?
assert_eq 0 "$rc" "check trigger with --check-by is accepted"
assert_eq "O-3" "$out" "third id"

run_rc add --key K --owner o --trigger 'date:2026-01-05'; assert_eq 1 "$rc" "add without action fails"
run_rc add --key K --action a --owner '' --trigger 'date:2026-01-05'; assert_eq 1 "$rc" "add with blank owner fails"
run_rc add --key K --action a --owner o --trigger '   '; assert_eq 1 "$rc" "blank trigger rejected"
run_rc add --key K --action a --owner o --trigger 'someday'; assert_eq 1 "$rc" "unknown trigger rejected"
run_rc add --key K --action a --owner o --trigger 'event:nope:ECFX-1'; assert_eq 1 "$rc" "unknown event kind rejected"
run_rc add --key K --action a --owner o --trigger 'check: reply'; assert_eq 1 "$rc" "check trigger without --check-by rejected"
run_rc add --key K --action a --owner o --trigger 'date:2026-01-05' --check-by 2026-01-06; assert_eq 1 "$rc" "--check-by on a date trigger rejected"
run_rc add --key K --action a --owner o --trigger 'date:2026-02-30'; assert_eq 1 "$rc" "impossible date rejected"
assert_eq 3 "$(wc -l < "$STORE" | tr -d ' ')" "rejected adds append nothing"

echo "obligation — check selects open/due/overdue and --start puts them first"
out=$(run check --date 2026-01-05)
assert_contains "$out" "O-3 | key=ECFX-3 | owner=main | trigger=check: Levi replies | overdue 2026-01-04 | answer Levi" "overdue check trigger shown with id/key/owner/trigger/state/action"
assert_contains "$out" "O-1 | key=ECFX-1 | owner=user | trigger=date:2026-01-05 | due 2026-01-05 | reply to Bob" "today's date trigger shown as due"
assert_contains "$out" "O-2 | key=ECFX-2 | owner=external:ECFX-2 | trigger=event:pipeline_failed:dashboard!22,ecfx-backend!9 | due on event | watch pipeline" "event obligation stays open with due on event"
out=$(run check --date 2026-01-05 --start)
due_part=$(printf '%s\n' "$out" | awk '/^Due\/overdue:/{f=1;next} /^Open later/{f=0} f')
later_part=$(printf '%s\n' "$out" | awk '/^Open later/{f=1;next} f')
assert_contains "$due_part" "O-3" "--start shows overdue first"
assert_contains "$due_part" "O-1" "--start shows due"
assert_lacks "$due_part" "O-2" "--start keeps event obligations out of due/overdue"
assert_contains "$later_part" "O-2" "--start still lists the event obligation"

echo "obligation — done, dismiss and checkin append and validate"
run_rc done O-1 --evidence ''; assert_eq 1 "$rc" "done needs nonempty evidence"
run_rc dismiss O-1 --reason '  '; assert_eq 1 "$rc" "dismiss needs nonempty reason"
run_rc checkin O-1 --note 'not yet'; assert_eq 1 "$rc" "checkin on date trigger needs --next"
run_rc checkin O-3 --note 'not yet'; assert_eq 1 "$rc" "checkin on check trigger needs --next"
run_rc checkin O-1 --note 'not yet' --next 2026-01-07; assert_eq 0 "$rc" "date checkin with next succeeds"
run_rc checkin O-3 --note 'still waiting' --next 2026-01-08; assert_eq 0 "$rc" "check checkin with next succeeds"
run_rc checkin O-2 --note 'no pipeline event yet'; assert_eq 0 "$rc" "event checkin needs no next"
first=$(head -1 "$STORE")
run_rc done O-1 --evidence 'reply sent in Slack'; assert_eq 0 "$rc" "done with evidence succeeds"
run_rc dismiss O-2 --reason 'the user said drop it'; assert_eq 0 "$rc" "dismiss with reason succeeds"
assert_eq "$first" "$(head -1 "$STORE")" "earlier lines are never rewritten"
out=$(run done O-1 --evidence again); rc=$?
assert_eq 1 "$rc" "a later transition on a done record fails"
assert_contains "$out" "already done" "and says it is already done"
run_rc dismiss O-2 --reason again; assert_eq 1 "$rc" "a later transition on a dismissed record fails"

out=$(run list --open)
assert_lacks "$out" "O-1" "list --open hides done"
assert_lacks "$out" "O-2" "list --open hides dismissed"
assert_contains "$out" "O-3" "list --open shows open"
out=$(run check --date 2026-01-08)
assert_contains "$out" "O-3 | key=ECFX-3 | owner=main | trigger=check: Levi replies | due 2026-01-08 | answer Levi" "checkin moved check_by to the new date"
assert_lacks "$out" "O-1" "done obligation not listed as open"
assert_lacks "$out" "O-2" "dismissed obligation not listed as open"

echo "obligation — strict validation allows future items but rejects invalid open records or malformed lines"
run_rc check --date 2026-01-01 --strict; assert_eq 0 "$rc" "open future obligation passes strict"
run_rc add --key ECFX-9 --action future --owner main --trigger 'date:2027-01-01' >/dev/null; assert_eq 0 "$rc" "another future open add"
run_rc check --date 2026-01-01 --strict; assert_eq 0 "$rc" "future items are allowed by strict"
cp "$STORE" "$SANDBOX/good.jsonl"
printf '%s\n' '{"type":"add","id":"O-99","key":"K","action":"a","owner":"","trigger":"date:2026-02-01","created":"2026-01-01"}' >> "$STORE"
out=$(run check --date 2026-01-01 --strict); rc=$?
assert_eq 1 "$rc" "strict exits nonzero on an open record lacking owner"
assert_contains "$out" "lacks an owner" "strict says what is missing"
cp "$SANDBOX/good.jsonl" "$STORE"
printf '%s\n' '{"type":"add","id":"O-99","key":"K","action":"a","owner":"main","trigger":"check: reply","created":"2026-01-01"}' >> "$STORE"
run_rc check --date 2026-01-01 --strict; assert_eq 1 "$rc" "strict exits nonzero on check trigger missing check_by"
cp "$SANDBOX/good.jsonl" "$STORE"
printf '%s\n' '{"type":"add","id":"O-99","key":"K","action":"a","owner":"main","trigger":"check: reply","check_by":"2026-13-01","created":"2026-01-01"}' >> "$STORE"
run_rc check --date 2026-01-01 --strict; assert_eq 1 "$rc" "strict exits nonzero on invalid check_by date"
cp "$SANDBOX/good.jsonl" "$STORE"
printf '%s\n' '{"type":"add","id":"O-99","key":"K","action":"a","owner":"main","trigger":"date:2026-02-01","check_by":"2026-01-05","created":"2026-01-01"}' >> "$STORE"
out=$(run check --date 2026-01-01 --strict); rc=$?
assert_eq 1 "$rc" "strict exits nonzero on check_by on a date trigger"
assert_contains "$out" "check_by" "strict names the forbidden check_by"
cp "$SANDBOX/good.jsonl" "$STORE"
printf '%s\n' 'not json' >> "$STORE"
out=$(run check --date 2026-01-01 --strict); rc=$?
assert_eq 1 "$rc" "strict exits nonzero on malformed JSONL"
assert_contains "$out" "invalid JSON" "strict names the malformed line"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

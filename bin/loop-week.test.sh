#!/bin/bash
# Tests for bin/loop-week. Every source is a sandbox fixture; decide is stubbed
# on PATH, so nothing here reads the real stores or reaches the network.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/loop-week"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$SANDBOX"' EXIT
export TZ=UTC
STUBS="$SANDBOX/stubs"; FIX="$SANDBOX/fixtures"; HOME_DIR="$SANDBOX/home"
STATE="$SANDBOX/state"; PI_SUB="$SANDBOX/pi-sub"; FRICTION="$SANDBOX/friction"
WIKI="$SANDBOX/wiki"; SESSIONS="$SANDBOX/sessions"
mkdir -p "$STUBS" "$FIX" "$HOME_DIR" "$STATE/decisions" "$PI_SUB" "$FRICTION" "$WIKI/work/friction" "$SESSIONS"

cat > "$STUBS/decide" <<'STUB'
#!/bin/bash
echo "$*" >> "${FIX:?}/decide.log"
[ -n "${DECIDE_FAIL:-}" ] && exit 1
cat "${DECIDE_FIXTURE:-$FIX/decide.json}"
STUB
chmod +x "$STUBS/decide"

cat > "$FIX/decide.json" <<'JSON'
{"window_days":7,"answered":1,"median_secs":1,"p90_secs":1,"top_blocks":[],
 "days":[
  {"day":"2024-01-01","asked":99,"answered":99,"withdrawn":0,"open":0,"median_secs":5},
  {"day":"2024-01-02","asked":10,"answered":9,"withdrawn":1,"open":0,"median_secs":45},
  {"day":"2024-01-03","asked":20,"answered":20,"withdrawn":0,"open":0,"median_secs":135},
  {"day":"2024-01-04","asked":30,"answered":30,"withdrawn":0,"open":0,"median_secs":60}
 ]}
JSON

card() { # path day key [asked]
  local path=$1 day=$2 key=$3 asked=${4:-}
  mkdir -p "$(dirname "$path")"
  { echo '---'; echo "id: $(basename "$path" .md)"; [ -n "$day" ] && echo "day: $day"
    echo "key: $key"; [ -n "$asked" ] && echo "asked: $asked"; echo 'status: answered'; echo '---'; } > "$path"
}
card "$STATE/decisions/D-1.md" 2024-01-02 ECFX-100
card "$STATE/decisions/done/2024-01-02/D-2.md" 2024-01-02 ECFX-100
card "$STATE/decisions/done/2024-01-02/D-3.md" 2024-01-02 ECFX-200
card "$STATE/decisions/done/2024-01-03/D-4.md" 2024-01-03 ECFX-100
card "$STATE/decisions/done/2024-01-03/D-5.md" 2024-01-03 ECFX-050
card "$STATE/decisions/D-6.md" 2024-01-03 ECFX-050
card "$STATE/decisions/D-7.md" '' ECFX-200 2024-01-03T10:00:00Z
card "$STATE/decisions/D-8.md" 2024-01-04 ECFX-100
card "$STATE/decisions/D-9.md" 2024-01-03 ''

cat > "$STATE/obligations.jsonl" <<'JSONL'
{"type":"add","id":"O-1","key":"ECFX-1","action":"old date","owner":"main","trigger":"date:2024-01-01","created":"2024-01-01"}
{"type":"add","id":"O-2","key":"ECFX-2","action":"event","owner":"main","trigger":"event:merged:ECFX-2","created":"2024-01-01"}
{"type":"add","id":"O-3","key":"ECFX-3","action":"future check","owner":"main","trigger":"check:wait","check_by":"2099-01-01","created":"2024-01-01"}
JSONL

agent() { # id how ended [reason]
  local id=$1 how=$2 ended=$3 reason=${4:-}
  mkdir -p "$PI_SUB/$id"
  printf '{}\n' > "$PI_SUB/$id/meta.json"
  if [ -n "$reason" ]; then
    printf '{"how":"%s","reason":"%s","ended_at":"%s"}\n' "$how" "$reason" "$ended" > "$PI_SUB/$id/exit.json"
  else
    printf '{"how":"%s","ended_at":"%s"}\n' "$how" "$ended" > "$PI_SUB/$id/exit.json"
  fi
}
agent a done 2024-01-02T10:00:00Z
agent b failed 2024-01-02T11:00:00Z error
agent c failed 2024-01-03T10:00:00Z empty
agent d stopped 2024-01-03T11:00:00Z
agent e done 2024-01-01T10:00:00Z
agent f failed 2024-01-04T10:00:00Z interrupted
mkdir -p "$PI_SUB/bad"; printf '{}\n' > "$PI_SUB/bad/meta.json"; printf '{broken\n' > "$PI_SUB/bad/exit.json"

printf '%s\n' '{"ts":"2024-01-01T10:00:00Z"}' > "$FRICTION/2024-01-01.jsonl"
printf '%s\n' '{"ts":"2024-01-02T10:00:00Z"}' '{"ts":"2024-01-02T11:00:00Z"}' 'not json' > "$FRICTION/2024-01-02.jsonl"
printf '%s\n' '{"ts":"2024-01-03T10:00:00Z"}' > "$FRICTION/2024-01-03.jsonl"
printf '%s\n' '{"ts":"2024-01-04T10:00:00Z"}' > "$FRICTION/2024-01-04.jsonl"

friction() { # id first last status
  { echo '---'; echo "id: $1"; echo "status: $4"; echo "first: $2"; echo "last: $3"; echo '---'; } > "$WIKI/work/friction/$1.md"
}
friction F-001 2024-01-02 2024-01-02 open
friction F-002 2023-12-20 2024-01-03 regressed
friction F-003 2023-12-20 2024-01-03 open
friction F-004 2024-01-01 2024-01-01 open
friction F-005 2024-01-01 2024-01-04 regressed

mkdir -p "$SESSIONS/project" "$SESSIONS/old"
cat > "$SESSIONS/project/s.jsonl" <<'JSONL'
{"type":"custom_message","customType":"daily-event","timestamp":"2024-01-01T10:00:00Z","content":"inbox: 1 new"}
{"type":"message","timestamp":"2024-01-01T10:00:05Z","message":{"role":"assistant"}}
{"type":"custom_message","customType":"daily-event","timestamp":"2024-01-02T10:00:00Z","content":"inbox: 1 new"}
{"type":"message","timestamp":"2024-01-02T10:00:09Z","message":{"role":"assistant"}}
{"type":"custom_message","customType":"pi-sub","timestamp":"2024-01-02T10:00:30Z","content":"done"}
{"type":"custom_message","customType":"daily-event","timestamp":"2024-01-02T10:01:00Z","content":"[daily-wake] woke after 6 min"}
{"type":"message","timestamp":"2024-01-02T10:01:21Z","message":{"role":"assistant"}}
{"type":"custom_message","customType":"daily-event","timestamp":"2024-01-03T10:00:00Z","content":"inbox: 1 new"}
{"type":"message","timestamp":"2024-01-03T11:05:05Z","message":{"role":"assistant"}}
JSONL
cat > "$SESSIONS/old/old.jsonl" <<'JSONL'
{"type":"custom_message","customType":"daily-event","timestamp":"2024-01-02T09:00:00Z","content":"inbox: 1 new"}
{"type":"message","timestamp":"2024-01-02T09:00:09Z","message":{"role":"assistant"}}
JSONL
touch -t 202401031200 "$SESSIONS/project/s.jsonl"
touch -t 202401011200 "$SESSIONS/old/old.jsonl"

run() { (PATH="$STUBS:$PATH" TZ=UTC HOME="$HOME_DIR" FIX="$FIX" \
  RUN_DAY_STATE_DIR="${RUN_DAY_STATE_DIR:-$STATE}" \
  LOOP_WEEK_PI_SUB="${LOOP_WEEK_PI_SUB:-$PI_SUB}" \
  LOOP_WEEK_FRICTION_DIR="${LOOP_WEEK_FRICTION_DIR:-$FRICTION}" \
  LOOP_WEEK_WIKI="${LOOP_WEEK_WIKI:-$WIKI}" \
  LOOP_WEEK_SESSIONS="${LOOP_WEEK_SESSIONS:-$SESSIONS}" "$SCRIPT" "$@" 2>&1); }
out_only() { (PATH="$STUBS:$PATH" TZ=UTC HOME="$HOME_DIR" FIX="$FIX" \
  RUN_DAY_STATE_DIR="${RUN_DAY_STATE_DIR:-$STATE}" \
  LOOP_WEEK_PI_SUB="${LOOP_WEEK_PI_SUB:-$PI_SUB}" \
  LOOP_WEEK_FRICTION_DIR="${LOOP_WEEK_FRICTION_DIR:-$FRICTION}" \
  LOOP_WEEK_WIKI="${LOOP_WEEK_WIKI:-$WIKI}" \
  LOOP_WEEK_SESSIONS="${LOOP_WEEK_SESSIONS:-$SESSIONS}" "$SCRIPT" "$@" 2>/dev/null); }
status() { (out_only "$@" >/dev/null 2>&1); echo $?; }

echo "loop-week — full block"
expected=$(cat <<'EOF'
## Attention

- Decisions: 30 asked, 29 answered, 1 withdrawn, 0 open; per-day median 2m; repeated by ticket: ECFX-100 ×3, ECFX-050 ×2, ECFX-200 ×2
- Obligations: 3 open now, 3 due or overdue
- Agent runs: 1 done, 2 failed (error 1, empty 1), 1 stopped
- Friction: 3 signals, 1 new, 2 recurring, 1 regressed
- Response lag: 3 pi wakes, median 21s to first action
- Not measured: event→wake lag (the watcher drops changes-since timestamps), wakes without useful action (not logged), optional sprint intake (not recorded)
EOF
)
assert_eq "$expected" "$(out_only 2024-01-02 2024-01-03)" "every line has the fixture's real counts"
assert_eq "0" "$(status 2024-01-02 2024-01-03)" "a full read exits 0"
assert_contains "$(cat "$FIX/decide.log")" "stats --days" "decide is called through stats"

echo "loop-week — range boundaries, repeats and medians"
out=$(out_only 2024-01-02 2024-01-02)
assert_contains "$out" "Decisions: 10 asked, 9 answered, 1 withdrawn, 0 open; per-day median 45s; repeated by ticket: ECFX-100 ×2" "one day: seconds median and only that day's repeat"
assert_contains "$out" "Agent runs: 1 done, 1 failed (error 1), 0 stopped" "one day excludes the next day's agent outcomes"
assert_contains "$out" "Friction: 2 signals, 1 new, 0 recurring, 0 regressed" "one day excludes later signals and ledger dates"
assert_contains "$out" "Response lag: 2 pi wakes, median 15s to first action" "one day excludes later wakes and the stale session file"
out=$(out_only 2024-01-03 2024-01-03)
assert_contains "$out" "Response lag: 1 pi wake, median 1h 5m to first action" "hours and minutes are humanized"
out=$(out_only 2024-01-04 2024-01-04)
assert_contains "$out" "Decisions: 30 asked, 30 answered, 0 withdrawn, 0 open; per-day median 1m" "a later day gets its own row"
case "$out" in *"repeated by ticket"*) fail "no repeats omits the clause" "$out" ;; *) pass "no repeats omits the clause" ;; esac
assert_contains "$out" "Agent runs: 0 done, 1 failed (interrupted 1), 0 stopped" "a day with only an interrupted failure keeps its reason"
assert_contains "$out" "Friction: 1 signals, 0 new, 1 recurring, 1 regressed" "recurring and regressed use first/last and status"
assert_contains "$out" "Response lag: no pi wakes" "no wakes uses the no-pi-wakes wording"

echo "loop-week — empty and missing sources"
out=$( (export RUN_DAY_STATE_DIR="$SANDBOX/empty-state"; mkdir -p "$RUN_DAY_STATE_DIR/decisions"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "Obligations: 0 open now, 0 due or overdue" "an empty obligation store prints zeros"
assert_eq "0" "$( (export RUN_DAY_STATE_DIR="$SANDBOX/empty-state"; mkdir -p "$RUN_DAY_STATE_DIR/decisions"; out_only 2024-01-02 2024-01-03 >/dev/null) ; echo $? )" "missing stores still exit 0"
out=$( (export DECIDE_FAIL=1; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "- Decisions: unavailable (failed)" "a failed decide marks that line unavailable"
out=$( (export DECIDE="$SANDBOX/missing/decide"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "- Decisions: unavailable (missing)" "a missing decide binary is named"
printf '{broken\n' > "$FIX/bad.json"
out=$( (export DECIDE_FIXTURE="$FIX/bad.json"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "- Decisions: unavailable (malformed)" "unparseable decide JSON is named"
out=$( (export LOOP_WEEK_PI_SUB="$SANDBOX/missing"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "- Agent runs: unavailable (missing)" "a missing pi-sub dir is named"
assert_contains "$out" "- Obligations: 3 open now, 3 due or overdue" "one missing source does not stop the others"
out=$( (export LOOP_WEEK_SESSIONS="$SANDBOX/missing"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "- Response lag: unavailable (missing)" "missing transcripts are named"
out=$( (export LOOP_WEEK_FRICTION_DIR="$SANDBOX/missing"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "Friction: signals unavailable (missing), 1 new, 2 recurring, 1 regressed" "a missing signal dir leaves the ledger counts"
out=$( (export LOOP_WEEK_WIKI="$SANDBOX/missing"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "Friction: 3 signals, new/recurring/regressed unavailable (missing)" "a missing wiki leaves the signal count"
out=$( (export LOOP_WEEK_FRICTION_DIR="$SANDBOX/missing" LOOP_WEEK_WIKI="$SANDBOX/missing"; out_only 2024-01-02 2024-01-03) )
assert_contains "$out" "- Friction: unavailable (missing)" "both friction parts missing marks the line unavailable"
assert_eq "0" "$( (export DECIDE_FAIL=1 LOOP_WEEK_PI_SUB="$SANDBOX/missing" LOOP_WEEK_SESSIONS="$SANDBOX/missing"; out_only 2024-01-02 2024-01-03 >/dev/null); echo $? )" "unavailable sources never change the exit code"

echo "loop-week — arguments"
assert_eq "2" "$(status)" "no arguments exits 2"
assert_eq "2" "$(status 2024-01-02)" "one argument exits 2"
assert_eq "2" "$(status 2024-13-01 2024-01-02)" "an impossible date exits 2"
assert_eq "2" "$(status 2024-01-03 2024-01-02)" "FROM after TO exits 2"
assert_eq "2" "$(status 2024-01-02 2024-01-03 extra)" "an extra argument exits 2"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

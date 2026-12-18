#!/bin/bash
# Tests for bin/backpressure. Every source is a sandbox fixture; glab, jt and
# decide are stubbed on PATH, so nothing here reads the real stores or reaches
# the network.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/backpressure"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_not_contains() { case "$1" in *"$2"*) fail "$3" "[$2] unexpectedly in [$1]" ;; *) pass "$3" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$SANDBOX"' EXIT
export TZ=UTC
unset PI_SUB_STATE_DIR
NOW=2026-12-18T12:00:00Z
STUBS="$SANDBOX/stubs"; HOME_DIR="$SANDBOX/home"; EMPTY="$SANDBOX/empty"
BASE_PATH="/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin"
mkdir -p "$STUBS" "$HOME_DIR" "$EMPTY"

cat > "$STUBS/decide" <<'STUB'
#!/bin/bash
if [ "${DECIDE_FAIL:-}" = 1 ]; then exit 1; fi
printf '%s' "${DECIDE_OUT:-}"
STUB
chmod +x "$STUBS/decide"

cat > "$STUBS/glab" <<'STUB'
#!/bin/bash
[ -n "${GLAB_LOG:-}" ] && printf '%s\n' "${2:-}" >> "$GLAB_LOG"
if [ "${GLAB_FAIL:-}" = 1 ]; then exit 1; fi
[ "$1" = api ] || exit 2
query=$2
if [ "$query" = "merge_requests?scope=created_by_me&state=opened&per_page=100" ]; then
    cat "${GLAB_LIST:-/nonexistent}"
    exit $?
fi
case "$query" in
    projects/*/merge_requests/*/approvals)
        iid=${query#*/merge_requests/}; iid=${iid%/approvals}
        file="${GLAB_APPROVALS:-/nonexistent}/$iid.json"
        [ -f "$file" ] || exit 1
        cat "$file" ;;
    *) exit 2 ;;
esac
STUB
chmod +x "$STUBS/glab"

cat > "$STUBS/jt" <<'STUB'
#!/bin/bash
if [ "${JT_FAIL:-}" = 1 ]; then exit 1; fi
cat "${JT_FIXTURE:-/nonexistent}"
STUB
chmod +x "$STUBS/jt"

stubs_without() { # tool
    local dir="$SANDBOX/stubs-$1" tool
    mkdir -p "$dir"
    for tool in decide glab jt; do
        [ "$tool" = "$1" ] || ln -sf "$STUBS/$tool" "$dir/$tool"
    done
    echo "$dir"
}

CASE=; STATE=; PI_SUB=; DIARY=
new_case() {
    CASE="$SANDBOX/cases/$1"; STATE="$CASE/run-day"; PI_SUB="$CASE/pi-sub"; DIARY="$CASE/diary"
    mkdir -p "$STATE" "$PI_SUB" "$DIARY"
    printf '[]\n' > "$CASE/glab-list.json"
    : > "$CASE/jt.tsv"
}

run() { (PATH="${RUN_PATH:-$STUBS:$BASE_PATH}" HOME="$HOME_DIR" TZ=UTC \
    GLAB_LIST="${GLAB_LIST:-$CASE/glab-list.json}" \
    GLAB_APPROVALS="${GLAB_APPROVALS:-$CASE/approvals}" \
    JT_FIXTURE="${JT_FIXTURE:-$CASE/jt.tsv}" \
    "$SCRIPT" --state-dir "$STATE" --diary "$DIARY" "$@" 2>&1); }
out_only() { (PATH="${RUN_PATH:-$STUBS:$BASE_PATH}" HOME="$HOME_DIR" TZ=UTC \
    GLAB_LIST="${GLAB_LIST:-$CASE/glab-list.json}" \
    GLAB_APPROVALS="${GLAB_APPROVALS:-$CASE/approvals}" \
    JT_FIXTURE="${JT_FIXTURE:-$CASE/jt.tsv}" \
    "$SCRIPT" --state-dir "$STATE" --diary "$DIARY" "$@" 2>/dev/null); }
status() { (out_only "$@" >/dev/null 2>&1); echo $?; }

get_field() { # file key [key...]
    python3 - "$@" <<'PY'
import json, sys
rows = open(sys.argv[1], encoding='utf-8').read().splitlines()
value = json.loads(rows[-1])
for key in sys.argv[2:]:
    value = value.get(key) if isinstance(value, dict) else None
print(json.dumps(value))
PY
}
last_field() { get_field "$STATE/backpressure.jsonl" "$@"; }
line_count() { wc -l < "$STATE/backpressure.jsonl" | tr -d ' '; }

agent() { # id how ended label
    local id=$1 how=$2 ended=$3 label=$4
    mkdir -p "$PI_SUB/$id"
    printf '{"label":"%s"}\n' "$label" > "$PI_SUB/$id/meta.json"
    printf '{"how":"%s","ended_at":"%s"}\n' "$how" "$ended" > "$PI_SUB/$id/exit.json"
}

jtrow() { printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$CASE/jt.tsv"; }

write_mrs() { # root count approvals-csv [draft 1|0]
    local root=$1 count=$2 approvals=${3:-} draft=${4:-1}
    mkdir -p "$root/approvals"
    python3 - "$root" "$count" "$approvals" "$draft" <<'PY'
import json, sys
root, count, approvals, draft = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4] == '1'
rows = [{"id": 100 + i, "iid": i, "project_id": 7, "draft": False, "title": f"MR {i}"}
        for i in range(1, count + 1)]
if draft:
    rows.append({"id": 999, "iid": 99, "project_id": 7, "draft": True, "title": "Draft"})
json.dump(rows, open(f'{root}/glab-list.json', 'w'))
counts = [int(value) for value in approvals.split(',') if value]
for i in range(1, count + 1):
    approved = counts[i - 1] if i - 1 < len(counts) else 0
    json.dump({"approved_by": [{"id": j + 1} for j in range(approved)]},
              open(f'{root}/approvals/{i}.json', 'w'))
PY
}

echo "backpressure — quiet default, shape and append"
new_case quiet
before="$(find "$CASE" -type f ! -path "$STATE/*" -exec shasum {} + | sort | shasum)"
out="$(DECIDE_OUT=0 run --now "$NOW")"
assert_eq "" "$out" "all-zero signals print nothing"
assert_eq "1" "$(line_count)" "the default run appends one line"
assert_eq '["ts", "failures", "decisions", "mrs", "speculative", "triggered", "unavailable"]' \
    "$(python3 -c 'import json,sys; print(json.dumps(list(json.loads(open(sys.argv[1]).readline()))))' "$STATE/backpressure.jsonl")" \
    "the JSONL keys are the documented shape"
assert_eq '"2026-12-18T12:00:00Z"' "$(last_field ts)" "ts is the observation time in UTC Z"
assert_eq "0" "$(last_field failures)" "failures is an integer"
assert_eq "0" "$(last_field decisions)" "decisions is an integer"
assert_eq "0" "$(last_field mrs)" "mrs is an integer"
assert_eq "0" "$(last_field speculative)" "speculative is an integer"
assert_eq "[]" "$(last_field triggered)" "nothing triggered"
assert_eq "{}" "$(last_field unavailable)" "nothing unavailable"
first="$(head -1 "$STATE/backpressure.jsonl")"
DECIDE_OUT=0 run --now "$NOW" >/dev/null
assert_eq "2" "$(line_count)" "a second run appends a second line"
assert_eq "$first" "$(head -1 "$STATE/backpressure.jsonl")" "the first line is never rewritten"
after="$(find "$CASE" -type f ! -path "$STATE/*" -exec shasum {} + | sort | shasum)"
assert_eq "$before" "$after" "no writes outside --state-dir"

echo "backpressure — each threshold alone and together"
new_case failures_only
agent f failed 2026-12-18T11:00:00Z ECFX-1
assert_eq "would pause: failures (1 >= 1)" "$(DECIDE_OUT=0 run --now "$NOW")" \
    "one unreconciled failure trips alone"
assert_eq '["failures"]' "$(last_field triggered)" "the line names the failure trigger"

new_case decisions_only
assert_eq "would pause: decisions (3 >= 3)" "$(DECIDE_OUT=3 run --now "$NOW")" \
    "three decisions trip alone"

new_case mrs_only
write_mrs "$CASE" 5 '' 1
assert_eq "would pause: mrs (5 >= 5)" "$(DECIDE_OUT=0 run --now "$NOW")" \
    "five own MRs with zero approvals trip alone; a draft is ignored"
assert_eq "5" "$(last_field mrs)" "only non-draft MRs are counted"

new_case mrs_missing_draft
mkdir -p "$CASE/approvals"
python3 - "$CASE" <<'PY'
import json, sys
root = sys.argv[1]
rows = [
    {"id": 1, "iid": 1, "project_id": 7, "title": "older payload, no draft key"},
    {"id": 2, "iid": 2, "project_id": 7, "draft": True, "title": "draft"},
    {"id": 3, "iid": 3, "project_id": 7, "work_in_progress": True, "title": "WIP"},
    {"id": 4, "iid": 4, "project_id": 7, "draft": False, "title": "open"},
]
json.dump(rows, open(f'{root}/glab-list.json', 'w'))
for iid in (1, 4):
    json.dump({"approved_by": []}, open(f'{root}/approvals/{iid}.json', 'w'))
PY
DECIDE_OUT=0 run --now "$NOW" >/dev/null
assert_eq "2" "$(last_field mrs)" \
    "an MR with no draft key is kept; draft and work_in_progress truthy are skipped"

new_case speculative_only
printf 'ecfx-100 is on today plan; EcFx-107 is a follow-up\n' > "$DIARY/2026-12-18.md"
jtrow ECFX-100 "In Progress" "named, lowercase plan key"
jtrow ECFX-101 "In Progress " "unnamed"
jtrow ECFX-102 "In MR" "unnamed"
jtrow ECFX-103 "In Development" "unnamed"
jtrow ECFX-104 "Done" "not in progress"
jtrow ECFX-105 "To-Do" "not in progress"
jtrow ecfx-107 "In MR" "named, case variant"
assert_eq "would pause: speculative (3 >= 2)" "$(DECIDE_OUT=0 run --now "$NOW")" \
    "two unnamed in-progress sprint tickets trip alone"
assert_eq "3" "$(last_field speculative)" \
    "lowercase plan keys match uppercase jt keys, case variants match, unnamed still count"

new_case together
agent f failed 2026-12-18T11:00:00Z ECFX-1
write_mrs "$CASE" 5 '' 0
jtrow ECFX-201 "In Progress" "one"
jtrow ECFX-202 "In MR" "two"
assert_eq "would pause: failures (1 >= 1), decisions (4 >= 3), mrs (5 >= 5), speculative (2 >= 2)" \
    "$(DECIDE_OUT=4 run --now "$NOW")" "all four trip in threshold order"
assert_eq '["failures", "decisions", "mrs", "speculative"]' "$(last_field triggered)" \
    "the JSONL line carries every triggered name"

echo "backpressure — failure window and label reconciliation"
new_case failure_window
agent a failed 2026-12-18T10:00:00Z ecfx-19944
agent b done 2026-12-18T11:00:00Z ECFX-19944
agent c failed 2026-12-18T09:00:00Z Other Label
agent d done 2026-12-18T08:00:00Z Other Label
agent e failed 2026-12-17T10:00:00Z old
agent f failed 2026-12-18T11:30:00Z ECFX-2
agent g done 2026-12-18T11:45:00Z ''
agent h failed 2026-12-18T11:10:00Z Custom
agent i done 2026-12-18T11:50:00Z custom
assert_eq "would pause: failures (3 >= 1)" "$(DECIDE_OUT=2 run --now "$NOW")" \
    "ticket labels reconcile case-insensitively; other labels and earlier done runs do not"
assert_eq "3" "$(last_field failures)" "the three unreconciled recent failures are counted"
assert_eq "" "$(DECIDE_OUT=2 run --now 2026-12-20T12:00:00Z)" \
    "a failure more than 24 h before --now is outside the window"
assert_eq "0" "$(last_field failures)" "the stale failure is not counted"

echo "backpressure — unavailable reasons"
new_case missing_all
rm -rf "$PI_SUB"
out="$(RUN_PATH="$EMPTY:/usr/bin:/bin" run --now "$NOW")"
assert_eq "" "$out" "missing sources never print a pause"
assert_eq "null" "$(last_field failures)" "a missing pi-sub dir leaves failures null"
assert_eq '"no pi-sub state"' "$(get_field "$STATE/backpressure.jsonl" unavailable failures)" \
    "the pi-sub reason is named"
assert_eq '"decide missing"' "$(get_field "$STATE/backpressure.jsonl" unavailable decisions)" \
    "a missing decide binary is named"
assert_eq '"glab missing"' "$(get_field "$STATE/backpressure.jsonl" unavailable mrs)" \
    "a missing glab binary is named"
assert_eq '"jt missing"' "$(get_field "$STATE/backpressure.jsonl" unavailable speculative)" \
    "a missing jt binary is named"
assert_eq "0" "$(RUN_PATH="$EMPTY:/usr/bin:/bin" status --now "$NOW")" \
    "unavailable signals still exit 0"

new_case decide_failed
assert_eq '"decide failed"' \
    "$(DECIDE_FAIL=1 run --now "$NOW" >/dev/null; get_field "$STATE/backpressure.jsonl" unavailable decisions)" \
    "a failing decide is named"
new_case decide_malformed
assert_eq '"decide malformed"' \
    "$(DECIDE_OUT=nope run --now "$NOW" >/dev/null; get_field "$STATE/backpressure.jsonl" unavailable decisions)" \
    "non-integer decide output is named"

new_case no_glab
assert_eq '"glab missing"' \
    "$(RUN_PATH="$(stubs_without glab):/usr/bin:/bin" DECIDE_OUT=0 run --now "$NOW" >/dev/null; \
       get_field "$STATE/backpressure.jsonl" unavailable mrs)" "glab alone can be missing"
new_case glab_failed
assert_eq '"glab failed"' \
    "$(GLAB_FAIL=1 DECIDE_OUT=0 run --now "$NOW" >/dev/null; \
       get_field "$STATE/backpressure.jsonl" unavailable mrs)" "a failing glab is named"
new_case no_jt
assert_eq '"jt missing"' \
    "$(RUN_PATH="$(stubs_without jt):/usr/bin:/bin" DECIDE_OUT=0 run --now "$NOW" >/dev/null; \
       get_field "$STATE/backpressure.jsonl" unavailable speculative)" "jt alone can be missing"
new_case jt_failed
assert_eq '"jt failed"' \
    "$(JT_FAIL=1 DECIDE_OUT=0 run --now "$NOW" >/dev/null; \
       get_field "$STATE/backpressure.jsonl" unavailable speculative)" "a failing jt is named"

new_case approvals_unknown
write_mrs "$CASE" 3 '' 0
rm "$CASE/approvals/3.json"
DECIDE_OUT=0 run --now "$NOW" >/dev/null
assert_eq "2" "$(last_field mrs)" "known zero-approval MRs are still counted"
assert_eq '"approvals unknown for 1 MRs"' \
    "$(get_field "$STATE/backpressure.jsonl" unavailable mrs)" "the failed approvals call is named"

new_case too_many
write_mrs "$CASE" 26 '' 0
GLAB_LOG="$CASE/glab.log" DECIDE_OUT=0 run --now "$NOW" >/dev/null
assert_eq "null" "$(last_field mrs)" "more than 25 non-draft MRs leaves mrs null"
assert_eq '"too many open MRs to check approvals"' \
    "$(get_field "$STATE/backpressure.jsonl" unavailable mrs)" "the too-many reason is exact"
assert_not_contains "$(cat "$CASE/glab.log")" "/approvals" "no per-MR approvals call is made"

echo "backpressure — pi-sub directory resolution"
new_case pi_sub_resolution
agent f failed 2026-12-18T11:00:00Z ECFX-1
OTHER="$CASE/elsewhere/state"
DECIDE_OUT=0 run --now "$NOW" --state-dir "$OTHER" >/dev/null
assert_eq "null" "$(get_field "$OTHER/backpressure.jsonl" failures)" \
    "a state dir with no pi-sub sibling leaves failures null"
assert_eq '"no pi-sub state"' \
    "$(get_field "$OTHER/backpressure.jsonl" unavailable failures)" \
    "the derived tree is never assumed"
DECIDE_OUT=0 run --now "$NOW" --state-dir "$OTHER" --pi-sub-dir "$PI_SUB" >/dev/null
assert_eq "1" "$(get_field "$OTHER/backpressure.jsonl" failures)" \
    "--pi-sub-dir points at the pi-sub tree"
PI_SUB_STATE_DIR="$PI_SUB" DECIDE_OUT=0 run --now "$NOW" --state-dir "$OTHER" >/dev/null
assert_eq "1" "$(get_field "$OTHER/backpressure.jsonl" failures)" \
    "PI_SUB_STATE_DIR points at the pi-sub tree"

echo "backpressure — unwritable state dir"
new_case read_only
chmod 500 "$STATE"
err="$(DECIDE_OUT=0 run --now "$NOW")"
code="$(DECIDE_OUT=0 status --now "$NOW")"
chmod 700 "$STATE"
assert_eq "0" "$code" "an unwritable state dir still exits 0"
assert_eq "1" "$(printf '%s\n' "$err" | wc -l | tr -d ' ')" \
    "the write failure is a single stderr line"
assert_contains "$err" "backpressure: cannot write" "the write failure names itself"
assert_eq "0" "$([ -e "$STATE/backpressure.jsonl" ] && echo 1 || echo 0)" \
    "nothing is written into the read-only dir"

echo "backpressure — report table"
new_case report
cat > "$STATE/backpressure.jsonl" <<'JSONL'
{"ts":"2026-12-15T23:00:00Z","failures":1,"decisions":0,"mrs":0,"speculative":0,"triggered":["failures"],"unavailable":{}}
{"ts":"2026-12-16T10:00:00Z","failures":0,"decisions":0,"mrs":0,"speculative":0,"triggered":[],"unavailable":{}}
{"ts":"2026-12-17T10:00:00Z","failures":1,"decisions":0,"mrs":1,"speculative":0,"triggered":["failures","mrs"],"unavailable":{}}
{"ts":"2026-12-17T11:00:00Z","failures":0,"decisions":2,"mrs":0,"speculative":0,"triggered":[],"unavailable":{}}
{"ts":"2026-12-18T10:00:00Z","failures":0,"decisions":3,"mrs":0,"speculative":0,"triggered":["decisions"],"unavailable":{}}
not json
JSONL
expected=$(cat <<'EOF'
| day | checks | would pause | thresholds |
| --- | --- | --- | --- |
| 2026-12-16 | 1 | 0 | - |
| 2026-12-17 | 2 | 1 | failures 1, mrs 1 |
| 2026-12-18 | 1 | 1 | decisions 1 |

would pause in 2 of 4 checks
EOF
)
assert_eq "$expected" "$(run --report --days 3 --now "$NOW")" \
    "the table counts checks, pauses and threshold hits per day"
expected=$(cat <<'EOF'
| day | checks | would pause | thresholds |
| --- | --- | --- | --- |
| 2026-12-18 | 1 | 1 | decisions 1 |

would pause in 1 of 1 checks
EOF
)
assert_eq "$expected" "$(run --report --days 1 --now "$NOW")" "--days limits the report window"
assert_eq "6" "$(wc -l < "$STATE/backpressure.jsonl" | tr -d ' ')" \
    "--report never appends or rewrites the log"

new_case report_missing
expected=$(cat <<'EOF'
| day | checks | would pause | thresholds |
| --- | --- | --- | --- |

would pause in 0 of 0 checks
EOF
)
assert_eq "$expected" "$(run --report --now "$NOW")" "a missing log prints an empty table"

echo "backpressure — arguments"
new_case arguments
help="$(run -h | tr '\n' ' ' | tr -s ' ')"
assert_contains "$help" "failures >= 1" "help names the failure threshold"
assert_contains "$help" "decisions >= 3" "help names the decisions threshold"
assert_contains "$help" "mrs >= 5" "help names the MR threshold"
assert_contains "$help" "speculative >= 2" "help names the sprint threshold"
assert_contains "$help" "log-only" "help says it is log-only"
assert_contains "$help" "--pi-sub-dir" "help documents the pi-sub directory override"
assert_eq "0" "$(status -h)" "help exits 0"
assert_eq "2" "$(status --bogus)" "an unknown option exits 2"
assert_eq "2" "$(status --report --days 0)" "a zero report window exits 2"
assert_eq "2" "$(status --days 2)" "--days without --report exits 2"
assert_eq "2" "$(status --now nonsense)" "a bad --now exits 2"
assert_eq "2" "$(status --report extra)" "an extra argument exits 2"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

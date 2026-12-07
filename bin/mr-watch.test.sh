#!/bin/bash
# Tests for bin/mr-watch. glab is stubbed on PATH, so nothing here reaches
# GitLab; the stub logs every POST it receives. Worktrees are throwaway repos.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/mr-watch"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_lacks() { case "$1" in *"$2"*) fail "$3" "[$2] unexpectedly in [$1]" ;; *) pass "$3" ;; esac; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$SANDBOX"' EXIT
STUBS="$SANDBOX/stubs"; FIX="$SANDBOX/fixtures"; STATE="$SANDBOX/state"; PROJ="$SANDBOX/projects"
mkdir -p "$STUBS" "$FIX" "$PROJ"
# The outage marker (glab-gate) lives in the friction dir: keep it out of the real one.
export FRICTION_DIR="$SANDBOX/friction-state"

note() { # id author created [system] [resolvable] [resolved] [inline-path]
    printf '{"id":%s,"author":{"username":"%s"},"created_at":"%s","system":%s,"resolvable":%s,"resolved":%s,"body":"body %s","position":%s}' \
        "$1" "$2" "$3" "${4:-false}" "${5:-false}" "${6:-false}" "$1" \
        "$([ -n "${7:-}" ] && printf '{"new_path":"%s","new_line":7}' "$7" || echo null)"
}

# MR 10 on "api": a new human review, plus everything that must not count.
# MR 20 on "web": only old notes, answered by me since.
cat > "$FIX/mrs.json" <<'EOF'
[{"project_id":1,"iid":10,"references":{"full":"grp/api!10"},"title":"api change","source_branch":"feat/a","updated_at":"2026-09-25T10:00:00Z","web_url":"u10"},
 {"project_id":1,"iid":30,"draft":true,"references":{"full":"grp/api!30"},"title":"wip","source_branch":"feat/c","updated_at":"2026-09-25T10:00:00Z","web_url":"u30"},
 {"project_id":1,"iid":40,"references":{"full":"grp/api!40"},"title":"approved","source_branch":"feat/d","updated_at":"2026-09-25T10:00:00Z","web_url":"u40"},
 {"project_id":1,"iid":50,"references":{"full":"grp/api!50"},"title":"no rules","source_branch":"feat/e","updated_at":"2026-09-25T10:00:00Z","web_url":"u50"},
 {"project_id":2,"iid":20,"references":{"full":"grp/web!20"},"title":"web change","source_branch":"feat/b","updated_at":"2026-09-25T10:00:00Z","web_url":"u20"}]
EOF
cat > "$FIX/disc-1-10.json" <<EOF
[{"id":"dreview","notes":[$(note 101 alice 2026-09-25T09:00:00Z)]},
 {"id":"dinline","notes":[$(note 102 alice 2026-09-25T09:01:00Z false true false src/A.java),$(note 103 me 2026-09-25T08:00:00Z false true false)]},
 {"id":"dresolved","notes":[$(note 104 bob 2026-09-25T09:02:00Z false true true)]},
 {"id":"dbot","notes":[$(note 105 group_4893950_bot_abc 2026-09-25T09:03:00Z)]},
 {"id":"dsys","notes":[$(note 106 alice 2026-09-25T09:04:00Z true)]},
 {"id":"dmine","notes":[$(note 107 me 2026-09-25T07:00:00Z)]},
 {"id":"dignored","notes":[$(note 108 renovate 2026-09-25T09:05:00Z)]}]
EOF
cat > "$FIX/disc-2-20.json" <<EOF
[{"id":"dold","notes":[$(note 201 carol 2026-09-24T09:00:00Z)]},
 {"id":"dreplied","notes":[$(note 202 me 2026-09-24T10:00:00Z)]}]
EOF

echo '{"approved":true,"approved_by":[{"user":{"username":"alice"}}]}' > "$FIX/approvals-40"
echo '{"approved":true,"approved_by":[]}' > "$FIX/approvals-50"

cat > "$STUBS/glab" <<'EOF'
#!/bin/bash
echo "$*" >> "$FIX/glab.log"
[ -n "${GLAB_DOWN:-}" ] && exit 1
[ -n "${GLAB_FAIL:-}" ] && case "$*" in *"$GLAB_FAIL"*) exit 1 ;; esac
# GLAB_FLAKY: the first call matching it fails with EOF, as gitlab.com drops about 1 in 30.
if [ -n "${GLAB_FLAKY:-}" ] && [ ! -e "$FIX/flaked" ]; then
    case "$*" in *"$GLAB_FLAKY"*) touch "$FIX/flaked"; echo 'Get "https://gitlab.com/api/v4/user": EOF' >&2; exit 1 ;; esac
fi
if [ "$2" = --method ]; then
    body="${6#body=@}"; [ "$body" = - ] && body=/dev/stdin
    printf '%s %s\n' "$4" "$(tr '\n' ' ' < "$body")" >> "$FIX/posts.log"; echo '{}'; exit 0
fi
case "$*" in
    "api user") echo '{"username":"me"}' ;;
    *merge_requests\?scope*) cat "$FIX/mrs.json" ;;
    */approvals) cat "$FIX/approvals-$(echo "$*" | sed -E 's#.*merge_requests/([0-9]+)/approvals#\1#')" 2>/dev/null \
        || echo '{"approved":false,"approved_by":[]}' ;;
    *projects/1/*/discussions*) cat "$FIX/disc-1-10.json" ;;
    *projects/2/*/discussions*) cat "$FIX/disc-2-20.json" ;;
esac
EOF
chmod +x "$STUBS/glab"

# api has a clean worktree on feat/a; web's clone has no worktree for feat/b.
git init -q -b main "$PROJ/api" && git -C "$PROJ/api" commit -q --allow-empty -m init
git -C "$PROJ/api" worktree add -q -b feat/a "$SANDBOX/wt-a"
git init -q -b main "$PROJ/web" && git -C "$PROJ/web" commit -q --allow-empty -m init

run() {
    PATH="$STUBS:$PATH" FIX="$FIX" MR_WATCH_STATE="$STATE" PROJECTS_DIR="$PROJ" \
    MR_WATCH_IGNORE="renovate" MR_WATCH_RETRY_SLEEP=0 "$SCRIPT" "$@" 2>&1
}

echo "mr-watch — check"
out="$(run check --since 2026-09-20T00:00:00Z)"; rc=$?
assert_eq 0 "$rc" "exits 0 when something is new"
assert_contains "$out" "grp/api!10: 2 new note(s) from @alice in 2 thread(s)" "counts new human notes and their threads"
assert_lacks "$out" "grp/web!20" "skips an MR whose notes I answered since"
assert_lacks "$out" "grp/api!30" "skips draft MRs"
assert_lacks "$out" "grp/api!40" "skips approved MRs"
assert_contains "$out" "grp/api!50" "an MR needing no approvals isn't approved until someone approves"
assert_contains "$out" "worktree: $SANDBOX/wt-a (clean)" "finds the branch's worktree"
round=$(ls -d "$STATE"/rounds/1-10-* | head -1)
review=$(cat "$round/review.md")
assert_contains "$review" "### NEW @alice, 2026-09-25T09:00:00Z, note 101" "marks the new note in review.md"
assert_contains "$review" "## Discussion dinline — inline src/A.java:7" "names the file and line of an inline thread"
assert_contains "$review" "### @me, 2026-09-25T08:00:00Z, note 103" "keeps my earlier note in the thread as context"
assert_lacks "$review" "dresolved" "leaves out resolved threads"
assert_lacks "$review" "group_4893950_bot" "leaves out bot notes"
assert_lacks "$review" "note 106" "leaves out system notes"
assert_lacks "$review" "renovate" "leaves out MR_WATCH_IGNORE users"
assert_eq "2026-09-25T09:01:00Z" "$(cat "$round/watermark")" "the watermark is the newest new note"

out="$(run check --since 2026-09-26T00:00:00Z)"; rc=$?
assert_eq 1 "$rc" "exits 1 when nothing is new"

echo "mr-watch — worktree states"
echo x > "$SANDBOX/wt-a/scratch"
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "(DIRTY: 1 changed files)" "flags a dirty worktree"
rm "$SANDBOX/wt-a/scratch"
sed -i '' 's/"iid":20,/"iid":20,/; s/2026-09-24T10:00:00Z/2026-09-23T10:00:00Z/' "$FIX/disc-2-20.json"
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "worktree: none (clone $PROJ/web)" "says when the branch has no worktree"

# Give feat/a an upstream, then move the remote from another clone (as if pushed from another machine).
git init -q --bare "$SANDBOX/api-origin.git"
git -C "$SANDBOX/wt-a" remote add origin "$SANDBOX/api-origin.git" 2>/dev/null || true
git -C "$SANDBOX/wt-a" push -q -u origin feat/a
git clone -q -b feat/a "$SANDBOX/api-origin.git" "$SANDBOX/other"
git -C "$SANDBOX/other" commit -q --allow-empty -m "pushed elsewhere"
git -C "$SANDBOX/other" push -q
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "worktree: $SANDBOX/wt-a (clean, fast-forwarded 1 commits)" "fast-forwards a worktree that is behind its upstream"
assert_eq "$(git -C "$SANDBOX/other" rev-parse HEAD)" "$(git -C "$SANDBOX/wt-a" rev-parse HEAD)" "the worktree is at the pushed commit"
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "worktree: $SANDBOX/wt-a (clean)" "an up-to-date worktree is plain clean"
git -C "$SANDBOX/wt-a" commit -q --allow-empty -m "local only"
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "worktree: $SANDBOX/wt-a (clean, 1 unpushed commits)" "reports commits not on the remote"
git -C "$SANDBOX/other" commit -q --allow-empty -m "pushed elsewhere again"
git -C "$SANDBOX/other" push -q
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "worktree: $SANDBOX/wt-a (STALE: diverged from origin/feat/a, 1 ahead, 1 behind)" "flags a worktree that diverged from its upstream"
assert_eq "local only" "$(git -C "$SANDBOX/wt-a" log -1 --format=%s)" "leaves a diverged worktree untouched"
git -C "$SANDBOX/wt-a" reset -q --hard origin/feat/a
mv "$SANDBOX/api-origin.git" "$SANDBOX/api-origin.moved"
out="$(run check --since 2026-09-20T00:00:00Z)"
assert_contains "$out" "worktree: $SANDBOX/wt-a (STALE: fetch failed)" "a failed fetch is stale, not clean"
mv "$SANDBOX/api-origin.moved" "$SANDBOX/api-origin.git"

echo "mr-watch — ack and reply"
rm -rf "$STATE/rounds"
run check --since 2026-09-20T00:00:00Z >/dev/null
round=$(ls -d "$STATE"/rounds/1-10-* | head -1)
web=$(ls -d "$STATE"/rounds/2-20-* | head -1)
out="$(run reply "$round")"
assert_contains "$out" "no response.md" "refuses to post without a response"
printf '| B1 | Fixed | `abc1234` | done |\n' > "$round/response.md"
printf 'dinline\tFixed in `abc1234`.\n' > "$round/threads.tsv"
printf 'the web reply\n' > "$web/response.md"
out="$(run held)"
assert_contains "$out" "grp/api!10" "held lists a written, unposted reply"
out="$(run reply "$round")"
assert_contains "$out" "posted to grp/api!10: summary reply + 1 thread reply" "reports what it posted"
posts=$(cat "$FIX/posts.log")
assert_contains "$posts" "projects/1/merge_requests/10/notes | B1 | Fixed" "posts the summary as an MR note"
assert_contains "$posts" "projects/1/merge_requests/10/discussions/dinline/notes Fixed in" "replies inside the inline thread"
assert_eq "2026-09-25T09:01:00Z" "$(cat "$STATE/seen/1-10")" "reply acks the round"
out="$(run reply "$round")"
assert_contains "$out" "already posted" "never posts a round twice"
out="$(run held)"
assert_lacks "$out" "grp/api!10" "a posted round is no longer held"
assert_contains "$out" "grp/web!20" "an unposted round still is"

run ack "$web" >/dev/null
for r in "$STATE"/rounds/1-50-*; do run ack "$r" >/dev/null; done
out="$(run check --since 2026-09-20T00:00:00Z)"; rc=$?
assert_eq 1 "$rc" "acked rounds don't come back"
assert_eq 2 "$(wc -l < "$FIX/posts.log" | tr -d ' ')" "ack posts nothing"

cat > "$FIX/disc-1-10.json" <<EOF
[{"id":"dreview","notes":[$(note 101 alice 2026-09-25T09:00:00Z),$(note 109 alice 2026-09-25T12:00:00Z)]}]
EOF
out="$(run check)"
assert_contains "$out" "grp/api!10: 1 new note(s)" "a later note in an acked thread is new again"

echo "mr-watch — GitLab down"
GLAB_DOWN=1 run check >/dev/null; rc=$?
assert_eq 2 "$rc" "exits 2 when GitLab is unreachable"

echo "mr-watch — friction capture"
cat > "$STUBS/friction" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$FIX/friction.log"
[ -n "${FRICTION_FAIL:-}" ] && exit 1
exit 0
STUB
chmod +x "$STUBS/friction"
rm -f "$FIX/friction.log" "$FIX/glab.log" "$FRICTION_DIR/gitlab-down"
GLAB_DOWN=1 run check >/dev/null; rc=$?
assert_eq 2 "$rc" "still exits 2 with friction present"
assert_eq "--source mr-watch service_down GitLab unavailable" "$(cat "$FIX/friction.log")" "GitLab down records service_down for mr-watch"
GLAB_DOWN=1 run check >/dev/null; rc=$?
assert_eq 2 "$rc" "a second down poll still exits 2"
assert_eq 1 "$(wc -l < "$FIX/friction.log" | tr -d ' ')" "two consecutive down polls record one friction line"
assert_eq 2 "$(wc -l < "$FIX/glab.log" | tr -d ' ')" "the first down poll tries once more; inside the 15-minute window the second makes no glab call"
out=$(run check); rc=$?
assert_eq "2|" "$rc|$out" "a poll inside the window exits 2 even when GitLab is back, silently"
printf '%s\n' "$(($(date +%s) - 901))" > "$FRICTION_DIR/gitlab-down"
run check --since 2026-09-20T00:00:00Z >/dev/null
[ ! -e "$FRICTION_DIR/gitlab-down" ]; assert_eq 0 "$?" "a successful poll after the window clears the marker"
GLAB_DOWN=1 run check >/dev/null
assert_eq 2 "$(wc -l < "$FIX/friction.log" | tr -d ' ')" "a down poll after a successful one records again"
rm -f "$FRICTION_DIR/gitlab-down"
out=$(FRICTION_FAIL=1 GLAB_DOWN=1 run check); rc=$?
assert_eq 2 "$rc" "a failing friction leaves exit 2"
assert_eq "" "$out" "and output empty"
rm -f "$FIX/friction.log" "$FRICTION_DIR/gitlab-down"
mkdir -p "$SANDBOX/waitstubs"
cat > "$SANDBOX/waitstubs/sleep" <<'STUB'
#!/bin/bash
n=$(($(cat "$FIX/sleeps" 2>/dev/null || echo 0) + 1)); echo "$n" > "$FIX/sleeps"
[ "$n" -ge 3 ] && kill -TERM "$PPID"
exit 0
STUB
chmod +x "$SANDBOX/waitstubs/sleep"
rm -f "$FIX/sleeps"
{ GLAB_DOWN=1 PATH="$SANDBOX/waitstubs:$PATH" run wait --every 1 >/dev/null; } 2>/dev/null
assert_eq 3 "$(cat "$FIX/sleeps")" "wait slept three times, so polled twice"
assert_eq 1 "$(wc -l < "$FIX/friction.log" | tr -d ' ')" "wait records one friction line over two down polls"
[ -e "$FRICTION_DIR/gitlab-down" ]; assert_eq 0 "$?" "wait keeps the outage marker between down polls"

echo "mr-watch — wait can land on wall-clock slots"
mkdir -p "$SANDBOX/slotstubs"
REAL_DATE=$(command -v date)
NOW_S=$(date -j -f '%Y-%m-%d %H:%M' '2026-12-07 22:30' +%s 2>/dev/null || date -d '2026-12-07 22:30' +%s)
SLOT_S=$(date -j -f '%Y-%m-%d %H:%M' '2026-12-07 23:00' +%s 2>/dev/null || date -d '2026-12-07 23:00' +%s)
cat > "$SANDBOX/slotstubs/date" <<STUB
#!/bin/bash
case "\$*" in
  "+%s") echo "$NOW_S" ;;
  "+%Y-%m-%d") echo 2026-12-07 ;;
  "-j -f %Y-%m-%d %H:%M 2026-12-07 23:00 +%s") echo "$SLOT_S" ;;
  "-d 2026-12-07 23:00 +%s") echo "$SLOT_S" ;;
  *) exec "$REAL_DATE" "\$@" ;;
esac
STUB
cat > "$SANDBOX/slotstubs/sleep" <<'STUB'
#!/bin/bash
echo "$1" > "$FIX/slept"; kill -TERM "$PPID"; exit 0
STUB
chmod +x "$SANDBOX/slotstubs/date" "$SANDBOX/slotstubs/sleep"
rm -f "$FIX/slept"
STATE="$SANDBOX/state-slots"
{ PATH="$SANDBOX/slotstubs:$PATH" run wait --slots 23:00,05:00 >/dev/null; } 2>/dev/null
assert_eq 1800 "$(cat "$FIX/slept")" "wait --slots sleeps to the next slot"
out=$(PATH="$SANDBOX/slotstubs:$PATH" run wait --slots 99:99 2>&1); rc=$?
assert_eq 1 "$rc" "a bad slot refuses"
assert_contains "$out" "bad --slots 99:99" "and says which"
echo "mr-watch — one dropped call is retried, not an outage"
OLD_STATE_FLAKY="$STATE"
for what in "api user" "merge_requests?scope" "merge_requests/10/approvals" "merge_requests/10/discussions"; do
    STATE="$SANDBOX/state-flaky"
    rm -rf "$STATE" "$FIX/friction.log" "$FIX/flaked" "$FRICTION_DIR"
    out=$(GLAB_FLAKY="$what" run check --since 2026-09-20T00:00:00Z); rc=$?
    [ -e "$FIX/flaked" ]; assert_eq 0 "$?" "the stub dropped one call ($what)"
    assert_eq 0 "$rc" "exits 0 after one dropped call ($what)"
    assert_contains "$out" "grp/api!10: 2 new note(s)" "the round is still found ($what)"
    [ ! -e "$FRICTION_DIR/gitlab-down" ]; assert_eq 0 "$?" "no outage marker ($what)"
    [ ! -s "$FIX/friction.log" ]; assert_eq 0 "$?" "no friction line ($what)"
done
STATE="$OLD_STATE_FLAKY"
rm -f "$FIX/flaked"
echo "mr-watch — one MR failing is not an outage"
OLD_STATE="$STATE"
for what in approvals discussions; do
    STATE="$SANDBOX/state-$what"
    rm -rf "$FIX/friction.log" "$FIX/glab.log" "$FRICTION_DIR"
    out=$(GLAB_FAIL="merge_requests/10/$what" run check --since 2026-09-20T00:00:00Z); rc=$?
    assert_eq 0 "$rc" "a failing $what lookup on one MR still exits 0 when another has notes"
    assert_contains "$out" "grp/api!50" "the other MRs are still processed ($what)"
    assert_lacks "$out" "grp/api!10" "the failing MR yields no round ($what)"
    [ ! -e "$FRICTION_DIR/gitlab-down" ]; assert_eq 0 "$?" "no outage marker for one MR ($what)"
    assert_eq "--source mr-watch tool_error $what lookup failed for grp/api!10" "$(cat "$FIX/friction.log")" "exactly one tool_error line and no service_down ($what)"
    [ ! -e "$STATE/seen/1-10" ]; assert_eq 0 "$?" "its seen floor is untouched, so the next poll retries it ($what)"
    rm -f "$FIX/friction.log"
    out=$(run check --since 2026-09-20T00:00:00Z); rc=$?
    assert_contains "$out" "grp/api!10" "the next poll picks it up again ($what)"
done
STATE="$OLD_STATE"
rm -rf "$FIX/friction.log" "$FRICTION_DIR"
rm "$STUBS/friction"
out=$(GLAB_DOWN=1 PATH="$STUBS:$(dirname "$(command -v jq)"):/usr/bin:/bin" FIX="$FIX" MR_WATCH_STATE="$STATE" PROJECTS_DIR="$PROJ" "$SCRIPT" check 2>&1); rc=$?
assert_eq 2 "$rc" "a missing friction leaves exit 2"
assert_eq "" "$out" "and output empty without it"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

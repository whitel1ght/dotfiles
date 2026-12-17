#!/bin/bash
# Tests for bin/start-day collect's "Ready to merge" section. glab is stubbed
# on PATH, so nothing here reaches GitLab; carry-over and Jira are pointed at
# an empty sandbox / disabled so only Ready to merge is under test.
set -uo pipefail
# Never fall back to the real secrets file (scripts read Jira credentials from it).
export SECRETS_FILE=/nonexistent/secrets.env

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/start-day"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_lacks() { case "$1" in *"$2"*) fail "$3" "[$2] unexpectedly in [$1]" ;; *) pass "$3" ;; esac; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$SANDBOX"' EXIT
STUBS="$SANDBOX/stubs"; FIX="$SANDBOX/fixtures"; STATE="$SANDBOX/state"; DIARY="$SANDBOX/diary"
# The outage marker (glab-gate) lives in the friction dir: keep it out of the real one.
export FRICTION_DIR="$SANDBOX/friction-state"
mkdir -p "$STUBS" "$FIX" "$STATE" "$DIARY"
# Never run the real repos-sync: it would fetch and fast-forward the repos in ~/projects.
printf '#!/bin/bash\n[ -z "${REPOS_SYNC_SILENT:-}" ] || exit 0\necho "- ecfx-dashboard: main fast-forwarded 2 commit(s)"\necho "9 GitLab repos: 1 updated, 8 up to date, 0 left alone, 0 failed"\n' >"$STUBS/repos-sync"
chmod +x "$STUBS/repos-sync"
export START_DAY_REPOS_SYNC="$STUBS/repos-sync"
# Nor the real team-plugins-sync: it would update the installed Claude plugins and run plink.
printf '#!/bin/bash\necho "- backend: 1.0.5 → 1.0.7"\necho "team plugins: 1 updated, 0 failed; pi skills regenerated; new sessions load them"\n' >"$STUBS/team-plugins-sync"
chmod +x "$STUBS/team-plugins-sync"
export START_DAY_TEAM_PLUGINS_SYNC="$STUBS/team-plugins-sync"
# Nor the real laptop-watch: it would ssh to the ThinkPad and report its watch.
printf '#!/bin/bash\necho "$*" >>"%s/laptop-watch.log"\n[ -z "${LAPTOP_FAIL:-}" ] || { echo "the laptop did not answer over thinkpad"; exit 1; }\necho "not running; last watch 2026-09-24T16:05:00–2026-09-24T23:01:00"\necho "- grp/api!3 replied (round r)"\n' "$SANDBOX" >"$STUBS/laptop-watch"
chmod +x "$STUBS/laptop-watch"
export START_DAY_LAPTOP_WATCH="$STUBS/laptop-watch"
# Nor the real clean-worktrees: it would delete worktrees in ~/projects.
printf '#!/bin/bash\necho "$*" >>"%s/clean-worktrees.log"\necho "2 worktrees removed, 1 kept (uncommitted changes), 0 failed"\n' "$SANDBOX" >"$STUBS/clean-worktrees"
chmod +x "$STUBS/clean-worktrees"
export START_DAY_CLEAN_WORKTREES="$STUBS/clean-worktrees"
export RUN_DAY_STATE_DIR="$SANDBOX/run-day"
# A dummy, older diary entry: collect_carryover pipes ls through grep, and an
# empty DIARY_DIR (grep matches nothing) trips set -o pipefail and aborts the
# whole run. Real usage never hits this since ~/wiki/diary is never empty.
echo '### ECFX' > "$DIARY/2020-01-01.md"

cat > "$STUBS/glab" <<'EOF'
#!/bin/bash
FIX="${FIX:?}"
echo "$*" >> "$FIX/glab.log"
[ -n "${GLAB_DOWN:-}" ] && exit 1
case "$*" in
    "api user") echo '{"username":"me"}' ;;
    *todos*) cat "$FIX/todos.json" 2>/dev/null || echo '[]' ;;
    *merge_requests\?scope=created_by_me\&state=opened*) cat "$FIX/mrs.json" 2>/dev/null || echo '[]' ;;
    *merge_requests/*/notes*)
        id=$(echo "$*" | sed -E 's#.*merge_requests/([0-9]+)/notes.*#\1#')
        cat "$FIX/notes-$id.json" 2>/dev/null || echo '[]' ;;
    *merge_requests/*/approvals)
        echo "$*" >> "$FIX/approvals.log"
        [ -n "${APPROVALS_FAIL:-}" ] && exit 1
        id=$(echo "$*" | sed -E 's#.*projects/([^/]+)/merge_requests/([0-9]+)/approvals.*#\1-\2#')
        cat "$FIX/approvals-$id.json" 2>/dev/null || echo '{"approved_by":[]}' ;;
    *merge_requests/*/blocks)
        id=$(echo "$*" | sed -E 's#.*merge_requests/([0-9]+)/blocks.*#\1#')
        cat "$FIX/blocks-$id.json" 2>/dev/null || echo '[]' ;;
    *merge_requests/*)
        id=$(echo "$*" | sed -E 's#.*merge_requests/([0-9]+).*#\1#')
        n_file="$FIX/polls-$id"
        n=$(($(cat "$n_file" 2>/dev/null || echo 0) + 1)); echo "$n" > "$n_file"
        if [ -f "$FIX/polling-$id.json" ]; then
            i=$((n > $(jq length < "$FIX/polling-$id.json") ? $(jq length < "$FIX/polling-$id.json") : n))
            jq ".[$((i - 1))]" "$FIX/polling-$id.json"
        else
            cat "$FIX/detail-$id.json" 2>/dev/null || echo '{}'
        fi ;;
    *) echo '{}' ;;
esac
EOF
chmod +x "$STUBS/glab"

reset() { rm -rf "$FIX" "$STATE" "$FRICTION_DIR"; mkdir -p "$FIX" "$STATE"; }

# MRs deliberately carry no updated_at, so "My open MRs" treats them all as
# idle and never touches the notes endpoint our stub doesn't model.
mr() { # project_id iid ref title source_branch target_branch draft web_url
    printf '{"project_id":%s,"iid":%s,"references":{"full":"%s"},"title":"%s","source_branch":"%s","target_branch":"%s","draft":%s,"web_url":"%s"}' \
        "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8"
}
detail() { printf '{"detailed_merge_status":"%s"}\n' "$1" > "$FIX/detail-$2.json"; }
blocks() { printf '%s\n' "$2" > "$FIX/blocks-$1.json"; }

run() {
    (unset JIRA_EMAIL JIRA_API_TOKEN
     PATH="$STUBS:$PATH" FIX="$FIX" DIARY_DIR="$DIARY" START_DAY_STATE="$STATE" START_DAY_POLL_DELAY=0 START_DAY_RETRY_SLEEP=0 \
     START_DAY_REPO_ORDER="${TEST_REPO_ORDER:-}" "$SCRIPT" "$@" 2>&1)
}
ready() { printf '%s\n' "$1" | awk '/^## Ready to merge/{f=1;next} /^## /{if(f)exit} f'; }

echo "start-day — Ready to merge: merge now"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 2 700 "ecfx/ecfx-dashboard!700" "isolated fix" "dmitry/iso" "master" false "u700")]
EOF
detail mergeable 700
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "Merge now:" "has a Merge now heading"
assert_contains "$out" "- ecfx/ecfx-dashboard!700 isolated fix — u700" "lists the mergeable MR with ref, title, url"
assert_lacks "$out" "Merge in order:" "no chains, so that heading is skipped"
assert_lacks "$out" "Waiting on dependencies:" "no blocked MRs, so that heading is skipped"

echo "start-day — Ready to merge: stacked chain ordering"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 6419 "ecfx/ecfx-backend!6419" "base" "dmitry/ECFX-1_a" "master" false "u6419"),
 $(mr 1 6455 "ecfx/ecfx-backend!6455" "stacked on base" "dmitry/ECFX-1_b" "dmitry/ECFX-1_a" false "u6455")]
EOF
detail mergeable 6419
detail not_approved 6455
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "Held until the whole feature is ready:" "a feature with an unapproved MR is held"
assert_contains "$out" "- ECFX-1: ready ecfx/ecfx-backend!6419; not ready ecfx/ecfx-backend!6455 (not_approved)" "names what is ready and what is not"
assert_lacks "$out" "Merge now:" "the mergeable base is not offered on its own"
assert_lacks "$out" "Merge in order:" "nor as the head of a partial chain"
detail mergeable 6455
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ECFX-1: ecfx/ecfx-backend!6419 [mergeable] → ecfx/ecfx-backend!6455 [mergeable]" "once all are mergeable, the base comes before the MR stacked on it"
assert_lacks "$out" "Held until" "and nothing is held"

echo "start-day — Ready to merge: same-ticket MRs in three repos are one feature"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 6390 "ecfx/ecfx-backend!6390" "ECFX-14576 backend" "dmitry/ECFX-14576_a" "master" false "u6390"),
 $(mr 2 2183 "ecfx/ecfx-dashboard!2183" "ECFX-14576 dashboard" "dmitry/ECFX-14576_d" "master" false "u2183"),
 $(mr 3 273 "ecfx/ecfx-admin!273" "ECFX-14576 admin" "dmitry/ECFX-14576_c" "master" false "u273")]
EOF
detail conflict 6390
detail conflict 2183
detail mergeable 273
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ECFX-14576: ready ecfx/ecfx-admin!273; not ready ecfx/ecfx-backend!6390 (conflict), ecfx/ecfx-dashboard!2183 (conflict)" "the mergeable admin MR waits for both others of its ticket"
assert_lacks "$out" "Merge now:" "no part of the ticket is offered"
detail mergeable 6390
detail mergeable 2183
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ECFX-14576: ecfx/ecfx-backend!6390 [mergeable] → ecfx/ecfx-dashboard!2183 [mergeable] → ecfx/ecfx-admin!273 [mergeable]" "all ready: one item, upstream repo first"

echo "start-day — Ready to merge: declared /blocks dependency"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 9000 "ecfx/ecfx-backend!9000" "blocker" "dmitry/blocker" "master" false "u9000"),
 $(mr 1 9001 "ecfx/ecfx-backend!9001" "blocked" "dmitry/blocked" "master" false "u9001")]
EOF
detail not_approved 9000
detail mergeable 9001
blocks 9001 '[{"blocking_merge_request":{"project_id":1,"iid":9000,"state":"opened"}}]'
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ready ecfx/ecfx-backend!9001; not ready ecfx/ecfx-backend!9000 (not_approved)" "a declared /blocks dependency joins the feature"

echo "start-day — Ready to merge: declared /blocks dependency, blocker authored by someone else"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 2 9002 "ecfx/ecfx-dashboard!9002" "blocked by someone else" "dmitry/theirs" "master" false "u9002"),
 $(mr 2 9003 "ecfx/ecfx-dashboard!9003" "merged blocker ignored" "dmitry/ok" "master" false "u9003")]
EOF
detail mergeable 9002
detail mergeable 9003
blocks 9002 '[{"blocking_merge_request":{"project_id":9,"iid":555,"state":"opened","references":{"full":"other/repo!555"},"title":"not mine","draft":false}}]'
blocks 9003 '[{"blocking_merge_request":{"project_id":9,"iid":556,"state":"merged","references":{"full":"other/repo!556"},"title":"already landed","draft":false}}]'
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ready ecfx/ecfx-dashboard!9002; not ready other/repo!555 (someone else's MR, opened)" "an open blocker owned by someone else still counts, with a distinct label"
merge_now_part=$(printf '%s\n' "$out" | awk '/^Merge now:/{f=1;next} /^$/{f=0} f')
assert_lacks "$merge_now_part" "!9002" "and it's excluded from Merge now while blocked"
assert_contains "$out" "Merge now:" "the MR with a merged (ignored) blocker has no open dependency left"
assert_contains "$out" "- ecfx/ecfx-dashboard!9003 merged blocker ignored — u9003" "so it's listed as merge now"

echo "start-day — Ready to merge: draft upstream blocking"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 8000 "ecfx/ecfx-backend!8000" "draft base" "dmitry/draftbase" "master" true "u8000"),
 $(mr 1 8001 "ecfx/ecfx-backend!8001" "stacked on draft" "dmitry/dep" "dmitry/draftbase" false "u8001")]
EOF
detail mergeable 8001
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ready ecfx/ecfx-backend!8001; not ready ecfx/ecfx-backend!8000 (draft)" "a draft upstream still blocks its dependant, shown as (draft)"
assert_lacks "$out" "- ecfx/ecfx-backend!8000 " "the draft MR itself is never listed as its own line"
assert_lacks "$out" "u8000" "the draft MR's own line never appears"

echo "start-day — Ready to merge: a ticket's later MR not approved holds the whole ticket (ECFX-19287 shape)"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 7142 "ecfx/ecfx-backend!7142" "feat(ECFX-19287): part 1" "dmitry/ECFX-19287_1" "master" false "u7142"),
 $(mr 1 7144 "ecfx/ecfx-backend!7144" "feat(ECFX-19287): part 2" "dmitry/ECFX-19287_2" "dmitry/ECFX-19287_1" false "u7144"),
 $(mr 1 7145 "ecfx/ecfx-backend!7145" "feat(ECFX-19287): part 3" "dmitry/ECFX-19287_3" "dmitry/ECFX-19287_2" false "u7145")]
EOF
detail mergeable 7142
detail not_approved 7144
detail mergeable 7145
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ECFX-19287: ready ecfx/ecfx-backend!7142, ecfx/ecfx-backend!7145; not ready ecfx/ecfx-backend!7144 (not_approved)" "one MR not approved holds all three"
assert_lacks "$out" "Merge now:" "nothing of it is offered for merging"
assert_lacks "$out" "Merge in order:" "not even the chain head"

echo "start-day — Ready to merge: a Merge ahead line lets a preparation MR go first (ECFX-19466 shape)"
reset
cat > "$FIX/mrs.json" <<EOF
[{"project_id":1,"iid":7143,"references":{"full":"ecfx/ecfx-backend!7143"},"title":"feat(ECFX-19466): api","source_branch":"dmitry/ECFX-19466","target_branch":"master","draft":false,"web_url":"u7143","description":"## Summary\nadds the api\n\n**Merge ahead:** the dashboard MR is checked on dev01 against this api\n"},
 $(mr 2 2315 "ecfx/ecfx-dashboard!2315" "feat(ECFX-19466): ui" "dmitry/ECFX-19466" "master" false "u2315")]
EOF
detail mergeable 7143
detail not_approved 2315
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "Merge ahead of the rest of its feature (its description says why):" "the exception has its own heading"
assert_contains "$out" "- ECFX-19466: ecfx/ecfx-backend!7143 feat(ECFX-19466): api — u7143 (merge ahead: the dashboard MR is checked on dev01 against this api; the rest waits: ecfx/ecfx-dashboard!2315)" "the backend MR goes ahead with its reason"
assert_contains "$out" "- ECFX-19466: not ready ecfx/ecfx-dashboard!2315 (not_approved)" "the rest stays held"
assert_lacks "$out" "Merge now:" "the ahead MR is not a plain merge-now item"
sed -i.bak 's/Merge ahead:/Merge order:/' "$FIX/mrs.json"
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_lacks "$out" "Merge ahead of" "without the line, no exception"
assert_contains "$out" "- ECFX-19466: ready ecfx/ecfx-backend!7143; not ready ecfx/ecfx-dashboard!2315 (not_approved)" "and the backend MR is held with the rest"

echo "start-day — Ready to merge: a Merge ahead MR still waits for its own dependency"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 9100 "ecfx/ecfx-backend!9100" "ECFX-9100 base" "dmitry/ECFX-9100_a" "master" false "u9100"),
 {"project_id":1,"iid":9101,"references":{"full":"ecfx/ecfx-backend!9101"},"title":"ECFX-9100 prep","source_branch":"dmitry/ECFX-9100_b","target_branch":"dmitry/ECFX-9100_a","draft":false,"web_url":"u9101","description":"Merge ahead: migration first"}]
EOF
detail not_approved 9100
detail mergeable 9101
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_lacks "$out" "Merge ahead of" "stacked on an unready MR, it cannot go ahead"
assert_contains "$out" "- ECFX-9100: ready ecfx/ecfx-backend!9101; not ready ecfx/ecfx-backend!9100 (not_approved)" "so it is held"

echo "start-day — My draft MRs: every open draft, however old"
drafts() { printf '%s\n' "$1" | awk '/^## My draft MRs/{f=1;next} /^## /{if(f)exit} f'; }
reset
cat > "$FIX/mrs.json" <<EOF
[{"project_id":1,"iid":5568,"references":{"full":"ecfx/ecfx-backend!5568"},"title":"Draft: feat(ECFX-5412): old one","source_branch":"a","target_branch":"master","draft":true,"web_url":"u5568","updated_at":"2026-08-19T10:00:00Z"},
 $(mr 1 8001 "ecfx/ecfx-backend!8001" "ready one" "b" "master" false "u8001")]
EOF
detail mergeable 8001
out=$(drafts "$(run collect --since 2026-11-01T00:00:00Z)")
assert_contains "$out" "- ecfx/ecfx-backend!5568 feat(ECFX-5412): old one — updated 2026-08-19" "an idle draft is listed, without the Draft: prefix"
assert_lacks "$out" "ready one" "a ready MR is not a draft"
reset
echo '[]' > "$FIX/mrs.json"
assert_contains "$(drafts "$(run collect --since 2026-11-01T00:00:00Z)")" "(none)" "no drafts says so"
reset
assert_contains "$(GLAB_DOWN=1 drafts "$(GLAB_DOWN=1 run collect --since 2026-11-01T00:00:00Z)")" "(GitLab unavailable)" "GitLab down says so, not (none)"

echo "start-day — Ready to merge: checking is re-polled then resolved"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 500 "ecfx/ecfx-backend!500" "polling case" "dmitry/poll" "master" false "u500")]
EOF
echo '[{"detailed_merge_status":"checking"},{"detailed_merge_status":"checking"},{"detailed_merge_status":"mergeable"}]' > "$FIX/polling-500.json"
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "ecfx/ecfx-backend!500 polling case — u500" "re-polls past checking and lands on mergeable"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 1 600 "ecfx/ecfx-backend!600" "stuck" "dmitry/stuck" "master" false "u600")]
EOF
echo '[{"detailed_merge_status":"unchecked"},{"detailed_merge_status":"unchecked"},{"detailed_merge_status":"unchecked"},{"detailed_merge_status":"unchecked"}]' > "$FIX/polling-600.json"
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_lacks "$out" "!600" "gives up after 3 tries instead of treating it as mergeable"
polls=$(cat "$FIX/polls-600")
assert_eq 3 "$polls" "polls at most 3 times before reporting status pending"

echo "start-day — Ready to merge: START_DAY_REPO_ORDER override"
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 2 700 "ecfx/ecfx-dashboard!700" "ECFX-8000 dash" "dmitry/ECFX-8000_d" "master" false "u700"),
 $(mr 3 800 "ecfx/ecfx-admin!800" "ECFX-8000 adm" "dmitry/ECFX-8000_a" "master" false "u800")]
EOF
detail mergeable 700
detail mergeable 800
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ECFX-8000: ecfx/ecfx-dashboard!700 [mergeable] → ecfx/ecfx-admin!800 [mergeable]" "same-rank repos keep a stable order by default"
TEST_REPO_ORDER="ecfx-protobufs ecfx-admin ecfx-backend"
out=$(ready "$(run collect --since 2026-09-20T00:00:00Z)")
assert_contains "$out" "- ECFX-8000: ecfx/ecfx-admin!800 [mergeable] → ecfx/ecfx-dashboard!700 [mergeable]" "override makes admin upstream of dashboard"
TEST_REPO_ORDER=

echo "start-day — GitLab failure doesn't abort collect"
reset
out=$(GLAB_DOWN=1 START_DAY_TRIAGE=/nonexistent run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "## Ready to merge" "the section heading still prints"
assert_contains "$(ready "$out")" "(GitLab unavailable)" "Ready to merge reports GitLab unavailable"
assert_contains "$out" "## Review queue" "collect keeps running the rest of the digest"
assert_contains "$out" "## Team plugins" "including the final section"
# The best-effort merged-since lookup is not gated; the review-queue triage is a plugin script, switched off here.
gated() { grep -vc 'state=merged' "$FIX/glab.log"; }
assert_eq "2" "$(gated)" "the failing probe is tried twice, no gated call behind it (the outage is held)"
out=$(START_DAY_TRIAGE=/nonexistent run collect --since 2026-09-20T00:00:00Z)
assert_contains "$(ready "$out")" "(GitLab unavailable)" "a run inside the 15-minute window prints GitLab unavailable"
assert_eq "2" "$(gated)" "and makes no probe, MR-list or to-dos call"
assert_eq "" "$(cat "$FRICTION_DIR"/*.jsonl 2>/dev/null | sed -n '2,$p')" "and logs no second service_down"
printf '%s\n' "$(($(date +%s) - 901))" > "$FRICTION_DIR/gitlab-down"
out=$(START_DAY_TRIAGE=/nonexistent run collect --since 2026-09-20T00:00:00Z)
[ "$(gated)" -gt 1 ] && pass "after the window GitLab is probed again" || fail "after the window GitLab is probed again" "$(gated) calls"
unset -f gated

echo "start-day — one dropped GitLab call is not an outage (F-117)"
FLAKY="$SANDBOX/flaky"; mkdir -p "$FLAKY"
cat > "$FLAKY/glab" <<'EOS'
#!/bin/bash
[ -z "${GLAB_ALWAYS_FAIL:-}" ] || exit 1
n=$(cat "$FIX/glab.count" 2>/dev/null || echo 0); echo $((n + 1)) > "$FIX/glab.count"
[ "$n" -gt 0 ] || exit 1
exec "$STUBS/glab" "$@"
EOS
printf '#!/bin/bash\nprintf "%%s\\n" "$*" >> "$FIX/friction.log"\n' > "$FLAKY/friction"
chmod +x "$FLAKY/glab" "$FLAKY/friction"
flaky_run() {
    (unset JIRA_EMAIL JIRA_API_TOKEN
     PATH="$FLAKY:$STUBS:$PATH" STUBS="$STUBS" FIX="$FIX" DIARY_DIR="$DIARY" START_DAY_STATE="$STATE" START_DAY_POLL_DELAY=0 \
     START_DAY_RETRY_SLEEP=0 START_DAY_TRIAGE=/nonexistent START_DAY_REPO_ORDER= "$SCRIPT" collect --since 2026-09-20T00:00:00Z 2>&1)
}
section_of() { printf '%s\n' "$2" | awk -v h="## $1" 'index($0, h) == 1 {f=1; next} /^## /{if(f)exit} f'; }
reset
cat > "$FIX/mrs.json" <<EOF
[$(mr 2 700 "ecfx/ecfx-dashboard!700" "isolated fix" "dmitry/iso" "master" false "u700")]
EOF
detail mergeable 700
echo '[{"action_name":"review_requested","target_type":"MergeRequest","target_url":"u9","project":{"path_with_namespace":"ecfx/ecfx-dashboard"},"target":{"iid":9,"title":"Flaky review"},"author":{"username":"bob"},"created_at":"2026-09-21T00:00:00Z"}]' > "$FIX/todos.json"
out=$(flaky_run)
assert_contains "$(section_of "My open MRs" "$out")" "ecfx/ecfx-dashboard!700" "first glab call fails, My open MRs is still filled"
assert_contains "$(ready "$out")" "- ecfx/ecfx-dashboard!700 isolated fix — u700" "and so is Ready to merge"
assert_contains "$(section_of "GitLab to-dos (pending)" "$out")" "Flaky review" "and so is the to-dos section"
assert_lacks "$out" "(GitLab unavailable)" "no section says GitLab is unavailable"
assert_eq "no" "$([ -e "$FRICTION_DIR/gitlab-down" ] && echo yes || echo no)" "no gitlab-down marker is written"
assert_eq "0" "$(cat "$FIX/friction.log" 2>/dev/null | grep -c service_down)" "and no service_down line is logged"
reset
out=$(GLAB_ALWAYS_FAIL=1 flaky_run)
assert_contains "$(section_of "My open MRs" "$out")" "(GitLab unavailable)" "glab failing every call prints (GitLab unavailable)"
assert_eq "yes" "$([ -e "$FRICTION_DIR/gitlab-down" ] && echo yes || echo no)" "and writes the marker"
assert_eq "1" "$(cat "$FIX/friction.log" 2>/dev/null | grep -c service_down)" "and logs exactly one service_down line"


echo "start-day — repos"
reset
out=$(run collect --since 2026-09-20T00:00:00Z)
repos=$(awk '/^## Repos/{f=1;next} /^## /{if(f)exit} f' <<<"$out" | sed '/./,$!d')
plugins=$(awk '/^## Team plugins/{f=1;next} /^## /{if(f)exit} f' <<<"$out" | sed '/./,$!d')
assert_eq "## Repos (fetched from GitLab)|## Team plugins" "$(grep '^## ' <<<"$out" | tail -2 | paste -sd '|' -)" "Repos, then Team plugins, printed last"
assert_contains "$repos" "- ecfx-dashboard: main fast-forwarded 2 commit(s)" "with what repos-sync printed"
assert_contains "$repos" "9 GitLab repos:" "and its summary"
assert_contains "$plugins" "- backend: 1.0.5 → 1.0.7" "and what team-plugins-sync printed"
assert_contains "$plugins" "team plugins: 1 updated" "with its summary"
cat >"$STUBS/order-repos" <<EOF
#!/bin/bash
sleep 1; echo repos >>"$SANDBOX/order"
EOF
printf '#!/bin/bash\necho plugins >>"%s/order"\n' "$SANDBOX" >"$STUBS/order-plugins"
chmod +x "$STUBS/order-repos" "$STUBS/order-plugins"; rm -f "$SANDBOX/order"
START_DAY_REPOS_SYNC="$STUBS/order-repos" START_DAY_TEAM_PLUGINS_SYNC="$STUBS/order-plugins" run collect --since 2026-09-20T00:00:00Z >/dev/null
assert_eq "repos plugins" "$(paste -sd ' ' - <"$SANDBOX/order")" "team plugins update only after repos-sync has moved the clone"
out=$(REPOS_SYNC_SILENT=1 run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "(repos-sync printed nothing)" "an empty run says so"
out=$(START_DAY_REPOS_SYNC=/nonexistent/repos-sync START_DAY_TEAM_PLUGINS_SYNC=/nonexistent/team-plugins-sync run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "## Jira" "a missing repos-sync or team-plugins-sync does not stop the digest"
assert_contains "$out" "## Team plugins" "and both sections still print"

echo "start-day — laptop watch"
rm -f "$SANDBOX/laptop-watch.log"
out=$(run collect --since 2026-09-20T00:00:00Z)
assert_eq "status" "$(cat "$SANDBOX/laptop-watch.log")" "it reads the watch status; it never finishes or stops the watch"
assert_contains "$out" "## Laptop watch (last evening)
" "under its own section"
assert_contains "$out" "- grp/api!3 replied (round r)" "with the report"
out=$(LAPTOP_FAIL=1 run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "laptop not reachable; no watch status" "an unreachable laptop is a note, not a stop"
assert_contains "$out" "## Jira" "and the digest goes on"

todos() { awk '/^## GitLab to-dos/{f=1;next} /^## /{if(f)exit} f' <<<"$1" | sed '/./,$!d'; }

echo "start-day — GitLab to-dos"
reset
cat > "$FIX/todos.json" <<'JSON'
[{"id":2,"project":{"id":2,"path_with_namespace":"ecfx/ecfx-dashboard"},"author":{"username":"smtsuchi"},"action_name":"mentioned","target_type":"MergeRequest","target":{"iid":2227,"title":"Notice case number","web_url":"https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2227"},"target_url":"https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2227#note_2","body":"@dmitry thoughts?","created_at":"2026-10-08T07:40:00.000Z"},
 {"id":1,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"bkeeling"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":6610,"title":"Delete Retrieve request","web_url":"https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/6610"},"target_url":"https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/6610","body":"Delete Retrieve request","created_at":"2026-10-08T06:00:00.000Z"},
 {"id":3,"project":{"id":9,"path_with_namespace":"epicmax/site"},"author":{"username":"x"},"action_name":"assigned","target_type":"Issue","target":{"iid":3,"title":"Site copy","web_url":"https://gitlab.com/epicmax/site/-/issues/3"},"target_url":"https://gitlab.com/epicmax/site/-/issues/3","body":"Site copy","created_at":"2026-10-08T08:00:00.000Z"}]
JSON
out=$(todos "$(run collect --since 2026-09-20T00:00:00Z)")
assert_eq "- [review requested] ecfx/ecfx-backend!6610 Delete Retrieve request — @bkeeling — https://gitlab.com/ecfx/ecfx-backend/-/merge_requests/6610
- [mentioned] ecfx/ecfx-dashboard!2227 Notice case number — @smtsuchi — https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2227#note_2
- [assigned] epicmax/site#3 Site copy — @x — https://gitlab.com/epicmax/site/-/issues/3" "$out" "one line per pending to-do, oldest first, MR as path!iid and issue as path#iid, with its url"
echo '[]' > "$FIX/todos.json"
assert_eq "(none)" "$(todos "$(run collect --since 2026-09-20T00:00:00Z)")" "no to-dos prints (none)"
out=$(GLAB_DOWN=1 run collect --since 2026-09-20T00:00:00Z)
assert_eq "(GitLab unavailable)" "$(todos "$out")" "GitLab down is noted, and the digest keeps going"
assert_contains "$out" "## Team plugins" "including the final section"
reset
echo '{"message":"401 Unauthorized"}' > "$FIX/todos.json"
assert_eq "(none)" "$(todos "$(run collect --since 2026-09-20T00:00:00Z)")" "an unexpected non-array body is treated as none, not a crash"

echo "start-day — GitLab to-dos on MRs already merged or closed (F-131)"
reset
cat > "$FIX/todos.json" <<'JSON'
[{"id":1,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"ejjung"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":7393,"title":"Merged already","state":"merged","web_url":"w7393"},"target_url":"w7393","body":"b","created_at":"2026-12-14T23:00:00.000Z"},
 {"id":2,"project":{"id":9,"path_with_namespace":"epicmax/site"},"author":{"username":"x"},"action_name":"assigned","target_type":"Issue","target":{"iid":4,"title":"Closed issue","state":"closed","web_url":"w4"},"target_url":"w4","body":"b","created_at":"2026-12-14T23:10:00.000Z"},
 {"id":3,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"dan"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":6612,"title":"Still open","state":"opened","web_url":"w6612"},"target_url":"w6612","body":"b","created_at":"2026-12-14T23:20:00.000Z"}]
JSON
assert_eq "- [review requested] ecfx/ecfx-backend!6612 Still open — @dan — w6612" "$(todos "$(run collect --since 2026-09-20T00:00:00Z)")" "a to-do on a merged MR or a closed issue is dropped; an open one stays"

echo "start-day — GitLab to-dos on MRs I already approved (D-011)"
reset
cat > "$FIX/todos.json" <<'JSON'
[{"id":1,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"bkeeling"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":6610,"project_id":3,"title":"Delete Retrieve request","author":{"username":"bkeeling"},"web_url":"w6610"},"target_url":"w6610","body":"b","created_at":"2026-10-08T06:00:00.000Z"},
 {"id":2,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"bkeeling"},"action_name":"mentioned","target_type":"MergeRequest","target":{"iid":6610,"project_id":3,"title":"Delete Retrieve request","author":{"username":"bkeeling"},"web_url":"w6610"},"target_url":"w6610#n","body":"b","created_at":"2026-10-08T06:10:00.000Z"},
 {"id":3,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"carol"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":6611,"project_id":3,"title":"Other","author":{"username":"carol"},"web_url":"w6611"},"target_url":"w6611","body":"b","created_at":"2026-10-08T06:20:00.000Z"},
 {"id":4,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"carol"},"action_name":"mentioned","target_type":"MergeRequest","target":{"iid":6612,"project_id":3,"title":"Mine","author":{"username":"me"},"web_url":"w6612"},"target_url":"w6612","body":"b","created_at":"2026-10-08T06:30:00.000Z"}]
JSON
echo '{"approved_by":[{"user":{"username":"bkeeling"}},{"user":{"username":"me"}}]}' > "$FIX/approvals-3-6610.json"
echo '{"approved_by":[{"user":{"username":"someone"}}]}' > "$FIX/approvals-3-6611.json"
out=$(todos "$(run collect --since 2026-09-20T00:00:00Z)")
assert_eq "- [review requested] ecfx/ecfx-backend!6610 Delete Retrieve request (approved by you — no review) — @bkeeling — w6610
- [mentioned] ecfx/ecfx-backend!6610 Delete Retrieve request (approved by you — no review) — @bkeeling — w6610#n
- [review requested] ecfx/ecfx-backend!6611 Other — @carol — w6611
- [mentioned] ecfx/ecfx-backend!6612 Mine — @carol — w6612" "$out" "to-dos on an MR I approved are marked; others and my own MR are not"
assert_eq "1" "$(grep -c 'merge_requests/6610/approvals' "$FIX/approvals.log")" "one approvals call per MR, though two to-dos point at it"
assert_eq "0" "$(grep -c 'merge_requests/6612/approvals' "$FIX/approvals.log")" "no approvals call for my own MR"
out=$(APPROVALS_FAIL=1 run collect --since 2026-09-20T00:00:00Z)
assert_eq "- [review requested] ecfx/ecfx-backend!6610 Delete Retrieve request — @bkeeling — w6610" "$(todos "$out" | head -1)" "a failed approvals lookup leaves the to-do listed, unmarked"
assert_contains "$out" "## Jira" "and the digest keeps going"

echo "start-day — GitLab to-dos on MRs whose last review from me is unaddressed (F-050)"
reset
cat > "$STUBS/triage.py" <<'EOF'
import os, sys
sys.stdout.write(open(os.environ["FIX"] + "/triage.json").read())
EOF
cat > "$FIX/todos.json" <<'JSON'
[{"id":1,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"carol"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":6611,"project_id":3,"title":"Other","author":{"username":"carol"},"web_url":"w6611"},"target_url":"w6611","body":"b","created_at":"2026-10-08T06:20:00.000Z"},
 {"id":2,"project":{"id":3,"path_with_namespace":"ecfx/ecfx-backend"},"author":{"username":"dan"},"action_name":"review_requested","target_type":"MergeRequest","target":{"iid":6620,"project_id":3,"title":"Fresh","author":{"username":"dan"},"web_url":"w6620"},"target_url":"w6620","body":"b","created_at":"2026-10-08T06:40:00.000Z"}]
JSON
echo '{"buckets":{"review_now":[{"ref":"ecfx/ecfx-backend!6620","title":"Fresh","author":"dan","context":"first time at you"}],"waiting_on_author":[{"ref":"ecfx/ecfx-backend!6611","title":"Other","author":"carol","context":"no activity since your last review"}]}}' > "$FIX/triage.json"
out=$(START_DAY_TRIAGE="$STUBS/triage.py" run collect --since 2026-09-20T00:00:00Z)
assert_eq "- [review requested] ecfx/ecfx-backend!6611 Other (waiting on author — my last review is unaddressed, leave out) — @carol — w6611
- [review requested] ecfx/ecfx-backend!6620 Fresh — @dan — w6620" "$(todos "$out")" "a to-do on an MR waiting on its author is marked; a fresh one is not"
assert_contains "$out" "- [waiting_on_author] ecfx/ecfx-backend!6611 Other — @carol: no activity since your last review" "the review queue still lists it, from the same triage run"
out=$(START_DAY_TRIAGE=/nonexistent/triage.py run collect --since 2026-09-20T00:00:00Z)
assert_eq "- [review requested] ecfx/ecfx-backend!6611 Other — @carol — w6611" "$(todos "$out" | head -1)" "without triage the to-do is listed, unmarked"

echo "start-day — QA candidates (Ready for QA, not mine)"
reset
# curl answers only the Ready for QA search; the ledger stub answers per key.
cat > "$STUBS/curl" <<'EOF'
#!/bin/bash
for a in "$@"; do case "$a" in jql=*) jql="${a#jql=}" ;; esac; done
echo "${jql:-}" >> "$FIX/jql.log"
case "${jql:-}" in
  *"Ready for QA"*) [ -n "${QA_JIRA_DOWN:-}" ] && exit 22; cat "$FIX/qa.json" ;;
  *) echo '{"issues":[]}' ;;
esac
EOF
cat > "$STUBS/qa-ledger.py" <<'EOF'
import json, sys
stages = {
    "ECFX-1": {},
    "ECFX-2": {"review": {"state": "done", "holder": None}},
    "ECFX-3": {"review": {"state": "live", "holder": {"holder": "Ann@mac/qa-review", "stage": "review"}}},
}
key = sys.argv[-1]
if key not in stages:
    sys.exit(3)
print(json.dumps({"key": key, "stages": stages[key]}))
EOF
chmod +x "$STUBS/curl"
qa_issue() { printf '{"key":"%s","fields":{"summary":"%s","priority":{"name":"%s"},"issuetype":{"name":"%s"},"assignee":%s}}' "$1" "$2" "$3" "$4" "$5"; }
cat > "$FIX/qa.json" <<EOF
{"issues":[$(qa_issue ECFX-1 "Roles page read-only" Highest Bug '{"displayName":"Bill"}'),
$(qa_issue ECFX-2 "Paging parameter" High Task '{"displayName":"Adam"}'),
$(qa_issue ECFX-3 "Decrypt stream" Medium Task null),
$(qa_issue ECFX-4 "Title provider refactor" Low Task '{"displayName":"EJ"}')]}
EOF
run_qa() {
    (PATH="$STUBS:$PATH" FIX="$FIX" DIARY_DIR="$DIARY" START_DAY_STATE="$STATE" START_DAY_POLL_DELAY=0 \
     JIRA_EMAIL=me@x JIRA_API_TOKEN=t START_DAY_QA_LEDGER="${QA_LEDGER:-$STUBS/qa-ledger.py}" START_DAY_TRIAGE=/nonexistent \
     REPOS_SYNC_SILENT=1 "$SCRIPT" collect --since 2026-09-20T00:00:00Z 2>&1)
}
qa() { printf '%s\n' "$1" | awk '/^## QA candidates/{f=1;next} /^## /{if(f)exit} f'; }
out=$(qa "$(run_qa)")
assert_contains "$(cat "$FIX/jql.log")" 'status = "Ready for QA" AND (assignee != currentUser() OR assignee is EMPTY)' "searches Ready for QA tickets that are not mine"
assert_contains "$out" "- ECFX-1 [Highest] Bug, Bill: Roles page read-only — QA: unclaimed" "an untouched ticket reads unclaimed"
assert_contains "$out" "- ECFX-2 [High] Task, Adam: Paging parameter — QA: review done" "a reviewed ticket shows its stages"
assert_contains "$out" "- ECFX-3 [Medium] Task, unassigned: Decrypt stream — QA: review live (Ann@mac/qa-review)" "a live claim names who holds it"
assert_contains "$out" "- ECFX-4 [Low] Task, EJ: Title provider refactor — QA: ledger unavailable" "a ledger failure is shown, not read as unclaimed"
out=$(qa "$(QA_LEDGER=/nonexistent/qa_ledger.py run_qa)")
assert_contains "$out" "QA: ledger unknown (no claude-components checkout)" "without the ledger tool each ticket says so"
cat > "$FIX/qa.json" <<<'{"issues":[]}'
assert_eq "(none)" "$(qa "$(run_qa)" | sed '/^$/d')" "no Ready for QA tickets prints (none)"
out=$(qa "$(QA_JIRA_DOWN=1 run_qa)")
assert_contains "$out" "(Jira unavailable)" "a failed search says so"
out=$(run collect --since 2026-09-20T00:00:00Z)
assert_contains "$(qa "$out")" "(Jira credentials missing" "without credentials the section says so"
rm -f "$STUBS/curl" "$STUBS/qa-ledger.py"

echo "start-day — Jira mentions of me"
reset
# curl answers by URL: myself, the mention search, each ticket's comments and changelog.
cat > "$STUBS/curl" <<'EOF'
#!/bin/bash
for a in "$@"; do case "$a" in http*) url="$a" ;; jql=*) jql="${a#jql=}" ;; esac; done
echo "${jql:-$url}" >> "$FIX/jira.log"
case "$url" in
  */myself) cat "$FIX/myself.json" ;;
  */search/jql) case "${jql:-}" in
      *"text ~"*) [ -n "${MENTIONS_DOWN:-}" ] && exit 22; cat "$FIX/mentions.json" ;;
      *) echo '{"issues":[]}' ;;
    esac ;;
  */comment) k="${url%/comment}"; cat "$FIX/comments-${k##*/}.json" ;;
  */issue/*) cat "$FIX/changelog-${url##*/}.json" ;;
  *) exit 22 ;;
esac
EOF
chmod +x "$STUBS/curl"
echo '{"accountId":"acc-me","timeZone":"America/Los_Angeles"}' > "$FIX/myself.json"
adf() { # text [mention-account-id]
  jq -cn --arg t "$1" --arg id "${2:-}" '{type: "doc", version: 1, content: [{type: "paragraph", content:
    ((if $id == "" then [] else [{type: "mention", attrs: {id: $id, text: "@Me"}}] end) + [{type: "text", text: $t}])}]}'
}
comment() { # id author-id author-name created body
  jq -cn --arg id "$1" --arg aid "$2" --arg who "$3" --arg at "$4" --argjson body "$5" \
    '{id: $id, author: {accountId: $aid, displayName: $who}, created: $at, updated: $at, body: $body}'
}
issue() { # key summary status created description
  jq -cn --arg k "$1" --arg s "$2" --arg st "$3" --arg c "$4" --argjson d "$5" \
    '{key: $k, fields: {summary: $s, status: {name: $st}, created: $c, reporter: {accountId: "acc-mel", displayName: "Melissa"}, description: $d}}'
}
none='null'
cat > "$FIX/mentions.json" <<EOF
{"issues":[$(issue ECFX-100 "Timeload export" "To-Do" 2026-10-01T10:00:00.000-0700 "$none"),
 $(issue ECFX-200 "Cases filters" "In Progress" 2026-10-01T10:00:00.000-0700 "$none"),
 $(issue ECFX-300 "Subtype mapping" "To-Do" 2026-11-07T09:00:00.000-0800 "$(adf " please size this" acc-me)"),
 $(issue ECFX-400 "Old spec" "To-Do" 2026-09-01T09:00:00.000-0700 "$(adf " owns the API part" acc-me)")]}
EOF
cat > "$FIX/comments-ECFX-100.json" <<EOF
{"comments":[$(comment 3 acc-bill Bill 2026-11-08T09:00:00.000-0800 "$(adf "unrelated note, no mention")"),
 $(comment 2 acc-shoha Shoha 2026-11-07T16:10:25.973-0800 "$(adf " could you pull which firms exported a time load report" acc-me)"),
 $(comment 1 acc-ann Ann 2026-11-01T10:00:00.000-0700 "$(adf " an old question from last week" acc-me)")]}
EOF
cat > "$FIX/comments-ECFX-200.json" <<EOF
{"comments":[$(comment 5 acc-me Me 2026-11-06T10:00:00.000-0800 "$(adf "will do")"),
 $(comment 4 acc-levi Levi 2026-11-06T08:40:04.096-0800 "$(adf " QA found one bug on the Cases page" acc-me)")]}
EOF
echo '{"comments":[]}' > "$FIX/comments-ECFX-300.json"
echo '{"comments":[]}' > "$FIX/comments-ECFX-400.json"
echo '{"changelog":{"histories":[{"created":"2026-11-08T11:00:00.000-0800","author":{"accountId":"acc-dave","displayName":"Dave"},"items":[{"field":"description"}]},{"created":"2026-09-02T11:00:00.000-0700","author":{"accountId":"acc-dave","displayName":"Dave"},"items":[{"field":"description"}]}]}}' > "$FIX/changelog-ECFX-400.json"
run_mentions() {
    (PATH="$STUBS:$PATH" FIX="$FIX" DIARY_DIR="$DIARY" START_DAY_STATE="$STATE" START_DAY_POLL_DELAY=0 TZ=UTC \
     JIRA_EMAIL=me@x JIRA_API_TOKEN=t START_DAY_QA_LEDGER=/nonexistent START_DAY_TRIAGE=/nonexistent \
     REPOS_SYNC_SILENT=1 "$SCRIPT" collect --since 2026-11-06T07:28:40Z 2>&1)
}
mentions() { printf '%s\n' "$1" | awk '/^## Jira mentions of me/{f=1;next} /^## /{if(f)exit} f' | sed '/^$/d'; }
full=$(run_mentions); out=$(mentions "$full")
assert_contains "$(cat "$FIX/jira.log")" 'project = ECFX AND text ~ "acc-me" AND updated >= "2026/11/05 23:28"' "searches mentions of the accountId from myself, the window in Jira's time zone"
assert_contains "$(cat "$FIX/jira.log")" 'assignee CHANGED TO currentUser() AFTER "2026/11/05 23:28"' "the other Jira searches use Jira's time zone too"
assert_contains "$out" '- ECFX-100 [To-Do] Timeload export — comment by Shoha, Sun 00:10 — awaiting reply: "@Me could you pull which firms exported a time load report"' "a mention is listed with ticket, status, author, local time and text, awaiting reply"
assert_lacks "$out" "unrelated note" "a comment without a mention is ignored"
assert_lacks "$out" "an old question" "a mention older than the window is ignored"
assert_contains "$out" '- ECFX-200 [In Progress] Cases filters — comment by Levi, Fri 16:40 — replied: "@Me QA found one bug on the Cases page"' "a mention I answered since is marked replied"
assert_contains "$out" '- ECFX-300 [To-Do] Subtype mapping — description by Melissa, Sat 17:00 — awaiting reply: "@Me please size this"' "a new ticket whose description mentions me is listed"
assert_contains "$out" '- ECFX-400 [To-Do] Old spec — description edit by Dave, Sun 19:00 — awaiting reply' "an older ticket's description counts when edited in the window"
assert_eq "4" "$(grep -c '^- ' <<<"$out")" "one line per mention, nothing else"
echo '{"issues":[]}' > "$FIX/mentions.json"
assert_eq "(none)" "$(mentions "$(run_mentions)")" "no mentions prints (none)"
full=$(MENTIONS_DOWN=1 run_mentions)
assert_eq "(Jira unavailable)" "$(mentions "$full")" "a failed search says so"
assert_contains "$full" "## Team plugins" "and the digest keeps going"
echo '{}' > "$FIX/myself.json"
assert_eq "(Jira unavailable)" "$(mentions "$(run_mentions)")" "no accountId from myself says Jira unavailable"
assert_contains "$(mentions "$(run collect --since 2026-11-06T07:28:40Z)")" "(Jira credentials missing" "without credentials the section says so"
rm -f "$STUBS/curl"

echo "start-day save — trailing diary refs"
reset
printf '%s\n' '- [ ] ECFX-1 thing [dashboard!1](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/1)' \
  | (PATH="$STUBS:$PATH" DIARY_DIR="$DIARY" START_DAY_STATE="$STATE" "$SCRIPT" save >/dev/null)
saved=$(sed -n '/start-day:start/,/start-day:end/p' "$DIARY/$(date +%F).md" | sed '1d;$d')
assert_eq "- [ ] ECFX-1 thing dashboard!1  [↗][dashboard!1]

[dashboard!1]: https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/1" "$saved" "save files the plan with trailing refs"
rm -f "$DIARY/$(date +%F).md"

echo "start-day save — one line per ticket"
save() { (PATH="$STUBS:$PATH" DIARY_DIR="$DIARY" START_DAY_STATE="$STATE" "$SCRIPT" save 2>&1 >/dev/null); }
reset
err=$(printf '%s\n' '**Merge**' '- [ ] merge backend!6718 (ecfx-14260)' '**First**' '- [ ] ECFX-14260 reply to @bob on backend!6718' | save); rc=$?
assert_eq 1 "$rc" "a ticket on two lines is refused"
assert_contains "$err" "ecfx-14260" "the refusal names the ticket"
[ ! -e "$DIARY/$(date +%F).md" ] && pass "nothing is filed when refused" || fail "nothing is filed when refused" "diary was written"
err=$(printf '%s\n' '- [ ] ecfx-14260 backend!6718: reply to @bob, then merge' '  - [ ] reply to @bob (ecfx-14260)' '  - [ ] merge' \
  '- [ ] ecfx-17419 dashboard half waits on ecfx-17418' '- [ ] ecfx-17418 offer Retry only for recoverable failures' \
  '- [ ] reply to @anna in DM' '- [ ] review @carol'"'"'s dashboard!9' | save); rc=$?
assert_eq 0 "$rc" "children, later mentions and keyless lines are not duplicates ($err)"
rm -f "$DIARY/$(date +%F).md"

echo "start-day save — a new-format day refuses old-style lines"
reset
mkdir -p "$DIARY/.agent"
printf '# agent notes %s\n' "$(date +%F)" > "$DIARY/.agent/$(date +%F).md"
err=$(printf '%s\n' '- [ ] ecfx-1 thing · waiting on Levi' | save); rc=$?
assert_eq 1 "$rc" "a ' · ' line is refused on a new-format day"
assert_contains "$err" "ecfx-1 thing · waiting on Levi" "and the refusal names the line"
err=$(printf '%s\n' '- [ ] ecfx-1 thing' '  - [ ] step  [↗][dashboard!1]' | save); rc=$?
assert_eq 1 "$rc" "a child with [↗] is refused"
assert_contains "$err" "[↗][dashboard!1]" "and the refusal names it"
err=$(printf '%s\n' '- [ ] ecfx-1 thing' '' '[dashboard!1]: https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/1' | save); rc=$?
assert_eq 1 "$rc" "a [label]: url line is refused"
[ ! -e "$DIARY/$(date +%F).md" ] && pass "nothing is filed when refused" || fail "nothing is filed when refused" "diary was written"
err=$(printf '%s\n' '**Now**' '- [ ] ecfx-1 thing' '  - [ ] step' '- [ ] reply to Levi <!-- p3 -->' | save); rc=$?
assert_eq 0 "$rc" "a clean plan is saved on a new-format day ($err)"
rm -f "$DIARY/$(date +%F).md"
rm -f "$DIARY/.agent/$(date +%F).md"
err=$(printf '%s\n' '- [ ] ecfx-1 thing · waiting on Levi' | save); rc=$?
assert_eq 0 "$rc" "the same plan saves on an old-format day ($err)"
rm -f "$DIARY/$(date +%F).md"

echo "start-day — open obligations collect due/overdue first"
reset
rm -rf "$SANDBOX/ob"
OB="$SANDBOX/ob"
RUN_DAY_STATE_DIR="$OB" "$TEST_DIR/obligation" add --key ECFX-1 --action 'answer Levi' --owner user --trigger 'date:2020-01-01' >/dev/null
RUN_DAY_STATE_DIR="$OB" "$TEST_DIR/obligation" add --key ECFX-2 --action 'future follow-up' --owner main --trigger 'date:2099-01-01' >/dev/null
out=$(RUN_DAY_STATE_DIR="$OB" run collect --since 2026-09-20T00:00:00Z)
section_of_ob() { printf '%s\n' "$1" | awk '/^## Open obligations/{f=1;next} /^## /{if(f)exit} f'; }
obout=$(section_of_ob "$out")
assert_contains "$obout" "Due/overdue:" "the digest has the obligations section with due/overdue first"
assert_contains "$obout" "O-1 | key=ECFX-1 | owner=user | trigger=date:2020-01-01 | overdue 2020-01-01 | answer Levi" "a due/overdue obligation appears mechanically"
assert_contains "$obout" "O-2 | key=ECFX-2 | owner=main | trigger=date:2099-01-01 | due 2099-01-01 | future follow-up" "future open obligations are listed too"
headings=$(grep '^## ' <<<"$out" | awk '/^## Still open/{a=NR} /^## Open obligations/{b=NR} /^## My open MRs/{c=NR} END{print (a<b && b<c ? "yes" : "no")}')
assert_eq "yes" "$headings" "obligations sit after Still open and before My open MRs"
rm -rf "$OB"

echo "start-day — carry-over shows the last day's agent notes"
reset
ago() { date -v-"$1"d +%F 2>/dev/null || date -d "$1 days ago" +%F; }
last=$(ago 1)
printf '%s\n' '### ECFX' '- [ ] ECFX-17482 dashboard fix' > "$DIARY/$last.md"
mkdir -p "$DIARY/.agent"
printf '%s\n' '<!-- written by day-agent, do not edit -->' "# agent notes $last" '## ecfx-17482' \
  '- mr: dashboard!2289 https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2289' '- 11:40 done: merged dec5a42eb2' > "$DIARY/.agent/$last.md"
out=$(run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "Agent notes from $last:" "the carry-over names the agent notes' day"
assert_contains "$out" "## ecfx-17482" "the carry-over shows the agent file's sections"
assert_contains "$out" "- 11:40 done: merged dec5a42eb2" "the carry-over shows the agent entries"
assert_lacks "$out" "do not edit" "the <!-- lines of the agent file are dropped"
rm -rf "$DIARY/.agent" "$DIARY/$last.md"

echo "start-day — carry-over without agent notes"
reset
last=$(ago 3)
printf '%s\n' '### ECFX' '- [ ] ECFX-17482 dashboard fix' > "$DIARY/$last.md"
out=$(run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "(no agent notes)" "a day without an agent file says so"
assert_contains "$out" "- [ ] ECFX-17482 dashboard fix" "the diary dump is still printed"
rm -f "$DIARY/$last.md"

echo "start-day — items left off a plan stay open"
reset
two=$(ago 2); one=$(ago 1); today=$(date +%F)
printf '%s\n' '### ECFX' '<!-- start-day:start -->' '**Today**' '- [ ] ecfx-300 investigate the filter bug' '- [X] ecfx-301 merged' '<!-- start-day:end -->' > "$DIARY/$two.md"
printf '%s\n' '### ECFX' '<!-- start-day:start -->' '**First**' '- [/] ecfx-302 answer Bob' '<!-- start-day:end -->' > "$DIARY/$one.md"
out=$(run collect --since 2026-09-20T00:00:00Z)
still=$(awk '/^## Still open from earlier plans/{f=1;next} /^## /{if(f)exit} f' <<<"$out")
assert_contains "$still" "- [ ] ecfx-300 investigate the filter bug" "an item open two days ago but missing from yesterday's plan is listed"
assert_contains "$still" "first planned $two, 2 days open, last on the plan $two (Today)" "with when it was planned"
assert_contains "$still" "- [/] ecfx-302 answer Bob" "yesterday's open item too"
assert_lacks "$still" "ecfx-301" "a ticked item is not"
mkdir -p "$DIARY/.agent"; printf '# agent notes %s\n' "$today" > "$DIARY/.agent/$today.md"
err=$(printf '%s\n' '**First**' '- [/] ecfx-302 answer Bob, then merge' | save); rc=$?
assert_eq 0 "$rc" "save passes a plan that leaves an open item out"
assert_contains "$err" "still open but not on this plan (tracked, listed again tomorrow): ecfx-300 investigate the filter bug" "and names it, without refusing"
assert_contains "$(PATH="$STUBS:$PATH" DIARY_DIR="$DIARY" "$TEST_DIR/plan-open" list --date "$(date -v+1d +%F 2>/dev/null || date -d tomorrow +%F)")" "ecfx-300 investigate the filter bug" "the next day it is listed again: omission never closes it"
err=$(printf '%s\n' '**First**' '- [/] ecfx-302 answer Bob' '**Today**' '- [-] ecfx-300 investigate the filter bug' | save)
assert_lacks "$err" "still open" "a plan with every open item says nothing"
assert_lacks "$(DIARY_DIR="$DIARY" "$TEST_DIR/plan-open" list)" "ecfx-300" "the user's [-] dismisses it"
rm -rf "$DIARY/.agent" "$DIARY/$two.md" "$DIARY/$one.md" "$DIARY/$today.md"

echo "start-day — worktrees: collect prunes them itself"
reset
out=$(run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "## Worktrees (pruned)" "collect has its own worktrees section"
assert_contains "$out" "2 worktrees removed" "clean-worktrees' line is in it"

if [ -s "$SANDBOX/clean-worktrees.log" ]; then PASS=$((PASS + 1)); else
  FAIL=$((FAIL + 1)); echo "  FAIL: collect never ran clean-worktrees"; fi

echo "start-day — review notes: a note owed a reply keeps its body"
reset
long=$(printf 'x%.0s' $(seq 1 300))
cat > "$FIX/mrs.json" <<EOF
[{"project_id":12,"iid":7,"references":{"full":"grp/app!7"},"title":"fix thing","source_branch":"ecfx-1","target_branch":"main","draft":false,"web_url":"https://x/7","updated_at":"2026-09-25T00:00:00Z"}]
EOF
echo '{"detailed_merge_status":"mergeable"}' > "$FIX/detail-7.json"
printf '%s' "[{\"author\":{\"username\":\"levi\"},\"created_at\":\"2026-09-26T00:00:00Z\",\"system\":false,\"resolvable\":false,\"resolved\":false,\"body\":\"$long TAILMARK\"}]" > "$FIX/notes-7.json"
out=$(run collect --since 2026-09-20T00:00:00Z)
assert_contains "$out" "awaiting my reply" "the note is marked as owed"
assert_contains "$out" "TAILMARK" "a note owed a reply keeps more than 220 characters"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

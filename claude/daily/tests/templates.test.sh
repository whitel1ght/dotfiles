#!/usr/bin/env bash
# Structure checks for the prompt templates: every placeholder is one the command knows how to fill,
# and the report contract the orchestrator parses is present.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$TEST_DIR/../templates"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
lacks() { grep -qF -- "$2" "$1" && fail "$3" "[$2] unexpectedly in $1" || pass "$3"; }
has() { grep -qF -- "$2" "$1" && pass "$3" || fail "$3" "[$2] missing from $1"; }

BRIEF_KEYS="KEY SUMMARY REPO WORKTREE BRANCH DESCRIPTION DONE_WHEN PROJECT"
ROUND_KEYS="KEY REPO MR_IID WORKTREE BRANCH MR_URL PROJECT_PATH EVENT_LINE REPLY_FILE PROJECT"

unknown() { # file, allowed-keys
  grep -o '{{[A-Z_]*}}' "$1" | tr -d '{}' | sort -u | while read -r k; do
    case " $2 " in *" $k "*) ;; *) echo "$k" ;; esac
  done
}

echo "== ticket-brief =="
f="$T/ticket-brief.md"
for k in $BRIEF_KEYS; do has "$f" "{{$k}}" "has {{$k}}"; done
has "$f" "Draft means the work is unfinished" "a draft means unfinished work"
has "$f" 'Depends on: <repo>!<iid>, merge after it' "a dependency goes in the MR description"
[ -z "$(unknown "$f" "$BRIEF_KEYS")" ] && pass "no unknown placeholders" || fail "unknown placeholders" "$(unknown "$f" "$BRIEF_KEYS")"
has "$f" "memory:" "ends with the memory block"
has "$f" "decision: {title, context, decision, consequences} | none" "memory block has the decision field"
has "$f" "state_change:" "memory block has state_change"
has "$f" "**Draft**" "states the Draft MR rule"
has "$f" "never write to \`~/wiki\`" "forbids vault writes"
has "$f" "except \`~/wiki/work/system/\` and \`~/wiki/tools/\`" "allows the system and tools pages"
has "$f" "Batch independent tool calls" "carries the batching rule"
has "$f" "Unknown CLI syntax" "carries the unknown-CLI probe rule"
has "$f" "/mr-description" "runs /mr-description before creating the MR"
has "$f" "Never substitute Playwright or a terminal browser" "browser QA is the orchestrator's, never Playwright"
has "$f" "Do not run Duplo Cloud or production checks or changes" "name Duplo work for the orchestrator"
has "$f" "fails before the fix" "writes a fail-before test where possible"

echo "== approach-brief =="
f="$T/approach-brief.md"
APPROACH_KEYS="KEY SUMMARY REPO WORKTREE BRANCH DESCRIPTION DONE_WHEN"
for k in $APPROACH_KEYS; do has "$f" "{{$k}}" "has {{$k}}"; done
[ -z "$(unknown "$f" "$APPROACH_KEYS")" ] && pass "no unknown placeholders" || fail "unknown placeholders" "$(unknown "$f" "$APPROACH_KEYS")"
has "$f" "read-only approach investigator" "is read-only"
has "$f" "Do not edit code" "forbids editing code"
has "$f" "Do not run Duplo Cloud or production checks or changes" "names Duplo work for the orchestrator"
has "$f" "Decision needed: yes" "asks for the user decision line"
has "$f" "Batch independent tool calls" "carries the batching rule"
has "$f" "Unknown CLI syntax" "carries the unknown-CLI probe rule"

echo "== review-round-brief =="
f="$T/review-round-brief.md"
for k in $ROUND_KEYS; do has "$f" "{{$k}}" "has {{$k}}"; done
[ -z "$(unknown "$f" "$ROUND_KEYS")" ] && pass "no unknown placeholders" || fail "unknown placeholders" "$(unknown "$f" "$ROUND_KEYS")"
has "$f" "shared:mr-review-response" "names the reply skill"
lacks "$f" "Claude Opus 5.5" "no hard-coded model in the commit trailer"
has "$f" "commit trailer" "trailer follows the repo or session convention"
has "$f" "Stop before its step 5" "stops before the post step"
has "$f" "discussion:" "reports the discussion id"
has "$f" "reply_file:" "reports the reply file"
has "$f" "memory:" "ends with the memory block"
has "$f" "never write to \`~/wiki\`" "forbids vault writes"
has "$f" "except \`~/wiki/work/system/\` and \`~/wiki/tools/\`" "allows the system and tools pages"
has "$f" "no Slack, no Jira transition" "forbids Slack posts and Jira transitions"
has "$f" "Run only the tests that cover your fixes" "targeted tests only in a review round"
has "$f" "full checks once before shipping" "full checks belong to ship-mr"
has "$f" "Do not run Duplo Cloud or production checks or changes" "name Duplo work for the orchestrator"
has "$f" "Batch independent tool calls" "carries the batching rule"
has "$f" "Unknown CLI syntax" "carries the unknown-CLI probe rule"

echo "== review-brief =="
f="$T/review-brief.md"
REVIEW_KEYS="KEY TITLE AUTHOR REPO MR_IID MR_URL PROJECT_PATH BRANCH HEAD WORKTREE KIND REVIEW_FILE PROJECT"
for k in $REVIEW_KEYS; do has "$f" "{{$k}}" "has {{$k}}"; done
[ -z "$(unknown "$f" "$REVIEW_KEYS")" ] && pass "no unknown placeholders" || fail "unknown placeholders" "$(unknown "$f" "$REVIEW_KEYS")"
has "$f" "shared:mr-review" "names the review skill"
has "$f" "**Draft only.**" "drafts, never posts"
has "$f" "You never run \`glab mr note\`, \`glab mr approve\`" "forbids posting and approving"
has "$f" "verdict:" "reports the verdict"
has "$f" "review_file:" "reports the review file"
has "$f" "memory:" "ends with the memory block"
has "$f" "never write to \`~/wiki\`" "forbids vault writes"
has "$f" "Batch independent tool calls" "carries the batching rule"
has "$f" "Unknown CLI syntax" "carries the unknown-CLI probe rule"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

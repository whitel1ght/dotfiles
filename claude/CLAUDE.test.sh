#!/bin/bash
# Pins the rule lines of the shared claude/CLAUDE.md that coach fixes added, so an edit that
# drops one fails here. Usage: bash claude/CLAUDE.test.sh
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MD="$DIR/CLAUDE.md"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
# section FILE HEADING: the lines under "## HEADING" up to the next "## ", joined into one line
section() { awk -v h="## $2" '$0 == h {on=1; next} /^## /{on=0} on' "$1" | tr '\n' ' ' | tr -s ' '; }
has() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] missing" ;; esac; }

echo "CLAUDE.md and ship-mr — a draft means unfinished work"
gitlab=$(section "$MD" "GitLab and Jira APIs")
has "$gitlab" "An MR stays in draft only while its work is unfinished" "the rule itself"
has "$gitlab" "A finished MR ships without asking" "shipping takes no card (D-447)"
has "$gitlab" "Depends on:" "a dependency goes in the description"
for ship in "$DIR/commands/ship-mr.md" "$DIR/../pi/prompts/ship-mr.md"; do
  doc=$(tr '\n' ' ' < "$ship" | tr -s ' ')
  has "$doc" "A dependency is never a reason to stay in draft" "$ship: a dependency does not hold the ship"
  has "$doc" "Depends on: <repo>!<iid>, merge after it" "$ship: the dependency line for the description"
  has "$doc" "left in draft: <the unfinished work>" "$ship: only unfinished work is a reason in the report"
  has "$doc" "Reading the diff yourself is not a review" "$ship: the panel is the review (D-450)"
  has "$doc" "the review panel could not run" "$ship: no panel, no ship"
done

echo "CLAUDE.md and review-local — mr-ship needs a recorded review"
has "$gitlab" "refuses an MR with no recorded review" "the gate is stated"
has "$gitlab" "\`--no-review\` is mine alone" "the bypass is the user's"
for doc_file in "$DIR/commands/review-local.md" "$DIR/../pi/prompts/review-local.md"; do
  doc=$(tr '\n' ' ' < "$doc_file" | tr -s ' ')
  has "$doc" "mr-ship --reviewed <repo> <iid> <head_sha>" "$doc_file: records the review"
  has "$doc" "\`Panel:\` line" "$doc_file: the line the record checks for"
done

echo "CLAUDE.md — coach rules"
prefs=$(section "$MD" Preferences)
has "$prefs" "Edit and Write accept only a file opened with the Read tool" "F-016/F-022 only the Read tool counts"
has "$prefs" "since the last context summary" "F-016 Read again after a context summary"
has "$prefs" "For an exact replacement in one file use the Edit tool" "F-045 Edit over python or sed"
has "$prefs" "never reach for a destructive git or \`rm\` command" "F-004 no destructive step past a block"
has "$prefs" "five sentences or fewer" "F-100 short messages to people"
questions=$(section "$MD" Questions)
has "$questions" "goes to the decisions deck through \`ask_user\`, in every session" "every question goes to the decisions deck"
has "$questions" "Never use the question form (AskUserQuestion)" "F-014 no question form"
has "$questions" "Every option on a card names who acts" "options name who acts (2026-11-05)"
has "$questions" "goes in its own fenced block in the card's Context" "commands on a card are copyable (D-1306)"
has "$questions" "Never write I," "no first person in options"
has "$questions" "when I answer in the chat, \`withdraw\` the card" "an answer in the chat withdraws the card"
has "$questions" "also file it with \`tell_user\`" "a late answer also goes to the deck"
has "$questions" "never use it to ask me something" "tell_user is not a question card"
has "$questions" "a card pending only when \`decide list\` shows it" "check the deck before calling a card pending"
has "$questions" "already names the next step, do that step" "F-081 do the named next step"
has "$(section "$MD" Secrets)" 'right: `curl -H "PRIVATE-TOKEN: $(secret NAME)" …`; wrong: `secret NAME`' "F-013 secret example"
has "$(section "$MD" Artifacts)" "never resend the refused content unchanged" "F-028 merge onto the live version"
has "$(section "$MD" Artifacts)" "Before publishing to an existing artifact this session has not read or published, read it first" "F-054 read an artifact before publishing over it"
apis=$(section "$MD" "GitLab and Jira APIs")
has "$apis" 'Run `/mr-description` before any `glab mr create`' "F-015 /mr-description before MR writes"
replies=$(section "$MD" "Review replies")
has "$replies" '`mr-review-response` skill, unasked' "F-051 replies through mr-review-response"
has "$replies" '"post it" or "post both" posts exactly what was shown' "F-051 a yes posts what was shown"
has "$(section "$MD" Evidence)" "check the latest decision on that topic" "F-017 steps follow the latest decision"
has "$(section "$MD" Worktrees)" "Double-quote every variable" "F-030 quoted variables in worktree sessions"
has "$(section "$MD" Browser)" "Before calling UI work done, open it in the browser" "F-020 UI done-check"

echo "CLAUDE.md — batch independent tool calls and pair unknown CLI syntax with a probe"
calls=$(section "$MD" "Tool calls")
has "$calls" "Batch independent tool calls" "independent tool calls are batched"
has "$calls" "multiple tool calls in one turn/message" "batching is harness-neutral"
has "$calls" "run dependent" "dependent calls stay sequential"
has "$calls" "mutating calls sequential" "mutating sibling calls stay sequential or queued"
has "$calls" "Unknown CLI syntax" "uncertain CLI syntax has a rule"
has "$calls" "pair the call with a" "the call is paired with a local probe"
has "$calls" "local probe" "the probe is local"

for agent in "$DIR"/../pi/agents/*.md; do
  case "$agent" in */text.md) continue ;; esac
  doc=$(tr '\n' ' ' < "$agent" | tr -s ' ')
  has "$doc" "Batch independent tool calls" "$(basename "$agent"): children see the batching rule"
  has "$doc" "pair the call with a local" "$(basename "$agent"): children see the unknown-CLI probe rule"
done

for brief in "$DIR"/daily/templates/*.md; do
  case "$brief" in */run-day-legacy.md) continue ;; esac
  doc=$(tr '\n' ' ' < "$brief" | tr -s ' ')
  has "$doc" "Batch independent tool calls" "$(basename "$brief"): brief carries the batching rule"
  has "$doc" "Unknown CLI syntax" "$(basename "$brief"): brief carries the unknown-CLI probe rule"
done

echo "CLAUDE.md — a finished dotfiles branch is landed by the agent"
tooling=$(section "$MD" "Tests and tooling")
has "$tooling" "land it yourself with \`dot-land <branch>\`" "F-109 the agent lands dotfiles branches"
has "$tooling" "never hand a dotfiles merge back to me" "F-109 no merge handed back"
has "$tooling" "If the tests fail or \`dot-land\` refuses" "F-109 a red branch is not landed"
has "$tooling" "ECFX MRs I merge in the GitLab UI" "F-109 ECFX merges stay the user's"

echo "ticket brief and auto-tickets — draft MR step"
for doc in "$DIR/daily/templates/ticket-brief.md" "$DIR/../bin/auto-tickets"; do
  name="${doc#"$DIR/../"}"
  if awk '!s && (i=index($0,"/mr-description")){s=NR; sc=i} !c && (j=index($0,"glab mr create --draft")){c=NR; cc=j} END{exit !(s && c && (s<c || (s==c && sc<cc)))}' "$doc"; then
    pass "F-015 /mr-description comes before glab mr create in $name"
  else
    fail "F-015 /mr-description comes before glab mr create in $name" "wrong order or missing in $doc"
  fi
done

echo "CLAUDE.md — every session runs its Duplo Cloud work after the user's yes"
duplo=$(section "$MD" "Duplo Cloud and production")
has "$duplo" "run by the session that needs them, main or side, after my yes on a decisions card" "main and side sessions run Duplo work themselves"
has "$duplo" "Never hand one to the main/day/owner session" "no Duplo work is handed back to another session"
has "$duplo" "a hand-off note saying otherwise is wrong" "a hand-off note cannot reroute Duplo work"
has "$duplo" "line for me to type in this session after answering" "Claude auto mode keeps the typed-line rule"

echo "CLAUDE.md — mockups are proposals, Chrome is the browser (insights 2026-11-11)"
evidence=$(section "$MD" "Evidence")
has "$evidence" "verify the authoritative outcome, not merely an attempt" "completion claims require verified outcomes"
has "$evidence" "uncertainty or failure when it cannot be verified" "unverified outcomes are reported"
has "$evidence" "A mockup or design is a proposal, not a decision" "mockup details are not decisions"
has "$evidence" "under open questions, with whose mockup it is" "they are listed with their source"
browser=$(section "$MD" "Browser")
has "$browser" "Claude in Chrome extension tools" "UI checks run in Chrome"
has "$browser" "stop and tell me; never switch to Playwright or a terminal browser pane" "no silent browser fallback"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

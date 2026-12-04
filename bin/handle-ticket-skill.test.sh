#!/bin/bash
# Tests for the MR-count rule and pi's Phase 6 browser handoff in the handle-ticket
# skill, claude and pi twins.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$TEST_DIR")"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
has() { case "$2" in *"$3"*) pass "$1" ;; *) fail "$1" "[$3] not in $4" ;; esac; }
lacks() { case "$2" in *"$3"*) fail "$1" "[$3] unexpectedly in $4" ;; *) pass "$1" ;; esac; }

for harness in claude pi; do
  f="$ROOT/$harness/skills/handle-ticket/SKILL.md"
  text="$(tr '\n' ' ' < "$f" | tr -s ' ')"
  echo "$harness"
  has "$harness: MR count follows the approved approach" "$text" "Open exactly the MRs the approach lists" "$f"
  lacks "$harness: no bare one-MR rule" "$text" "one review cycle, one MR.**" "$f"
  has "$harness: MR phases run once per listed MR" "$text" "run Phases 7–10 once per MR" "$f"
  has "$harness: test plan covers layout, reset and undo" "$text" "also always covers layout" "$f"
done

# Phase 6 in pi is a Claude Code handoff: this harness has no Chrome tools, so the skill
# must hand the exact target and plan over, wait for evidence, and never pass the phase
# silently or fall back to another browser. The Claude twin keeps its own Chrome tools.
pi_skill="$ROOT/pi/skills/handle-ticket/SKILL.md"
pi_text="$(tr '\n' ' ' < "$pi_skill" | tr -s ' ')"
echo "pi Phase 6 handoff"
has "pi: the handoff is stated" "$pi_text" "The Chrome extension tools are not in this harness" "$pi_skill"
has "pi: handoff names the Claude Code session" "$pi_text" 'claude -n <KEY>-qa-r<n>' "$pi_skill"
has "pi: handoff file is numbered per round" "$pi_text" 'qa-handoff-<n>.md' "$pi_skill"
has "pi: a later round keeps the earlier file" "$pi_text" 'never overwrites the plan' "$pi_skill"
has "pi: the handoff goes on a decisions card" "$pi_text" 'ask_user' "$pi_skill"
has "pi: the command sits in the card's Context" "$pi_text" "its own fenced block in the card's Context" "$pi_skill"
has "pi: the card names the key and the round" "$pi_text" 'ECFX-15234 round 1 browser QA' "$pi_skill"
has "pi: the card and the command name the same round" "$pi_text" 'Read /tmp/handle-ticket-ECFX-15234/qa-handoff-1.md' "$pi_skill"
has "pi: the session stays on the branch" "$pi_text" 'Do not switch this worktree' "$pi_skill"
has "pi: the session opens its own tab" "$pi_text" "don't take over a tab I'm using" "$pi_skill"
has "pi: a native dialog stops the run" "$pi_text" 'If a flow needs one, say so and stop' "$pi_skill"
has "pi: re-verify is the next round of the handoff" "$pi_text" 'the next round number' "$pi_skill"
lacks "pi: no stale handoff key" "$pi_text" 'ECFX-1234' "$pi_skill"
lacks "pi: no master comparison asked of the session" "$pi_text" 'also happen on `master`' "$pi_skill"
lacks "pi: no master switch for the browser pass" "$pi_text" 'check the same page on `master`' "$pi_skill"

# B1 regression: every handoff path in the skill quotes the same key and round — the
# placeholders, or the one literal example. A path that mixes them sends the session
# to a file nothing writes.
bad_paths="$(grep -oE '/tmp/handle-ticket-[^/ ]+/qa-handoff[^ )`"]*' "$pi_skill" \
  | grep -vE '^/tmp/handle-ticket-(<KEY>|ECFX-15234)/qa-handoff-(<n>|1)\.md$' | sort -u)"
if [ -z "$bad_paths" ]; then
  pass "pi: every handoff path uses the same key and round"
else
  fail "pi: every handoff path uses the same key and round" "$bad_paths"
fi
has "pi: handoff carries the absolute worktree" "$pi_text" 'the absolute worktree path (`pwd -P`)' "$pi_skill"
has "pi: handoff carries the confirmed URL" "$pi_text" '(HTTP 200)' "$pi_skill"
has "pi: the session waits for the evidence" "$pi_text" "end the turn and wait for that session's reply" "$pi_skill"
has "pi: no Phase 7 without evidence" "$pi_text" "do not start Phase 7 while this round has no evidence" "$pi_skill"
has "pi: evidence is checked, not trusted" "$pi_text" 'That reply is evidence, not a verdict' "$pi_skill"
has "pi: screenshots and console stay required" "$pi_text" 'A screenshot of each key state' "$pi_skill"
has "pi: review fixes re-verify through the handoff" "$pi_text" 'through the same 6b handoff' "$pi_skill"
has "pi: backend-only path still skips Phase 6" "$pi_text" 'Skip entirely for backend-only work' "$pi_skill"
has "pi: no browser fallback" "$pi_text" 'Never substitute Playwright, a terminal browser, or a click-through by the user' "$pi_skill"
lacks "pi: no Claude-only browser tools" "$pi_text" 'ToolSearch' "$pi_skill"
lacks "pi: no claude-in-chrome skill to invoke" "$pi_text" 'claude-in-chrome' "$pi_skill"
lacks "pi: no read_console_messages tool call" "$pi_text" 'read_console_messages' "$pi_skill"
lacks "pi: no stale close-the-tab step" "$pi_text" "Close the tab when you're done" "$pi_skill"
claude_skill="$ROOT/claude/skills/handle-ticket/SKILL.md"
has "claude: keeps its Chrome tools" "$(tr '\n' ' ' < "$claude_skill" | tr -s ' ')" '`claude-in-chrome` skill' "$claude_skill"

echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

#!/usr/bin/env bash
# Structure checks for commands/handoff.md, pickup.md and report-back.md, and their contract with /run-day.
set -uo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TEST_DIR/lib.sh"
C="$TEST_DIR/../commands"
P="$TEST_DIR/../../../pi/prompts"

echo "== /handoff =="
H="$C/handoff.md"
PH="$P/handoff.md"
B="$TEST_DIR/../templates/playbooks/handoff.md"
playbook_loads "$H" "$B" '../templates/playbooks/handoff.md' '${CLAUDE_PLUGIN_ROOT}/templates/playbooks/handoff.md'
playbook_loads "$PH" "$B" '../../claude/daily/templates/playbooks/handoff.md' '~/projects/dotfiles/claude/daily/templates/playbooks/handoff.md'
G='Only when the user explicitly asks to work this item themselves; never on your own initiative.'
for f in "$H" "$PH"; do
  frontmatter_has "$f" description
  frontmatter_has "$f" argument-hint
  has "$f" 'Arguments: $ARGUMENTS' "passes explicit arguments: $f"
  has "$f" "$G" "explicit-request guard at discovery: $f"
  has "$f" 'claude -n <KEY> "/daily:pickup <KEY>"' "gives the namespaced pickup command: $f"
  has "$f" '`/daily:report-back done`' "gives namespaced report-back: $f"
done
has "$H" 'Usage: `/daily:handoff <KEY> [repo]`' "Claude usage is namespaced"
has "$PH" 'Usage: `/handoff <KEY> [repo]`' "pi usage is unnamespaced"
has "$H" 'Bash(day-agent:*)' "allows day-agent"
lacks "$H" 'disable-model-invocation' "the day session may run handoff itself"
has "$PH" 'pi -n <KEY> "/pickup <KEY>"' "pi offers pi pickup too"
has "$PH" '`/report-back done`' "pi gives pi report-back"
for f in "$H" "$PH" "$B"; do
  lacks "$f" 'TaskStop' "does not stop workers: $f"
  lacks "$f" 'test -n "$TMUX"' "does not decide on \$TMUX: $f"
  lacks "$f" 'handoff-open' "never opens or focuses a tmux window: $f"
done
has "$B" "$G" "explicit-request guard in the workflow"
has "$B" 'Never stop a running worker for a transfer' "handoff never stops a worker"
has "$B" 'either `agent=` or `round=`' "both ticket and round workers defer"
has "$B" 'cleared the id. Return without writes' "defer until reconciled, without writes"
awk '/^## 2\./ { gate=NR } /WT_TICKET_MOVE=0 wt add/ { create=NR } /^## 4\./ { note=NR } /^## 5\./ { state=NR } END { exit !(gate && gate < create && create < note && note < state) }' "$B" \
  && pass "defer before worktree creation, hand-off note and ownership writes" || fail "handoff write order" "$B"
has "$B" 'owner=external:<KEY>' "sets the run-state owner"
has "$B" 'needs_you=no' "clears needs_you"
has "$B" '~/.local/state/run-day/handoff/<KEY>.md' "writes the hand-off note"
has "$B" 'day-agent note <key> with-you "<KEY>"' "marks the item through the agent file"
has "$B" 'Old format' "keeps the old suffix rule for days with no agent file"
has "$B" 'open a tmux window, or start pickup yourself' "leaves opening the harness to the user"
has "$B" 'a bare number (`18169`) is `ECFX-` plus the number' "bare number is an ECFX key"
has "$B" 'leading `~`' "worktree path expands home before presenting pickup"
lacks "$B" 'worktree remove' "never removes the worktree"
has "$B" 'worktrees/<repo>/<KEY>' "derives the repo from the worktree path"
has "$B" 'never write to `~/wiki`' "keeps the write rule"
has "$B" 'Never write in the note that Duplo Cloud' "handoff never routes Duplo work to the main session"
has "$B" 'decide withdraw "$id" handed off' "withdraws the item's open decisions"
lacks "$B" 'asks the user directly' "does not tell the side session to ask in chat"
has "$B" '.pre-run.md' "provisional state avoids starting the day"
has "$B" 'triage=needed' "marks triage pending"
has "$B" 'exactly one matching open top-level' "requires an unambiguous planned key"
has "$B" 'WT_TICKET_MOVE=0 wt add' "worktree creation does not move Jira"
has "$B" 'preserving all other state' "preserves existing state"

echo "== /pickup =="
F="$C/pickup.md"
frontmatter_has "$F" description
frontmatter_has "$F" argument-hint
has "$F" "handoff/<KEY>.md" "loads the hand-off note"
has "$F" 'git branch --show-current' "KEY defaults to the branch's ticket key"
has "$F" 'Never write to `~/wiki` or to the diary' "side sessions never write the vault or the diary"
has "$F" "/daily:report-back" "points at the namespaced /report-back for the way back"
has "$F" 'a bare number, `18384`, is `ECFX-18384`' "bare number is an ECFX key"
has "$F" "tr a-z A-Z" "uppercases the key from the branch"
has "$F" "will not write the vault or the diary" "summary ends with the no-write line"
has "$F" "do it in the day session" "refuses writes even when asked"
lacks "$F" "say so explicitly" "no override of the never-write rule"
has "$F" "Read(~/.local/state/run-day/handoff/" "allows reading the hand-off note"
has "$F" 'Questions for the user go on a card (`ask_user`)' "side sessions ask on a card"
has "$F" 'never end a turn on a question asked only in the chat' "no turn ends on a chat-only question"
has "$F" 'Duplo Cloud and production checks and changes are yours' "side sessions run their Duplo checks themselves"
has "$F" 'Never hand them to the main/day session' "side sessions never defer Duplo work to the day session"

echo "== /report-back =="
F="$C/report-back.md"
frontmatter_has "$F" description
frontmatter_has "$F" argument-hint
has "$F" "day-note --kind" "writes the message with day-note"
has "$F" "--mr" "passes the MR"
has "$F" "--session" "passes the session"
has "$F" "glab mr view" "infers the MR from the branch"
has "$F" "ListAgents" "looks for the day session"
has "$F" "SendMessage" "nudges the day session"
has "$F" 'day-$(date +%F)' "names the day session"
has "$F" "inbox: <file name>" "nudge text"
has "$F" "Skip the nudge silently" "the nudge is optional"
has "$F" 'Bash(ps:*)' "allows the pi liveness check"
has "$F" 'run-day/watch.lock' "looks for the pi day session"
has "$F" "picks the file up within 30 s" "a pi day session is reported as running"
has "$F" 'FILE="$(day-note --kind' "captures the path day-note prints"
lacks "$F" "tail -1" "never guesses the newest inbox file"
lacks "$F" "ask the user one question" "no question about the kind"
has "$F" "the kind is \`done\` when MR_STATE is \`merged\`" "merged MR and no kind gives done"
has "$F" "glab mr view -F json | jq -r '.state // empty'" "reads the MR state"
has "$F" "ask the user ONE question, \`done | progress | handback\`, and wait" "open MR and no kind asks"
lacks "$F" "No kind means \`progress\`" "kind no longer defaults to progress"
lacks "$F" "or the user confirms" "done is never inferred from the conversation"
has "$F" "SUMMARY=\$(cat <<'EOF'" "summary passed through a quoted heredoc"
has "$F" '"$SUMMARY"' "summary expanded only as a quoted variable"
lacks "$F" '"<summary>"' "summary never interpolated in double quotes"
lacks "$F" "(claude)" "no ' (claude)' session suffix"
has "$F" "--session claude" "session is claude when there is no key"
has "$F" "Bash(rg:*)" "allows rg"
has "$F" "Bash(tr:*)" "allows tr"
has "$F" "Bash(head:*)" "allows head"
has "$F" "Bash(printf:*)" "allows printf"
has "$F" "Bash(jq:*)" "allows jq"
has "$F" "Bash(cat:*)" "allows cat for the heredoc"
lacks "$F" "case " "no case statement outside the allowed commands"
has "$F" "Never infer the kind from the conversation" "no guessing of the kind"
has "$F" "The kind is always passed explicitly" "day-note always gets --kind"

echo "== contract with /run-day =="
R="$C/run-day.md"
RB="$TEST_DIR/../templates/playbooks/run-day.md"
has "$RB" "owner=external:<KEY>" "run-day reads the owner /handoff writes"
has "$RB" "handoff/<KEY>.md" "run-day knows the hand-off note path"
has "$RB" "kind: done | progress | handback | offplan" "run-day reads the kinds /report-back writes"

echo "== fix wave: project inference, allowed-tools =="
has "$F" "--project" "report-back passes --project"
has "$F" "starting \`ecfx-\`" "project from the repo name"
has "$F" '--session <KEY> -- "$KEY" "$SUMMARY"' "-- guards the positional args"
lacks "$F" "Bash(git:*)" "no blanket git"
has "$F" "Bash(git branch:*)" "allows git branch"
has "$F" "Bash(git rev-parse:*)" "allows git rev-parse"

echo "== jira-write shared policy =="
J="$TEST_DIR/../skills/jira-write/SKILL.md"
JP="$TEST_DIR/../../../pi/skills/jira-write/SKILL.md"
frontmatter_has "$J" name
frontmatter_has "$J" description
grep -qxF 'allowed-tools: Bash(*/jira-write --dry-run:*)' "$J" \
  && pass "only the dry run is pre-approved" || fail "dry-run-only allowed-tools" "$J"
has "$J" '~/projects/dotfiles/pi/skills/jira-write/SKILL.md' "Claude reads the pi canonical skill"
has "$J" 'before taking any workflow action' "Claude loads policy before a Jira action"
has "$J" '`${CLAUDE_PLUGIN_ROOT}/skills/jira-write/scripts/jira-write`' "Claude uses the unquoted plugin path"
for f in "$J" "$JP"; do
  has "$f" 'move ECFX-123 to Ready for QA' "discovery uses the correct QA default: $f"
  lacks "$f" 'transition ECFX-123 "In QA"' "no In QA default example: $f"
done
has "$JP" 'In MR → **Ready for QA**' "merge target is Ready for QA"
has "$JP" 'not In QA or Done' "merge does not skip QA readiness"
has "$JP" '0021-merged-bug-drafts-its-resolution-summary.md' "preserves the automatic merge exception"
has "$JP" '"$J" --dry-run transition ECFX-123 "Ready for QA"' "dry run uses Ready for QA"
has "$JP" '"$J" transition ECFX-123 "Ready for QA"' "confirmed example uses Ready for QA"
has "$JP" '### Bug to Ready for QA or In QA' "legitimate In QA operations retain the summary rule"

echo "== namespaced names in Claude-facing text =="
CL="$TEST_DIR/../.."
if rg -n '(^|[^A-Za-z0-9:/_.-])/(pickup|report-back|fix-friction|handoff|ask-wiki)\b' "$CL" -g '!tests' -g '!*.test.sh' -g '!node_modules' >/tmp/bare-names.$$ 2>&1; then
  fail "no bare daily command names under claude/" "$(head -5 /tmp/bare-names.$$)"
else
  pass "no bare daily command names under claude/"
fi
rm -f /tmp/bare-names.$$
has "$P/pickup.md" 'a bare number, `18384`, is `ECFX-18384`' "pi pickup: bare number rule"
has "$P/pickup.md" 'Questions for the user go on a card (`ask_user`)' "pi pickup: side sessions ask on a card"
has "$P/pickup.md" 'never end a turn on a question asked only in the chat' "pi pickup: no turn ends on a chat-only question"
has "$P/pickup.md" 'Duplo Cloud and production checks and changes are yours' "pi pickup: side sessions run their Duplo checks themselves"
has "$P/pickup.md" 'Never hand them to the main/day/owner session' "pi pickup: side sessions never defer Duplo work to the day session"
has "$R" "daily:handoff" "run-day tells the day session to run the handoff itself"

echo "== pre-run handoff promotion in both harnesses =="
has "$RB" '.pre-run.md' "promotes provisional state: $RB"
has "$RB" 'external rows unchanged' "preserves external rows through triage: $RB"
has "$RB" 'remove `triage=needed`' "clears pending triage: $RB"

finish

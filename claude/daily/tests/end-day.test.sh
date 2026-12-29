#!/usr/bin/env bash
# Structure checks for the shared end-day playbook and its adapters.
set -uo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TEST_DIR/lib.sh"
C="$TEST_DIR/../../commands/end-day.md"
P="$TEST_DIR/../../../pi/prompts/end-day.md"
F="$TEST_DIR/../templates/playbooks/end-day.md"

echo "== adapters load the shared playbook =="
playbook_loads "$C" "$F" '../daily/templates/playbooks/end-day.md' '~/projects/dotfiles/claude/daily/templates/playbooks/end-day.md'
playbook_loads "$P" "$F" '../../claude/daily/templates/playbooks/end-day.md' '~/projects/dotfiles/claude/daily/templates/playbooks/end-day.md'
for f in "$C" "$P"; do
  has "$f" 'Arguments: $ARGUMENTS' "$f passes invocation arguments to the body"
done
has "$P" 'SESSIONS=pi ~/.local/bin/end-day collect $ARGUMENTS' "pi: collects pi sessions"
has "$C" 'use `claude` as `<wiki-author>`' "claude: attributes system fixes to Claude"
has "$P" 'use `pi` as `<wiki-author>`' "pi: attributes system fixes to pi"
has "$P" '/review week' "pi: Friday offer"
has "$P" '/review month' "pi: first-workday offer"
has "$P" '~/.pi/agent/prompts/run-day.md' "pi: locates the installed inbox instructions"
has "$P" '~/projects/dotfiles/pi/prompts/run-day.md' "pi: falls back to the main checkout"

echo "== original behaviour is kept =="
has "$F" "~/.local/bin/end-day collect" "still collects the day"
has "$F" "~/.local/bin/end-day save" "still files the report"

echo "== harvest: the saved report goes to the day's Harvest entry =="
has "$F" "## Harvest" "harvest step exists"
has "$F" '~/.local/bin/harvest-log "$DAY"' "runs harvest-log for the day"
has "$F" "Harvest never blocks the rest" "a skip or failure never stops end-day"
has "$F" "Repeat that line in the closing message, never in the diary" "its line goes to the closing message"
has "$F" "EpicTime MCP" "mirrors the report into EpicTime"
has "$F" "Through 2026-12-31" "dual reporting until the new year"
has "$F" "From 2027-01-01 skip \`harvest-log\`" "EpicTime only from 2027"
awk '/^## File it/{a=NR} /^## Harvest/{b=NR} /^## Unreported activity/{c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}' "$F" && pass "harvest runs right after the report is saved" || fail "harvest order" "wrong order in $F"
has "$C" "Bash(~/.local/bin/harvest-log:*)" "claude: allows harvest-log"
has "$C" "mcp__epictime__log_time" "claude: allows EpicTime MCP"

echo "== unreported activity (spec 4.9 safety net) =="
has "$F" 'Read the file named in the adapter first' "uses the harness inbox instructions"
has "$F" 'wiki-commit --by <wiki-author>' "uses the harness author for system fixes"
has "$F" '"offer: <review-command> week"' "uses the harness review command on Friday"
has "$F" '"offer: <review-command> month"' "uses the harness review command on the first workday"
has "$F" "## Unreported activity" "section exists"
has "$F" "**Unplanned**" "adds under the Unplanned group"
has "$F" "~/.local/state/run-day/inbox/" "processes waiting inbox messages first"
has "$F" "<!-- start-day:start -->" "compares against the plan block only"
has "$F" "Ask which to add" "asks before adding anything"
has "$F" "· note:" "old-format days: added lines keep the · note: evidence for the old tick guard"
has "$F" "~/.local/bin/day-agent mrs" "unreported check reads the MRs from the agent file"
has "$F" "~/.local/bin/day-agent note <key> done" "Unplanned evidence goes to the agent file before the tick"
has "$F" "~/.local/bin/day-agent mr <key>" "Unplanned MR link goes to the agent file"
has "$F" "On a day with no agent file the old rules apply" "old-format days keep the old Unplanned rules"
has "$F" "no \`done\` entry" "names the new tick guard"
has "$C" "Bash(~/.local/bin/day-agent:*)" "claude: allows day-agent"
has "$C" "Bash(awk:*)" "allows the awk and rg pipeline"

echo "== memory step =="
has "$F" "## Consolidate memory" "section exists"
has "$F" "state.md" "rewrites state.md"
has "$F" "60 lines" "keeps it to 60 lines"
has "$F" "qmd update && qmd embed" "re-indexes"
has "$F" 'git -C ~/wiki commit -m "wiki: $DAY day"' "commit message"
has "$F" "~/.local/state/run-day/done" "ends the run"
has "$C" "/daily:review week" "Friday offer"
has "$C" "/daily:review month" "first-workday offer"
has "$F" "Skip this step" "skips cleanly without a vault"
has "$F" "the commit and the end of the run below still happen" "diary commit is not skipped with the memory step"
has "$F" '~/.local/bin/end-day touched "$DAY"' "finds touched projects with end-day touched"
has "$F" '~/.local/bin/end-day entries "$DAY"' "reads the day's log entries with end-day entries"
echo "== fix round 1 =="
has "$F" "do not continue until answered" "stops for the user's answer before consolidating"
has "$F" "## Process the inbox first" "inbox section exists before the report"
has "$F" "only skips the comparison" "a missing start-day block never skips the inbox"
has "$F" "Never regress" "a re-run keeps filed Done lines"
has "$F" "git -C ~/wiki add -A -- diary work index.md" "adds only existing paths"
lacks "$F" "add -A -- reviews" "work/ covers reviews and friction in one path"
has "$F" "~/.local/bin/wiki-sync" "pushes the day to the VPS right after committing"
lacks "$F" "add diary projects reviews index.md" "no unconditional reviews add"
awk '/^## Process the inbox first/{a=NR} /^## Write the report/{b=NR} /^## Unreported activity/{c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}' "$F" && pass "inbox, then report, then unreported" || fail "section order" "wrong order"
awk '/DAY=/{if(!d)d=NR} /run-day\/inbox/{if(!i)i=NR} END{exit !(d&&i&&d<i)}' "$F" && pass "DAY defined before the inbox" || fail "DAY before inbox" "wrong order"
lacks "$F" 'index($0' "no awk \$0 (the command markdown substitutes it)"

echo "== fix wave =="
has "$C" "~/.claude/plugins/cache/*/daily/*/commands/run-day.md" "locates run-day.md in the plugin cache"
has "$C" "~/projects/dotfiles/claude/daily/commands/run-day.md" "falls back to the main checkout"
for t in grep glab jq printf wc fd '[' 'git -C ~/wiki'; do has "$C" "Bash($t" "allows $t"; done
awk '/^## Unreported activity/{s=1} /^## Consolidate memory/{s=0} s&&/^DAY=/{d=1} END{exit !d}' "$F" && pass "Unreported block defines DAY" || fail "Unreported DAY" "no DAY= line"
has "$F" "(yesterday)" "parenthesised case pattern"
awk '/^## Consolidate memory/{a=NR} /^## Index, commit and end the run/{b=NR} END{exit !(a&&b&&a<b)}' "$F" && pass "diary commit is its own step after memory" || fail "commit step" "missing"
lacks "$F" "ls ~/wiki/*" "no zsh-failing globs"


has "$F" "**Waiting on you**" "report lists open decisions"
has "$F" "decide list" "reads them from the queue"

echo "== check the system =="
has "$F" "~/.local/bin/system-check --record" "records the run so its findings count as seen"
has "$F" "An \`install\` finding has no page to fix" "install findings are not page fixes"
has "$F" "\`install <glob>\` line in \`known.txt\`" "offers acknowledging with an install glob"
has "$F" "ask once" "asks once for all install findings"

echo "== live friction summary only =="
has "$F" '~/.local/bin/friction-live summary "$DAY"' "summary is read for the requested day"
has "$F" ':(exclude)work/friction' "worker-owned ledger excluded from staging"
for f in "$F" "$C" "$P"; do
  lacks "$f" '~/.local/bin/friction-mine' "no end-day mining"
  lacks "$f" '~/.local/bin/friction-ledger' "no end-day ledger writes"
done

echo "== coach: no quiz cards, secret =="
for f in "$F" "$C" "$P"; do
  side="$(basename "$(dirname "$f")")"
  lacks "$f" 'concepts' "$side: the brief gets no concept candidates (quiz out of the day, 2026-11-13)"
  lacks "$f" '"cards":' "$side: the reply shape has no cards"
  lacks "$f" "quiz deck" "$side: no cards are added to the quiz"
  lacks "$f" "a credential seen in a prompt or output" "$side: no stale secret description"
done

echo "== coach: land the day's fixes =="
has "$F" "## Land the coach's fixes" "land step exists"
has "$F" "~/.local/bin/coach-fix land --detach" "lands detached, so no tool timeout cuts it short"
awk '/^## Index, commit and end the run/{a=NR} /^## Land the coach.s fixes/{b=NR} /^## Offer reviews/{c=NR} END{exit !(a&&b&&c&&a<b&&b<c)}' "$F" && pass "land comes after the report is saved and committed" || fail "land order" "wrong order in $F"
has "$F" "a land is already running" "names the busy line"
has "$F" "Do not wait for the land" "does not wait for the background land"
has "$C" "Bash(~/.local/bin/coach-fix:*)" "claude: allows coach-fix"

echo "== no words or drills in the day (2026-11-13) =="
for f in "$F" "$C" "$P"; do
  side="$(basename "$(dirname "$f")")"
  lacks "$f" "## Words" "$side: no words step"
  lacks "$f" "## Drills" "$side: no drills step"
  lacks "$f" "~/.local/bin/words" "$side: no words line"
  lacks "$f" "~/.local/bin/drills" "$side: no new drills"
done
lacks "$C" "Bash(~/.local/bin/words:*)" "claude: no words permission"
lacks "$C" "Bash(~/.local/bin/drills:*)" "claude: no drills permission"

echo "== sync-tickets needs-summary is acted on, not swallowed =="
has "$F" "needs summary: KEY" "reads the needs-summary flag"
has "$F" "--resolution-summary <file>" "drafts the summary and moves the Bug"
has "$F" "decision 0017" "the move is automatic, no card"
has "$C" "Bash(~/projects/dotfiles/claude/daily/skills/jira-write/scripts/jira-write:*)" "claude: allows jira-write"

finish

#!/usr/bin/env bash
# Structure checks for the review playbook/adapters and commands/ask-wiki.md.
set -uo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TEST_DIR/lib.sh"
C="$TEST_DIR/../commands/review.md"
P="$TEST_DIR/../../../pi/prompts/review.md"
R="$TEST_DIR/../templates/playbooks/review.md"
A="$TEST_DIR/../commands/ask-wiki.md"

echo "== review =="
playbook_loads "$C" "$R" '../templates/playbooks/review.md' '${CLAUDE_PLUGIN_ROOT}/templates/playbooks/review.md'
playbook_loads "$P" "$R" '../../claude/daily/templates/playbooks/review.md' '~/projects/dotfiles/claude/daily/templates/playbooks/review.md'
for f in "$C" "$P"; do
  frontmatter_has "$f" description
  frontmatter_has "$f" argument-hint
  has "$f" 'Arguments: $ARGUMENTS' "$f: passes the arguments through"
done
has "$C" 'S="${CLAUDE_PLUGIN_ROOT}/scripts"' "Claude uses the installed plugin scripts"
has "$P" 'S=~/projects/dotfiles/claude/daily/scripts' "pi uses the checkout scripts"
has "$R" '"$S/review-period" <level> [period]' "resolves the period with the script"
has "$R" "daily-stats <from> <to>" "numbers come from daily-stats"
has "$R" 'copied verbatim by this session' "numbers are copied verbatim"
has "$R" "its figures equal \`jq '.items'\`" "the period figures are checked against stats"
has "$R" 'loop-week' "attention block comes from loop-week"
has "$R" "never estimate numbers" "no invented numbers"
has "$R" "Shipped" "section Shipped"
has "$R" "Per project" "section Per project"
has "$R" "Decisions" "section Decisions"
has "$R" "Carry-over & time sinks" "section Carry-over"
has "$R" "Brag bullets" "section Brag bullets"
has "$C" "Spawn a \`sonnet\` subagent (foreground)" "Claude prose by a foreground sonnet subagent"
has "$P" 'from the live `<subagent_models>` list' "pi prose model uses the live list"
has "$P" 'on the `[pi-sub]` wake-up' "pi waits for the writing subagent"
has "$R" "Subagents never write to the vault" "subagent writes to scratchpad"
has "$R" "qmd update && qmd embed" "re-indexes"
has "$R" 'git -C ~/wiki commit -m "wiki: review' "commit message format"
has "$R" "Nothing this period." "empty sections are explicit"
has "$R" "{{date}}" "fills the template's {{date}} token"
has "$R" "{{period}}" "fills the template's {{period}} token"
has "$R" 'X="$S/review-extract"' "extraction goes through the tested script"
has "$R" '"$S/review-extract" frontmatter' "frontmatter goes through the tested script"
has "$R" "review-period <child level> <child id>" "recurses into grandchildren"
has "$R" "skip children whose file already exists" "skips existing children"
has "$R" "A period with no inputs is still written" "empty periods are written without asking"
has "$R" "more than 4 missing lower-level periods" "threshold counts missing lower levels"
has "$R" "excluding the requested period" "threshold excludes the requested period"
has "$R" "ISO weeks by their Thursday" "month edges note"
has "$R" "must appear in \`daily-stats\` output" "every MR link must come from stats or given files"
has "$R" "links its decision file or is omitted" "decisions lines link a file"
has "$R" "nothing to commit" "identical regeneration is fine"
lacks "$R" "ls ~/wiki/diary" "no failing diary glob"
has "$R" 'Copy `<scratchpad>/review-<id>.full.md` to' "copy step names the file literally, not \$OUT"
has "$R" "merged_mrs\` fields of STATS" "subagent gets merged_mrs with the other stats fields"
for c in "$TEST_DIR"/../commands/*.md "$TEST_DIR"/../skills/*/SKILL.md \
  "$TEST_DIR"/../../commands/end-day.md "$TEST_DIR"/../templates/playbooks/end-day.md "$R"; do
  [ -f "$c" ] || continue
  if grep -nE '\$[0-9]' "$c" >/dev/null; then fail "$(basename "$c") has no \$0-\$9" "$(grep -nE '\$[0-9]' "$c" | head -3)"; else pass "$(basename "$c") has no \$0-\$9"; fi
done

echo "== ask-wiki =="
frontmatter_has "$A" description
has "$A" 'model: "haiku"' "runs in a haiku subagent"
has "$A" "~/wiki/AGENTS.md" "follows the vault's ask procedure"
has "$A" "at most 200 words" "answer length cap"
has "$A" "qmd query" "uses qmd"
has "$A" "Never write anything." "read-only"
has "$A" "values from step 2 of the ask procedure" "takes -n and -l from the vault's AGENTS.md"
has "$A" "qmd://<collection>/<relpath>" "names the qmd path form from --files"
has "$A" "Strip the \`qmd://<collection>/\` prefix" "one rule: strip the collection prefix"
has "$A" "cite \`~/wiki/<relpath>\`" "cites ~/wiki/<relpath> (collections are rooted at the vault)"
has "$A" "qmd://ecfx/work/projects/ecfx/state.md" "gives the real example path"
has "$A" "~/wiki/work/projects/ecfx/state.md" "real example maps to the vault file"
lacks "$A" "~/wiki/work/projects/<collection>" "no projects/<collection> doubling"
lacks "$A" "~/wiki/<collection>/<relpath>" "no collection-prefixed vault path"
has "$A" "Never cite a \`qmd://\` path" "forbids citing qmd paths"
has "$A" "ecfx, epicmax, personal, diary, reviews, notes, saved" "lists all seven collections"
has "$A" "does not contain it" "no-answer case says memory lacks it"
has "$A" "Do not offer further searches" "no-answer case offers no extra searches"

finish

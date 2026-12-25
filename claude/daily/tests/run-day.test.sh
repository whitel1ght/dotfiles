#!/usr/bin/env bash
# Structure checks for commands/run-day.md: the rules the spec fixes, and the contracts with the mod.
set -uo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$TEST_DIR/lib.sh"
F="$TEST_DIR/../commands/run-day.md"

echo "== frontmatter =="
frontmatter_has "$F" description
frontmatter_has "$F" argument-hint

echo "== before-yield marker checkpoint (both playbooks) =="
P="$TEST_DIR/../../../pi/prompts/run-day.md"
for playbook in "$F" "$P"; do
  has "$playbook" "Before yielding, compare visible markers" "checks marker drift"
  has "$playbook" "never overwrite a user edit" "preserves user edits"
  has "$playbook" "infer a cancellation" "does not infer cancellation"
  has "$playbook" "recheck eligibility and capacity" "rechecks eligibility and capacity"
  has "$playbook" "unless the user explicitly paused it" "respects an explicit pause"
  has "$playbook" "User edits invalidate stale pending actions and decisions" "invalidates stale actions and decisions"
  has "$playbook" "specific idle reason" "reports why idle"
  has "$playbook" 'templates/run-day-legacy.md' "loads legacy instructions only for old days"
  has "$playbook" 'day-agent drift <run-state-file>' "runs day-agent drift before yielding"
  has "$playbook" 'exit 1 means visible markers disagree with' "reconciles visible-marker drift"
done

echo "== daily-action guard, pause header and structured markers (both playbooks) =="
P="$TEST_DIR/../../../pi/prompts/run-day.md"
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" '`# daily-action <KEY>` on its own line' "$n: marks daily-action commands with their key"
  has "$doc" 'add ` <D-n>` when acting on a decision card' "$n: names the decision suffix"
  has "$doc" 'For a D-n run `decide show <D-n>` alone first' "$n: verifies a decision card before acting"
  has "$doc" 'The queue guard only checks marked daily-action lines' "$n: names what the queue guard checks"
  has "$doc" '`decide add --key`; other bash is unguarded' "$n: leaves other bash unguarded"
  has "$doc" '`pause: all|<keys>`' "$n: names the pause header format"
  has "$doc" 'enforced at dispatch' "$n: pause header is enforced at dispatch"
  has "$doc" '`pause: all` pauses every item' "$n: pause all pauses every item"
  has "$doc" '`pause: <keys>`' "$n: pause keys pause those items"
  has "$doc" "day-agent mark <KEY> '<marker>' '<exact existing top-level line>'" "$n: marker changes use day-agent mark"
  has "$doc" 'exit 2 means stale, ambiguous or refused' "$n: mark exit 2 means re-read, never force"
  has "$doc" 'exit 3 means a legacy day' "$n: mark exit 3 follows the legacy day instructions"
done
L="$TEST_DIR/../templates/run-day-legacy.md"
has "$L" 'first ` · `' "legacy evidence uses the first suffix"
has "$L" 'After every diary edit run `diary-links`' "legacy links are normalized"
has "$L" 'old tick guard refuses' "legacy tick guard requires evidence"
has "$L" '`done` replaces any existing' "legacy done replaces earlier evidence suffixes"
has "$L" 'old state files' "legacy names old outage state files"
has "$L" 'waiting=<service>' "legacy keeps the old waiting marker"
has "$L" '· progress: finished, shipping' "legacy finished draft keeps its progress suffix"
has "$L" '· review posted' "legacy review posts keep their suffix"
has "$L" '· ready locally, waiting on Take it' "legacy ready-locally keeps its suffix"
has "$L" '(sprint: yours|unassigned)' "legacy sprint lines keep their suffix"
has "$L" '· note: review round declined by user' "legacy declined rounds keep their suffix"
has "$L" '· handed back: <summary clip>' "legacy handback keeps its suffix"

echo "== rules from the spec =="
has "$F" "Subagents never write to \`~/wiki\`" "subagents never write the vault"
has "$F" "except \`~/wiki/work/system/\` and \`~/wiki/tools/\`" "subagents may write the system and tools pages"
has "$F" "<!-- start-day:start -->" "reads the start-day block"
has "$F" "max_agents: 5" "new run state defaults to 5 agents"
has "$F" "while fewer than \`max_agents\` agents are running" "dispatch cap reads the run state"
has "$F" "\`[ ]\` todo, \`[/]\` in progress, \`[X]\` done (an older \`[x]\` counts too), \`[!]\` blocked, \`[>]\` deferred (due again on the next working day's plan" "marker legend"
has "$F" "\`[-]\` dismissed (the user's call only)" "[-] is the user's dismissal"
has "$F" "git -C <worktree> diff --stat" "check-before-tick reads the diff"
has "$F" "Duplo Cloud or production card" "claude: Duplo and production cards use the typed-line rule"
has "$F" "PushNotification" "second failure notifies"
has "$F" "405" "merge 405 rule"
has "$F" "/orchestrate" "reuses orchestrate by reference"
has "$F" "wt add <repo> <KEY>" "worktrees via wt"
has "$F" "\${CLAUDE_PLUGIN_ROOT}/templates/ticket-brief.md" "uses the ticket brief"
has "$F" "\${CLAUDE_PLUGIN_ROOT}/templates/review-round-brief.md" "uses the review-round brief"
has "$F" "no draft-only mode" "records the mr-review-response limitation"
has "$F" '-F "body=@<reply file>"' "posts the reply with glab api"
has "$F" "file the round as a decision (section 9)" "one decision per round"
has "$F" "option 1 is \`yes\`, option 3 is \`no\`" "maps the answer onto yes / no / edit"
has "$F" "markdown link with the repo in the link text" "MR link rule"
has "$F" "dry run: nothing created" "dry-run ending line"
has "$F" "changes-since --cursor run-day >/dev/null" "seeds the watcher cursor right after creating the run state"
has "$F" "PROJECT_PATH=" "derives the glab project path from the event url"
has "$F" "_templates/decision.md" "decision frontmatter comes from the vault template"

echo "== contract with the mod =="
has "$F" "[daily-event] <kind> | <repo>!<iid> | <TICKET> | <at> | <summary> | <url>" "event line format matches mod/events.ts formatPrompt"
has "$F" "empty fields omitted; the wait suffix, when present, follows the URL" "event fields are optional and a wait suffix follows the URL"
has "$F" "[+N chars: <filename>]" "inbox wake packet truncation marker is named"
has "$F" "including YAML frontmatter" "inbox wake packet keeps full content including frontmatter"
has "$F" "open the full file only for a" "full inbox file is opened only on the truncation marker"
has "$F" "[daily-event:info]" "informational lines"
line="$(grep -m1 '^- ecfx-18169 | class=auto' "$F")"
order="$(printf '%s' "$line" | tr '|' '\n' | sed -n 's/^ *\([a-z_]*\)=.*/\1/p' | tr '\n' ' ' | sed 's/ $//')"
[ "$order" = "class agent round worktree mr retries needs_you owner" ] && pass "run-state example has the fields mod/runstate.ts reads, in order" \
  || fail "run-state field order" "got [$order]"
has "$F" "inbox: <N> new" "handles the mod's inbox prompt"
has "$F" "**Unplanned**" "uses the group name mod/view.ts orders last"
has "$F" "owner=external:<KEY>" "writes the owner the mod parser reads"
W="$TEST_DIR/../mod/wake.ts"
has "$F" "[daily-wake] woke after" "handles the wake prompt of mod/wake.ts wakePrompt"
has "$W" '${WAKE_PREFIX} woke after ' "wakePrompt still says woke after"
has "$F" "[daily-wake] stuck: <KEY> <id>, …" "handles the stuck prompt of mod/wake.ts stuckPrompt"
has "$W" '${WAKE_PREFIX} stuck: ${rows.map(r => `${r.key} ${r.id}`).join('"', '"')}' "stuckPrompt still lists key and id"
has "$W" "Run the Wake check of /daily:run-day (section 10)" "the wake prompts name section 10"
has "$F" "## 10. Wake check" "section 10 is the Wake check"
has "$F" "~/.local/state/run-day/\$(date +%F).agents" "reads the agents file register.tsx writes"
has "$F" "Header \`# agents <ISO time>\`" "agents-file header as mod/wake.ts formatAgents writes it"
has "$W" '`# agents ${new Date(now).toISOString()}`' "formatAgents still writes the ISO header"
has "$F" "\`<key> | ticket|round | <id> | <status> | quiet=<minutes|-> | <transcript|->\`" "agents-file row as mod/wake.ts formatAgents writes it"
has "$W" '`${r.key} | ${r.kind} | ${r.id} | ${r.status} | quiet=${quiet} | ${r.transcript || '"'-'"'}`' "formatAgents still writes that row"

echo "== inbox (spec 4.9) =="
has "$F" "~/.local/state/run-day/inbox/" "reads the inbox directory"
has "$F" '`done`, `progress`, `handback`, `offplan`' "knows the four kinds"
has "$F" "oldest first" "processes oldest first"
has "$F" 'inbox/done/$T/' "moves processed messages to done/<date>"
has "$F" "inbox/bad/" "moves malformed messages to bad/"
has "$F" "a key that is not on the plan" "a done for an unplanned key becomes off-plan work"
has "$F" "worktree is gone" "recovers a handback whose worktree was deleted"
has "$F" "second message for the same key" "two messages for one key update one line"
has "$F" "never downgrade" "a late progress never reopens a ticked line"
has "$F" 'apply the `memory:` block (section 4)' "every kind applies the memory block"
has "$F" "do not spawn a review-round agent for it" "no review round for an item in a side session"
has "$F" "handling any other event or agent report" "checks the inbox on every event"
has "$F" "/loop 5m" "no-mod fallback polls the inbox"
has "$F" "owner=main" "a handback returns the item to the main session"

echo "== fix round 1 =="
has "$F" "not mentioned in any output, even if they appear in \`ls\`" "non-message files are never named in output"
has "$F" "merged in the UI by you" "dry run states merge rows are merged in the UI"
has "$F" 'with the branch from `glab mr view`' "wt add with the MR branch for items that have one"
has "$F" "an old decision's \`status\` (only to \`superseded\`)" "write rules allow superseding an old decision"
has "$L" "\`done\` replaces any existing" "done replaces earlier evidence suffixes"
has "$F" "no run-state line" "inbox keys without a run-state line"
has "$F" "comes from the agent's \`discussion:\` report line" "discussion id source"
has "$F" "grep -c '{{'\` on the filled review-round brief" "review-round brief leftover check"
has "$F" "{{REPLY_FILE}}, {{REPO}}, {{WORKTREE}}" "lists all ten placeholders"

echo "== shell state: every Bash call is a new shell =="
has "$F" "Each Bash call is a new shell" "states the fresh-shell rule"
has "$F" "Batch independent work" "states the batching rule"
has "$F" "Unknown CLI syntax" "states the unknown-CLI probe rule"
has "$F" "batch the catch-up reads" "states the wake-batching rule"
has "$F" "wake packet" "wake reads come from the packet"
has "$F" "Fold sparingly" "states the fold-discipline rule"
# every fenced block that uses a variable must also set it
block_sets() { awk -v use="$2" -v set="$3" '/^```/{if(inb){if(u&&!d)bad=1;inb=0;u=d=0}else inb=1;next} inb&&index($0,use){u=1} inb&&index($0,set){d=1} END{exit bad}' "$1"; }
for pair in 'LOGF=|P=' 'LOGF=|Q=' '$ENC|ENC=' '$IID|IID=' '$INBOX|INBOX=' '$T/|T=' '$f"|f='; do
  u="${pair%%|*}"; d="${pair##*|}"
  block_sets "$F" "$u" "$d" && pass "blocks using $u set $d" || fail "blocks using $u set $d" "a Bash block relies on $d from another call"
done


echo "== keep busy: reviews are agent work, the sprint fills free slots (2026-10-29) =="
B="$TEST_DIR/../mod/busy.ts"
has "$F" "**review**: someone else's MR to review or re-review" "triage has a review class"
has "$F" "\${CLAUDE_PLUGIN_ROOT}/templates/review-brief.md" "uses the review brief"
has "$F" "\`<repo letters>-<iid>\`" "tracks a review without a ticket key"
has "$F" "e.g. \`claudecomponents-55\`" "the review key passes the inbox key check"
lacks "$F" "its key is \`review-" "no review key the inbox check would reject"
printf 'claudecomponents-55\n' | grep -Eq '^[A-Za-z][A-Za-z0-9]*-[0-9]+$' && pass "example review key matches the inbox key pattern" || fail "review key pattern" "claudecomponents-55"
has "$F" "ready locally, waiting on Take it" "a not-yours-yet report is not checked for an MR"
has "$F" "-f sha=<reviewed sha>" "approval is pinned to the reviewed head"
has "$F" "Post the review of" "posting a review is one decision"
has "$F" "## 11. Keep busy" "section 11 is Keep busy"
has "$F" "Never end a turn saying the rest is the user's" "no idle hand-back while work remains"
has "$F" "jt --list -m" "reads the user's sprint tickets"
has "$F" "Before pulling: \`backpressure\` — log only, never a gate" "logs backpressure before the sprint"
has "$F" "jt --list -u" "reads the team's unassigned sprint tickets"
has "$F" "**From the sprint**" "pulled tickets get their own plan group"
has "$F" "Take <KEY> from the sprint?" "an unassigned ticket is taken on the user's yes"
has "$F" "[daily-idle] no agent running" "handles the idle prompt"
has "$B" "run Keep busy of /daily:run-day (section 11)" "busy.ts still names section 11"
has "$F" "Keep busy (section 11) found nothing" "finish only after the sprint is empty"
P="$TEST_DIR/../../../pi/prompts/run-day.md"
has "$F" "answer with the numbered steps first" "testing steps come before agent status"
has "$P" "batch the catch-up reads" "pi: states the wake-batching rule"
has "$P" "wake packet" "pi: wake reads come from the packet"
has "$P" "[+N chars: <filename>]" "pi: names the inbox truncation marker"
has "$P" "[daily-event] <kind> | <repo>!<iid> | <TICKET> | <at> | <summary> | <url>" "pi: event line format matches mod/events.ts formatPrompt"
has "$P" "Fold sparingly" "pi: states the fold-discipline rule"
lacks "$P" "thinking_level" "pi: thinking is extension-driven, not a playbook rule"
has "$P" "answer with the numbered steps first" "pi: testing steps come before agent status"
has "$P" "## 11. Keep busy" "pi: section 11 is Keep busy"
has "$P" "Never end a turn saying the rest is the user's" "pi: no idle hand-back while work remains"
has "$P" "jt --list -m" "pi: reads the sprint"
has "$P" "Before pulling: \`backpressure\` — log only, never a gate" "pi: logs backpressure before the sprint"
has "$P" "templates/review-brief.md" "pi: uses the review brief"
has "$P" "[daily-idle] no agent running" "pi: handles the idle prompt"
has "$B" "run Keep busy of /run-day (section 11)" "busy.ts pi prompt still names section 11"

echo "== one agent cap from the run state (D-1624) =="
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" "max_agents: 5" "$n: a new run state defaults to 5 agents"
  has "$doc" "max_agents\` is the run state's header" "$n: the run-state header is the source of truth"
  has "$doc" "under the same cap of \`max_agents\`" "$n: review dispatch reads the header"
  has "$doc" "counts toward the cap of \`max_agents\`" "$n: a review round counts toward the header"
  has "$doc" "within the cap of \`max_agents\`" "$n: a pipeline fix counts toward the header"
  has "$doc" "While fewer than \`max_agents\` agents run (ticket, review and round agents all count; the run" "$n: Keep busy counts ticket, review and round agents"
  lacks "$doc" "max_agents: 3" "$n: no literal default of 3"
  lacks "$doc" "cap of 3" "$n: no literal cap of 3"
  lacks "$doc" "fewer than **3**" "$n: no literal Keep busy cap of 3"
done
has "$F" "while fewer than \`max_agents\` agents are running (ticket, review and round agents all count; \`max_agents\` is the run state's header)" "claude: the dispatch cap names the header and every agent kind"
has "$P" "At most \`max_agents\` agents at once, ticket, review, review-round and fix agents included" "pi: the dispatch cap names the header and every agent kind"

echo "== child steps are run-day's to keep true and to dispatch (D-407, 2026-11-05) =="
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  lacks "$doc" "user's breakdown" "$n: children are no longer ignored"
  has "$doc" "children under" "$n: names child steps"
  has "$doc" "tick that child" "$n: ticks a child when its step is done"
  has "$doc" "start-day carries every" "$n: says why a done child must be ticked"
  has "$doc" "2. Open children, in plan order" "$n: Keep busy walks open children"
  has "$doc" "Re-read the plan block first" "$n: Keep busy reads the plan before anything else"
  has "$doc" "with no run-state line is new" "$n: a line the user added is taken up"
  has "$doc" "[daily-plan]" "$n: the plan prompt runs Keep busy"
  has "$doc" "[daily-slack]" "$n: the Slack timer prompt runs the Slack check"
  has "$doc" "any query against production, goes into a decision first" "$n: prod checks wait for a decision"
  has "$doc" "5. Nothing in steps 1-4" "$n: Finish only after children and the sprint"
  has "$doc" "one of steps 1-4 has" "$n: the idle rule counts the children step"
  has "$doc" "never say the queue is clear" "$n: no 'queue clear' while items are open"
  has "$doc" "Agents have nothing to do; open:" "$n: the idle line lists what is open"
  lacks "$doc" "open and yours:" "$n: the idle line does not call everything the user's"
  lacks "$doc" "every open item is the user's" "$n: Finish names what stays open"
  lacks "$doc" "otherwise it is \`auto\`" "$n: a child step never goes through the ticket path"
  has "$doc" "worked child by child" "$n: an item with mixed children is class steps"
  has "$doc" "its report ticks that child, not the parent" "$n: a child's report ticks only the child"
  has "$doc" "If an item needs code work and you cannot tell the repo" "$n: only code work asks for a repo"
  lacks "$doc" "replies to people" "$n: a reply on an MR is not the user's work"
  lacks "$doc" "a deploy or release step, a meeting" "$n: a deploy step is not the user's work"
  has "$doc" "a merge in the GitLab UI and direct communication with a teammate" "$n: me is only merges and direct communication"
  has "$doc" "the step does not become the user's by itself" "$n: a step an agent cannot do goes to a decision"
  has "$doc" "A correction on one item does not pause Keep busy" "$n: a correction does not stop the other items"
  has "$doc" "says what it waits on" "$n: a waiting item is not called the user's"
  has "$doc" "no finding, no question and no action asked of us" "$n: a note that asks nothing gets nothing"
done

ROOT="$TEST_DIR/../../.."
for doc in claude/commands/start-day.md pi/prompts/start-day.md claude/commands/watch-mrs.md pi/prompts/watch-mrs.md claude/CLAUDE.md; do
  has "$ROOT/$doc" "no finding, no question and no action asked of us" "$doc: a note that asks nothing gets nothing"
done
for doc in claude/daily/commands/run-day.md pi/prompts/run-day.md claude/daily/templates/ticket-brief.md claude/CLAUDE.md; do
  has "$ROOT/$doc" "post in #flyway goes out without asking" "$doc: a #flyway post needs no yes"
done

echo "== live updates: a changed playbook resumes the day (decision 0005) =="
U="$TEST_DIR/../mod/update.ts"
has "$U" "export const UPDATE_ARGS = 'resume updated'" "update.ts still sends resume updated"
has "$F" "argument is \`resume updated\`" "Claude playbook handles the update resume"
lacks "$F" "3. When the argument is \`resume updated\`" "the update resume is part of step 2, not a step every resume lands on"
has "$F" "before the Wake check, say in one line what changed" "says what changed before resuming"
has "$F" "follow this text, not the copy you read earlier" "the new text replaces the old"
has "$P" "argument is \`resume updated\`" "pi playbook handles the update resume"
has "$P" "follow this text, not the copy you read earlier" "pi: the new text replaces the old"

echo "== human plan: notes, evidence and MR links go to the agent file (2026-11-05) =="
# section_has/lacks: <file> <heading regex> <fixed string> <label>, scoped to one "## " section
section() { awk -v h="$2" '/^## /{f=($0 ~ h)} f' "$1"; }
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" "day-agent note <key> done" "$n: evidence goes to the agent file before ticking"
  has "$doc" "day-agent note <key> progress" "$n: progress goes to the agent file"
  has "$doc" "day-agent note <key> blocked" "$n: a block goes to the agent file"
  has "$doc" "day-agent note <key> handed-back" "$n: a hand-back goes to the agent file"
  has "$doc" "day-agent mr <key>" "$n: MR links go to the agent file"
  has "$doc" 'finished, shipping' "$n: a finished draft is not ticked until it ships"
  lacks "$doc" 'waiting on Ship it' "$n: shipping does not wait on a card (D-447)"
  lacks "$doc" 'The agent ships it' "$n: no Ship card to answer"
  has "$doc" 'D-447' "$n: names the decision that lifted the yes"
  has "$doc" 'owner=external:<KEY>` is never shipped' "$n: a side session's MR is left alone"
  has "$doc" 'Ship <repo>!<iid>?' "$n: a refused ship agent falls back to a decision, no workaround"
  has "$doc" 'ship-mr.md' "$n: shipping follows ship-mr"
  has "$doc" 'never `--no-review`' "$n: a ship refused for lack of a review goes to the user (D-450)"
  has "$doc" 'ship <repo>!<iid>' "$n: triage knows a ship line"
  lacks "$doc" 'draft MR <repo>!<iid>, pipeline <status>, tests rerun' "$n: an unmerged draft is no evidence of done"
  has "$doc" "the plan line only changes its marker and its few words" "$n: plan lines stay short"
  has "$doc" "on a day with no agent file" "$n: old-format days keep the old rules"
  lacks "$doc" "· progress: <summary clip>" "$n: no progress suffix on the plan line"
  lacks "$doc" '· draft MR <repo>!<iid>  [↗]' "$n: no draft MR link suffix"
  lacks "$doc" 'run `diary-links ~/wiki/diary/$(date +%F).md`' "$n: no diary-links step on the new path"
  lacks "$doc" '· with you: <KEY>' "$n: no with-you suffix anywhere"
  lacks "$doc" 'then `diary-links`, then `mv`' "$n: inbox filing does not run diary-links unconditionally"
  lacks "$doc" 'a `[/] · with you' "$n: Finish reads the owner, not a with-you suffix"
  has "$doc" 'owner=external:<KEY>' "$n: Finish reads the owner from the run state"
  has "$doc" "day-agent mrs" "$n: the repo of an item comes from the agent file"
  has "$doc" "run state's \`mr=\`" "$n: or from the run state"
  has "$doc" 'day-agent show <key>' "$n: Keep busy reads the item's agent section"
  has "$doc" 'exit 1 means no notes yet, not an error' "$n: an empty agent section is not an error"
  has "$doc" "above the end marker" "$n: sprint group goes above the end marker"
  lacks "$doc" "above the link definitions" "$n: no link definitions on the new path"
  has "$doc" 'day-agent note <key> dismissed "the user chose Leave it: left in the sprint"' "$n: a left sprint ticket is dismissed on the user's word"
  has "$doc" 'never dismiss an item on your own' "$n: agents never dismiss on their own"
  has "$doc" 'carried dismissed deferred' "$n: the new kinds are listed"
  has "$doc" 'day-agent note <key> progress "ready locally, waiting on Take it"' "$n: ready-locally goes to the agent file"
  lacks "$doc" '[>] · note: left in the sprint' "$n: no left-in-the-sprint suffix"
  lacks "$doc" '[/] · ready locally, waiting on Take it' "$n: no ready-locally suffix"
  has "$doc" 'day-agent note <key> done "review posted' "$n: a posted review is evidence in the agent file"
  lacks "$doc" 'with `· review posted`' "$n: no review-posted suffix"
  lacks "$doc" '[X] · note: review not posted' "$n: no review-not-posted suffix"
  has "$doc" 'day-agent note <key> note "review round declined by user"' "$n: a declined round is noted in the agent file"
  lacks "$doc" 'with `· note: review round declined by user`' "$n: no declined-round suffix"
  has "$doc" 'day-agent id' "$n: unplanned keyless lines get an id from day-agent id"
  has "$doc" '<!-- pN -->' "$n: unplanned keyless lines carry a pN id"
  lacks "$doc" "set the few words to what was done" "$n: a tick leaves the plan words alone"
  lacks "$doc" "O2 fixed, N1 next" "$n: the example words say what is next, not what happened"
  has "$doc" "\`day-agent\` exiting 3 means an old-format day" "$n: exit 3 means the old suffix rule"
  has "$doc" "is the line's \`<!-- pN -->\` id when it has one, else its lowercase ticket key (" "$n: the inbox step names the key before day-agent mr"
  s3=$(section "$doc" '^## 3\.' | tr '\n' ' ')
  a=${s3%%A ticket has one top-level line*}; b=${s3%%On a day with no agent file*}
  [ ${#a} -lt ${#b} ] && pass "$n: shared ticket and children rules come before the old-format clause" || fail "$n: shared rules before the old-format clause" "A ticket has one top-level line follows the old-format label"
done

echo "== post-deploy verification contract (2026-12-18) =="
contract_rule() { awk '/^[*][*]Post-deploy verification contract[.][*][*]/{f=1} f&&/^$/{exit} f' "$1" | tr '\n' ' ' | tr -s '[:space:]' ' '; }
rule_a="$(contract_rule "$F")"
rule_b="$(contract_rule "$P")"
[ -n "$rule_a" ] && [ "$rule_a" = "$rule_b" ] && pass "the contract rule is identical in both playbooks" || fail "the contract rule is identical in both playbooks" "claude and pi text differ"
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" 'verify: measure' "$n: the contract action starts with verify: measure"
done

echo "== decision queue =="
has "$F" "## 9. Decisions" "has a decisions section"
has "$F" "decide add --key" "files decisions with decide add"
has "$F" "decision D-<n> queued: <question>" "one thread line per decision"
has "$F" "never ask the question in the thread" "no questions in the thread"
has "$F" "\`done\`, \`progress\`, \`handback\`, \`offplan\`, \`service\`, \`decision\`, \`clarify\`" "inbox accepts the two new kinds"
has "$F" "\`decision\`: run \`decide show <id>\`" "applies an answer"
has "$F" "\`clarify\`: answer with \`decide reply <id> " "answers a question back in the decision"
has "$F" "For every kind but \`service\`, \`decision\` and \`clarify\`" "no memory block for the new kinds"

echo "== decision queue: review fixes =="
has "$F" "no diary change and no Unplanned line, whatever the key" "answers never write diary lines"
has "$F" "withdraw and close the old decision first" "edit after a question back does not deadlock"
has "$F" "The agent changes the reply first (add a note with n)" "option 2 names the popup's note key"
lacks "$F" "on their yes" "resume re-dispatch is a decision"
lacks "$F" "ask the user for the MR link" "a missing MR link is a decision"
lacks "$F" "post it only if the user says so" "the Jira one-liner is a decision"
lacks "$F" "offer to add the ticket to today's plan; on yes" "a new assignment is a decision"

echo "== a merged Bug moves with a drafted Resolution Summary (decision 0017) =="
for f in "$F" "$P"; do
  side="$(basename "$(dirname "$f")")"
  has "$f" "Resolution Summary set, Ready for QA" "$side: the merge move drafts and sets the summary"
  has "$f" "rs-<key>.txt" "$side: the summary goes to a scratch file"
  lacks "$f" "Jira waits on a Resolution Summary" "$side: a Bug is no longer left waiting for end-day"
done

echo "== Tuesday/Thursday merge eligibility =="
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" "On Tuesday or Thursday, recommend/offers to merge only if" "$n: weekday recommendation requires eligibility"
  has "$doc" "small," "$n: eligible fix is small"
  has "$doc" "easy-to-test bugfix" "$n: eligible fix is easy to test"
  has "$doc" "user-added plan line, generic approval, priority label, Jira priority, or agent inference does not" "$n: incidental signals do not qualify"
  has "$doc" "direct, explicit user request to include a named urgent item in today's merge plan" "$n: urgent exception requires direct named request"
  has "$doc" "bypasses only whole-feature readiness, never this weekday restriction" "$n: Merge ahead cannot bypass weekdays"
  has "$doc" "already-merged event is bookkeeping for a merge the user already" "$n: merged event stays bookkeeping"
  has "$doc" "keep its plan item open" "$n: ineligible candidate remains open"
  has "$doc" "separate user" "$n: planning exception is not merge authorization"
done

echo "== priority lock: named priorities come first (2026-12-03) =="
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" "priority: -" "$n: run state carries a priority header"
  has "$doc" "**Priority lock.**" "$n: names the priority lock"
  has "$doc" "Record the priorities the user named" "$n: triage records the named priorities"
  has "$doc" "Resolve the user's words to plan keys" "$n: a name like Kira's tickets resolves to keys"
  has "$doc" "dispatch only work on the priority items" "$n: dispatch is locked to priorities"
  has "$doc" "fill slots only with work on those items" "$n: Keep busy fills slots from priorities only"
  has "$doc" "step 4 (the sprint) is skipped whole" "$n: no sprint pull while priorities are open"
  has "$doc" "the lock stops new work, not bookkeeping" "$n: ticks and events still happen under the lock"
  has "$doc" "the round runs when the lock lifts" "$n: a non-priority review round waits for the lock"
  has "$doc" "adding it is the user's go-ahead" "$n: a line the user adds mid-lock is worked"
  has "$doc" "Priorities are waiting — start other work?" "$n: blocked priorities ask once, on a decision"
  has "$doc" "The agent starts other work" "$n: the release option"
  has "$doc" "The agent keeps focus" "$n: the keep-focus option"
  has "$doc" "never start other work on your own while the" "$n: no self-release of the lock"
  has "$doc" "The priority lock is the one exception" "$n: the lock overrides the never-idle rule"
done
has "$P" 'echo "priority: -"' "pi: creation writes the priority header"

# F-251: one open priority key locks dispatch to that item; a notes line is not a header.
QUEUE="$TEST_DIR/../../../pi/extensions/daily/queue.ts" node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
const base = pathToFileURL(process.env.QUEUE).href.replace(/queue\.ts$/, '')
const { reconcileQueue } = await import(base + 'queue.ts')
const { v2Defaults } = await import(base + 'models.ts')
const plan = (...lines) => ['<!-- start-day:start -->', ...lines, '<!-- start-day:end -->'].join('\n')
const row = key => `- ${key} | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=simple`
const diary = plan('- [ ] ECFX-11 fix', '- [ ] ECFX-12 fix')
const state = ['# run-day 2026-01-01', 'max_agents: 2', 'priority: ecfx-11', row('ecfx-11'), row('ecfx-12'), 'notes:', '  priority: ecfx-12'].join('\n')
const q = reconcileQueue({ today: '2026-01-01', diary, state, provisional: '', approved: true, pool: [v2Defaults.worker, v2Defaults.bounded] })
assert.equal(q.error, '')
assert.deepEqual(q.eligible.map(c => c.label), ['ECFX-11'])
assert.equal(q.candidates.find(c => c.key === 'ecfx-12').blocked, 'priority lock')
NODE
[ $? -eq 0 ] && pass "priority: one open key locks dispatch; a non-priority plan line is not dispatched" \
  || fail "priority lock dispatch" "non-priority plan line was dispatched or the lock header was misread"

echo "== reported commit check (F-367) =="
commit_rule() { awk '/^[*][*]Reported commit check[.][*][*]/{f=1} f&&/^$/{exit} f' "$1" | tr '\n' ' ' | tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//'; }
rule_a="$(commit_rule "$F")"
rule_b="$(commit_rule "$P")"
[ -n "$rule_a" ] && [ "$rule_a" = "$rule_b" ] && pass "the reported commit check is identical in both playbooks" || fail "the reported commit check is identical in both playbooks" "claude and pi text differ"
for doc in "$F" "$P"; do
  n=$(basename "$(dirname "$doc")")
  has "$doc" 'commit-claim <worktree> <reported commit SHA>' "$n: names the tested commit-claim command"
  has "$doc" 'Exit 0 only when the exact reported hexadecimal commit' "$n: accepts only the exact reported commit"
  has "$doc" "equals that worktree's HEAD" "$n: requires the assigned worktree's HEAD"
  has "$doc" 'exit 1 rejects invalid, missing, ambiguous, stale or wrong-worktree claims' "$n: rejects missing, invalid, stale and wrong-worktree claims"
  has "$doc" 'never substitutes HEAD' "$n: never normalizes an invalid claim to HEAD"
  has "$doc" 'do not advance the item (no MR recorded, tick, ship or test pass)' "$n: a rejected claim does not advance the item"
  has "$doc" 'do not run the claimed tests' "$n: claimed tests do not run before verification"
  has "$doc" 'take the failed-check path (one retry, then block)' "$n: rejected claim takes the failed-check path"
  has "$doc" 'Only after exit 0 run `git -C <worktree> diff --stat` and independently re-run the tests' "$n: diff and tests run only after commit verification"
done

finish

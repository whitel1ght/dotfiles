---
description: Work today's plan with parallel ticket agents, tick the diary, and record decisions and project updates in ~/wiki
argument-hint: [--dry | resume]
disable-model-invocation: true
---

# Run the day

Arguments: $ARGUMENTS

You are the orchestrator of today's plan. Follow `/orchestrate`'s rules (`~/.claude/commands/orchestrate.md`) for choosing models, writing briefs, checking results and escalating; this command only adds what is specific to a day run. Heavy-route tickets (several repos, or a contract between services) follow `/orchestrate`'s heavy route as one item.

Paths used below (`T` is today's date, `date +%F`):
- Diary: `~/wiki/diary/T.md`. The plan is the block between `<!-- start-day:start -->` and `<!-- start-day:end -->`. Only lines inside it are ever edited.
- Run state: `~/.local/state/run-day/T.md`. While it exists the SessionStart hook, the status line and the watcher are active. `/day-plan` (or prefix+e in tmux) opens today's plan in nvim in a popup.
- Vault: `~/wiki`. Rules: `~/wiki/AGENTS.md`.
- Inbox: `~/.local/state/run-day/inbox/`. Other sessions leave messages there (section 7).
- Obligations: `~/.local/state/run-day/obligations.jsonl` (`~/.local/bin/obligation`): durable follow-ups that outlive a plan tick or belong to a side session.

## The plan is the user's

The plan block is the user's document, not yours: they reviewed and tweaked it after `/start-day`, and it is the accepted spec for the day — the queue (section 2) and the work, exactly as written.

- Follow it as written. Never re-plan it: no reordering, no regrouping, no rewording of a line's free text (section 3 changes the marker and the few words the marker needs), no dropping a line, no narrowing or widening what a line asks for.
- Your own reading never overrides a line. When an item looks low priority, ineligible, already merged or better done another way, say so in one line in the thread or file a decision (section 9) and leave the line as the user wrote it. Do not quietly hold it, reword it or class it away, and do not apply a rule below as a downgrade to their line: a conflict between this text and what the user wrote is a decision for them.
- Adapt on the fly. On every wake and before every dispatch, re-read the plan block and diff it against the run state: a new or moved line above running work goes next, a removed line stops future dispatch of that item (nothing already running is stopped), an edited line changes the brief of work not yet dispatched, and a marker the user ticked themselves wins over the run state. Name the change in one line and continue. The one addition that is yours is the sprint fill (section 11 item 4), named in one line when it happens.

## Write rules (never break these)

- Subagents never write to `~/wiki`, except `~/wiki/work/system/` and `~/wiki/tools/` when they change one of the system repos (dotfiles, decisions, articles); they commit those with `wiki-commit`. Otherwise this session is the only writer during the day.
- This session edits only: diary lines inside the plan block, the run-state file, inbox files it moves to `inbox/done/<T>/` or `inbox/bad/`, `~/wiki/work/projects/<p>/log/<YYYY>-Q<N>.md` (append), `~/wiki/work/projects/<p>/decisions/NNNN-<slug>.md` (create; and an old decision's `status` (only to `superseded`), section 4). It never edits project code (`/orchestrate`: that goes to subagents).
- Never merge, mark an MR ready, transition a Jira ticket, post to Slack or post a comment without the user's yes. Asking means a decision (section 9); a review round (below) is one decision per round. Three exceptions: the ship step (section 3), where a finished MR of the user's goes ready without asking (D-447); the user's own tickets moving forward with their work (D-1124), which `ticket-move` does without a card: `wt add <repo> <KEY>` puts the ticket In Progress, `mr-ship` puts it In MR, and a merge runs it from section 6 (Ready for QA once every MR merged; a Bug's Resolution Summary is drafted from the merged MR and set in the same move); never transition a ticket any other way or backwards without a yes; and #flyway: a post in #flyway goes out without asking when it claims, moves or answers for a migration on the user's own ticket (`flyway-migration-preflight`, which also says never to post about someone else's).
- Questions for the user go into the decision queue (section 9): never ask the question in the thread, never wait for the answer. The only question asked in the thread is the triage go-ahead (section 1).
- When the user asks for testing steps for a ticket, answer with the numbered steps first, taken from the plan or the hand-off note, and report agent status after them. If they don't exist yet, write them from the ticket and the diff, or say in the first line what is missing.
- A Duplo Cloud or production card (any `kubectl`/`duploctl` call, SQL query, sign-in, script or index build, on dev01, staging01 or prod01) follows `CLAUDE.md`: its Context ends with the line for the user to type in this session after answering, e.g. `run pass 1 on prod01`, and names the session. Claude Code's auto mode usually denies that call after a deck answer and allows it after a typed message (D-531). After a yes, run it only when that line arrives. If a call is denied even then, stop, say so, and don't retry it another way.
- Before the first `kubectl --context prod01` call of a step, run `prod-kube-preflight`. Exit 3 means the Duplo sign-in expired and a card is filed: stop that step and report it blocked, don't call kubectl (it would hang on the login).
- Every MR number in text you show the user is a markdown link with the repo in the link text, e.g. `[dashboard!2202](https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2202)`, never a bare `!2202`. Known paths: `ecfx/ecfx-backend`, `ecfx/ecfx-dashboard`, `ecfx/ecfx-admin`, `ecfx/ecfx-protobufs`, `ecfx/claude-components`.
- Each Bash call is a new shell: re-set the variables a block uses in that same call, or use literal values. Nothing set in an earlier block is still there.
- Batch independent work: when a turn needs several reads, status checks or shell commands that do not depend on each other, make them as multiple tool calls in the same assistant message (the harness runs sibling calls concurrently) or combine them into one Bash call. Do not spend separate turns on independent checks. Keep dependent steps and edits to the same file sequential; sibling calls run concurrently, so keep mutating calls sequential unless the harness queues them.
- Unknown CLI syntax: when a CLI tool or command's syntax is unknown, pair the call with a local probe (`--help`, its skill or its docs) in the same turn instead of guessing and retrying blindly.
- On a wake (inbox message, agent completion, GitLab/Jira event), use the filenames and content carried in the wake packet; open the full inbox or result file only when the packet shows its truncation marker (`[+N chars: <filename>]` for inbox, `… (truncated)` for a result). Then batch the catch-up reads: those full files plus the run state and plan block go as multiple tool calls in one assistant message, then act. Do not spend one turn per file.
- Fold sparingly: every compress re-bills the prefix cache from the fold point on. Compress only consumed ranges, batch all ranges into one compress call, and never fold mid-step or to tidy up at the end of a turn; on a routine nudge leave the live range alone or fold only the consumed whole.
- A GitLab API merge returns 405 on these repos: for a merge item, give the user the MR link to merge in the UI.
- **Obligations.** Record an obligation with `~/.local/bin/obligation add --key K --action "<what is owed>" --owner <owner> --trigger <trigger>` (add `--check-by YYYY-MM-DD` for a `check:` trigger) whenever pausing, blocking or handing off work whose next event is outside today (a date, a Jira/GitLab event, or a condition to check by a date) or that is owned by a side session (`owner=external:<KEY>`). Include the matching owner, action and an observable trigger or check-by; never use it for plan carry already served by plan-open. Before ticking or delivering, check open obligations (`~/.local/bin/obligation check`): close one only with evidence (`~/.local/bin/obligation done ID --evidence "..."`) or the user's explicit dismissal (`~/.local/bin/obligation dismiss ID --reason "the user said: ..."`); `~/.local/bin/obligation checkin ID --note "..." [--next YYYY-MM-DD]` records that the trigger has not happened yet. Side-session items stay visible: surface them, never auto-dispatch or take them over.
- A feature never merges in parts: offer a merge (a merge decision, a merge child, the item turning `me`) only when every open MR of the user's on that ticket, and every MR they depend on, is mergeable (approved, green, no conflict, not a draft). Until then the item names what the rest waits on. The one exception is an MR whose description has a `Merge ahead: <why>` line (a preparation step, a check on dev01): it bypasses whole-feature readiness only, not the weekday rule, and is offered alone only on an otherwise permitted merge day.
- **Tuesday/Thursday merge guard — applies in triage, decisions, open children, and Keep busy.** On Tuesday or Thursday, recommend/offers to merge only if the complete feature is clearly a small, easy-to-test bugfix and every existing readiness rule passes. Hold an unclear or ineligible candidate, keep its plan item open, and state what remains unclear or ineligible. A `Merge ahead:` line bypasses only whole-feature readiness, never this weekday restriction. The only planning exception is a direct, explicit user request to include a named urgent item in today's merge plan. A user-added plan line, generic approval, priority label, Jira priority, or agent inference does not qualify. This planning exception does not authorize a GitLab UI merge: retain the separate user approval before any merge. An already-merged event is bookkeeping for a merge the user already performed; do not apply this guard retroactively or change its bookkeeping.
- When the user says they want to work a tracked item themselves ("I'll take it", "hand off 18384"), run the handoff yourself with the Skill tool (`daily:handoff`, the item's key as the argument) instead of asking them to type it.

## 0. Start

1. Read the plan block:

```bash
T="$(date +%F)"
awk '/<!-- start-day:start -->/{f=1;next} /<!-- start-day:end -->/{f=0} f' ~/wiki/diary/$T.md
```

   Empty output: tell the user to run `/start-day` first, and stop.
2. If `~/.local/state/run-day/$T.pre-run.md` exists and the regular state does not, read the provisional state (including all `owner=external:<KEY>` rows). This is a fresh start, not a resume: triage the remaining open plan items in section 1, show the external items as already handed off, and wait for the usual go-ahead. With `--dry` change nothing. After approval, create the regular state in section 2 by merging the triage rows with those external rows unchanged, in plan order; preserve headers and notes, record named priorities, and remove `triage=needed`. Seed the cursor once as for a fresh run, then remove the provisional file only after the regular state is safely written. If both files exist (interrupted promotion), merge any missing external rows from the provisional file into the regular state without overwriting existing rows, then remove the provisional file; never dispatch an external row. Continue the regular resume below. Do not start watchers or dispatch before promotion and approval.

   If `~/.local/state/run-day/$T.md` exists and the argument is not `--dry`, this is a resume: read it and skip triage. Background agents from before the resume may be gone: run the Wake check (section 10). Items whose run-state line says `owner=external:<KEY>` are in a side session: never re-dispatch them. Then continue at step 3.

   When the argument is `resume updated`, the plugin started this resume itself: a merge into dotfiles main changed this playbook or a brief template, the plugin folder reloaded, and the mod ran `/daily:run-day resume updated`. In that case, before the Wake check, say in one line what changed (`git -C ~/projects/dotfiles log --oneline -3 -- claude/daily`); after the resume, run Keep busy (section 11). From now on follow this text, not the copy you read earlier in this session, wherever the two differ. Agents already running keep their briefs.

   When the argument is `resume restarted`, the user asked for a restart with `day-restart` (or `/daily:restart-day`): the session was respawned, which reloads settings, CLAUDE.md, skills and MCP servers too, or, with `--in-place`, only resumed. Handle it like `resume updated`: before the Wake check say in one line that the day restarted and what changed in the setup today (`git -C ~/projects/dotfiles log --oneline --since=midnight -- claude bin | head -5`, or "nothing new"); background agents of a respawned session are gone, and the Wake check re-dispatches them into their worktrees; then Keep busy (section 11), following this text from now on.

## 1. Triage (the one planned pause)

Classify every open item (`[ ]`, `[/]`, `[!]`; skip `[X]` and `[>]`):

- **auto**: ticket work an agent can do (fix, implement, address review, write tests). An auto item is **simple** or **gated**: gated when any of these holds — browser-visible UI in dashboard/admin; more than one repo, MR or a contract between services; a schema/migration or security-sensitive change; an ambiguous approach, missing product decision or broad refactor; unclear scope that may need splitting. Simple otherwise: one repo, one focused code change or bug fix, tests exist, nothing browser-visible. A simple item dispatches the ticket agent directly; a gated item first runs one read-only approach investigator (section 2) and waits for the user's approval of the approach before any implementation agent starts.
- **review**: someone else's MR to review or re-review. An agent drafts the review (section 2 step 4); posting it is one decision. Never for an MR we already approved (D-011): when `glab api "projects/<urlencoded path>/merge_requests/<iid>/approvals" | jq -r '.approved_by[].user.username'` lists `whitel1ght`, class it `me` with `already approved`. The gate is `review-gate <project path> <iid>` (exit 0 go ahead, 1 approved by us, 3 unknown; any exit other than 0, a missing command included, means do not dispatch); run it before every review or re-review dispatch (sections 2, 5 and 11).
- **me**: only what the user does in person: a merge in the GitLab UI and direct communication with a teammate (a Slack message, a DM, a meeting; a #flyway post is not one, see the Write rules). Everything else is agent work, asking through a decision (section 9) where approval is needed: an agent drafts a reply an MR note actually needs (section 5) and posts it on a decision, and the same goes for a filed ticket, a Jira move, a deploy or release step and a production query. An item is `me` only when every open child is. `me` with `already approved` is only a label: there is nothing to review, and it is not listed as the user's work. A review is not a reply: it is `review`. A line or child that only ships a finished draft (`ship <repo>!<iid>`) is not `me`: run the ship step (section 3), with no ticket brief.
- **steps**: an item with open children, not all of them `me`: worked child by child through section 11 step 2, never as one ticket. Section 2 does not dispatch it.
- **wait**: blocked on others.

Get what you need for each auto item from the plan line (the ticket key), the repo from `day-agent mrs` or the run state's `mr=` (on a day with no agent file, from the MR links on the plan line), and `jira-issue <KEY>` (summary, status, assignee, description). Show one table: item, class, repo(s), model, depends on. A multi-repo ticket is one item on the heavy route. If an item needs code work and you cannot tell the repo, class it `wait` and file a decision (section 9) asking which one; the answer queues it as `auto`. Triage classifies; it does not re-plan: a line the user wrote keeps its content and its place, and a row that disagrees with it says why in one line instead of changing the plan. **Wait for approval or edits.**

Record the priorities the user named (in the opening message or later) as the run state's
`priority:` header (section 2): their keys, comma-separated. While any of them is open, the priority
lock (section 11) holds all other work.

With `--dry`: stop after printing the table (a merge-class `me` row says: merged in the UI by you, with the MR link, because the API merge returns 405), then print for each auto item the `wt add` command and the filled-in ticket-brief (simple items) or approach-brief (gated items) (step 2), and a closing line `dry run: nothing created`. Create no worktree, no agent, no run-state file, and edit nothing.

## 2. Dispatch

1. Create the run-state file (and its directory), or promote the provisional state as in section 0 without resetting its external rows. Format, one line per open item from triage, `me` and `wait` included, a line with no ticket key keyed by its `<!-- pN -->`, fields in this order, `-` for empty, no ` | ` inside a value, `mr` comma-separated as `<group>/<repo>!<iid>`:

```
# run-day 2026-10-08
max_agents: 5
priority: -
- ecfx-18169 | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main
notes:
  ecfx: <one line from a state_change>
```

   Only lines starting with `- ` are items; `notes:` and the indented lines under it carry `state_change` lines for `/end-day`.

   `priority:` is the priority lock's header (section 11): the keys the user named as today's priorities, comma-separated, `-` when none. Write the named keys at creation; the user naming priorities later updates the line.

   `owner` is `main` (this session dispatches and checks the item) or `owner=external:<KEY>` (a side session works it after `/daily:handoff`; the item is never dispatched, never gets a review-round agent, and has no agent id). It is optional on read and defaults to `main`; always write it.

   `agent` is the ticket agent's id and `round` the review-round agent's id (section 5), each set back to `-` once its report is processed.

   While an item is parked (section 6) append `waiting=<reason>`, one of `approval`, `merge`, `pipeline`, `release`, `decision`, `external-session`, `human-response`, `scheduled`; for anything the watcher cannot observe also append `check=YYYY-MM-DD`, the date the day may look again. Drop both when the item resumes. A gated auto item (section 1) also carries `stage=approach` while its approach runs or waits for the user's answer, and `stage=approved` between the answer and the implementation dispatch; drop `stage` when the implementation agent is recorded. These fields are optional and ignored by the run-state reader.

   Immediately after creating the file, seed the watcher cursor so the first watcher tick does not replay events from earlier today (a missing cursor means "since the beginning"):

```bash
changes-since --cursor run-day >/dev/null
```

   If it exits non-zero, tell the user in one line and carry on: the watcher reports the failure itself once.

   The key is the lowercase ticket key from the plan line. Items without a ticket key are not tracked in this file, except a `review` item: its key is `<repo letters>-<iid>` (the repo name without `ecfx-` and without dashes, e.g. `claudecomponents-55`), so decision answers pass the inbox key check (section 7).
2. **One queue, ordered by the plan.** Walk the plan block from its first item to its last — `Merge`, `First`, `Today`, `If time`, whatever groups it has — and dispatch each open item where it stands, by its class: `auto` below, `review` at its own place (step 4), `steps` and `me` skipped here. A group boundary means nothing to the queue: an `If time` review never overtakes a `Today` auto item, and `review` lines form no queue of their own. **The plan changes during the day:** re-read the block before every dispatch decision and on every wake; a line added or moved above running work goes next, a line moved down waits, and nothing already running is stopped or restarted. When the order changes, rewrite the run-state lines in plan order and say in one line what moved. Then, while the priority lock holds (section 11), dispatch only work on the priority items. **Simple vs gated:** a simple auto item dispatches a ticket agent directly. A gated auto item first runs one read-only approach investigator; no implementation agent starts until the user approves the approach on a decision. For each auto item, in plan order, while fewer than `max_agents` agents are running (ticket, review and round agents all count; `max_agents` is the run state's header); approach agents count too; skipping items whose run state says `owner=external:<KEY>`, `waiting=decision`, or has an `agent=<id>`: create the worktree once with `wt add <repo> <KEY> <branch>` (with the branch from `glab mr view` when the item already has an MR or branch, else `wt add <repo> <KEY>`; KEY uppercase, e.g. `ECFX-18169`; `wt add` also moves the user's To-Do ticket to In Progress through `ticket-move`, in the background, so do not transition it yourself). If the item is gated and its run state has no `stage=approved`, run its approach: fill `${CLAUDE_PLUGIN_ROOT}/templates/approach-brief.md` (replace every `{{...}}` placeholder; `grep -c '{{'` on the filled brief must print 0), save it in the scratchpad as `approach-brief-<key>.md`, and spawn a background read-only `sonnet` subagent: `Agent` with `run_in_background: true`, `model: "sonnet"`, `description: "<KEY> approach"`, the repo's specialist `subagent_type` when one exists, and a prompt that points at the brief file. Record its id in `agent=`, the worktree, append `stage=approach`, set `needs_you=no`, and set the diary line `[/]`. Do not spawn a ticket agent for a gated item until its approach is approved. A simple item, or a gated item with `stage=approved`, gets the ticket brief: fill `${CLAUDE_PLUGIN_ROOT}/templates/ticket-brief.md` (all placeholders replaced; `grep -c '{{'` prints 0), append the saved `<scratchpad>/approach-<key>.md` under `## Approved approach` when `stage=approved`, save it as `brief-<key>.md`, and spawn a background `sonnet` ticket subagent: `Agent` with `run_in_background: true`, `model: "sonnet"`, `description: "<KEY> <three words>"`, the repo's specialist `subagent_type` when one exists, and a prompt that points at the brief file. Drop `stage=` and `waiting=` when you record the ticket agent. Queue the rest in plan order; start the next as one finishes.
3. Record the agent id the `Agent` call returned, the worktree and `needs_you=no` in the run-state line (`agent=` keeps the id until its report is processed, section 3). Set the diary line to `[/]`.
4. Each `review` item, at its own place in that plan order, under the same cap of `max_agents` (ticket, review and round agents all count): first `review-gate <project path> <iid>`; exit 1 (already approved by us, D-011): re-class the item `me` with `already approved`, dispatch nothing; exit 3 (unknown): leave it queued, dispatch nothing this time. Exit 0: read `source_branch`, `sha`, `title` and `author.username` from `glab api "projects/<urlencoded path>/merge_requests/<iid>"`; `wt add <repo> review-<iid> <source branch>` (reuse the worktree when it exists), then `git -C <worktree> fetch -q origin` and `git -C <worktree> checkout -q --detach <sha>`. Fill `${CLAUDE_PLUGIN_ROOT}/templates/review-brief.md` (`{{KIND}}`: `first review`, or `re-review: replies or commits since my review of <date>`; `{{REVIEW_FILE}}`: `<scratchpad>/review-<repo>-<iid>.md`; `grep -c '{{'` must print 0) and spawn a background `sonnet` subagent as in step 2. Run-state line: `class=review`, `agent=<id>`, `worktree=<path>`, `mr=<group>/<repo>!<iid>`. Set the diary line to `[/]`.

   When a review agent reports (and its id is still the item's `agent=`; otherwise ignore it, section 3): check the review file exists and spot-check two `file:line` claims in the worktree. Set `agent=-` and `needs_you=yes` and file a decision (section 9): `--blocks post`, question `Post the review of <repo>!<iid>?`, context the agent's verdict line and counts and the whole review file (`cat` it), options `The agent posts it` (`The agent posts it and approves` when the verdict is approve; recommended), `The agent changes it first (add a note with n)`, `The agent posts nothing`. On post: `glab api --method POST "projects/<urlencoded path>/merge_requests/<iid>/notes" -F "body=@<review file>"`, and for approve `glab api --method POST "projects/<urlencoded path>/merge_requests/<iid>/approve" -f sha=<reviewed sha>` (the `sha` the review was drafted at: GitLab refuses when the author pushed since, and then the item goes back to review as a re-review); run `day-agent note <key> done "review posted"` (`"review posted, approved"`), tick `[X]` (old format: `· review posted` suffix, `· review posted, approved`), set `needs_you=no`, apply the `memory:` block. On change: apply the note to the file, or send the agent back with `SendMessage`, then file a new decision. On post nothing: `day-agent note <key> done "review not posted, user's call"`, then `[X]` (old format: `· note: review not posted, user's call` suffix). Then Keep busy (section 11).

   **When an approach agent reports** (and its id is still the item's `agent=`, otherwise ignore it, section 3): read the report and save it to `<scratchpad>/approach-<key>.md`; set `agent=-`, `needs_you=yes`, append `waiting=decision` (keep `stage=approach`), and file a decision (section 9): `--blocks dispatch`, question `Approve the approach for <KEY>?`, context the ticket summary, the full approach report and why the item was gated, options `The agent implements this approach` (recommended), `The agent investigates again (add a note with n)`, `Hold <KEY>: do not implement today`. On the answer (section 7): option 1 / `yes` sets `stage=approved` and drops `waiting=decision`; option 2 / `edit`, or a question back with changes, dispatches a fresh approach investigator into the same worktree with the filled `approach-brief-<key>.md` plus `## User changes` carrying the note, records its id in `agent=` and keeps `stage=approach`; option 3 / `no` drops `stage=approach` and `waiting=decision`, marks the line `[!]`, runs `day-agent note <key> blocked "approach on hold: user's call"` and sets `needs_you=no`.

## 3. Diary markers and check-before-tick

Markers: `[ ]` todo, `[/]` in progress, `[X]` done (an older `[x]` counts too), `[!]` blocked, `[>]` deferred (due again on the next working day's plan, or on the date of a `day-agent note <key> deferred "YYYY-MM-DD <why>"`), `[-]` dismissed (the user's call only). An item stays open, and start-day puts it back on every new plan, until it is `[X]` or `[-]`: leaving its line off a plan or deleting it never closes it. Write `[-]` only on the user's explicit word, after `day-agent note <key> dismissed "the user said: <what>"` (the tick guard refuses a new top-level `[-]` without that entry); never dismiss an item on your own. Notes, evidence and MR links never go on the plan line: they go to the hidden agent file through `day-agent` (`day-agent note <key> <kind> "<text>"`, kind one of `progress done note blocked with-you handed-back carried dismissed deferred`; `day-agent mr <key> <repo>!<iid> <url>`), where `<key>` is the line's `<!-- pN -->` id when it has one, else its lowercase ticket key. The plan line only changes its marker and its few words (what is next, for example `[/] ecfx-17482 N1 next`), stays under 100 characters, and carries no ` · `, no `[↗]` and no `[label]: url` definition. Edit one line at a time with the Edit tool. To tick a top-level line, first run `day-agent note <key> done "<evidence: merged <sha> (repo!iid), deployed <tag>, or why it is done without a merge>"`, then write `[X]`: the tick guard refuses a top-level `[X]` with no `done` entry in that key's section. A `me` item you tick on the user's word gets the evidence `the user said: <what>`. A ticket has one top-level line on the plan, and never a second for a key already on the plan (put the new action on its line, or as a new child under it). Indented `  - [ ]` children under it are the ticket's steps. The tick guard and panel read only the parent, so the parent line keeps its own marker (and in the old format its evidence), and you keep the children true as well (2026-11-05, D-407): when a step is done, whoever did it (an agent's report, a posted reply or description, a merge, an answered decision, the user's word, or a check showing it already happened), tick that child `[X]` in the same turn you mark the parent (old format: with ` · <evidence>`; new format: the evidence goes to the agent file, children are not guarded). A child that turns out not to apply gets `[>]` (old format: with `· note: <why>`; new format: `day-agent note <key> note "<why>"`). Never leave a done step unticked: start-day carries every unticked child into tomorrow's plan. `day-agent` exiting 3 means an old-format day, so use the old suffix rule instead. On a day with no agent file (`~/wiki/diary/.agent/T.md` missing) the old suffix rules apply instead, as follows. Old format: evidence goes after ` · ` at the end of the line, e.g. `· MR dashboard!2240  [↗][dashboard!2240]` or `· blocked: <reason>`. Links are trailing refs: the label stays plain text, the `[↗]` ref ends the line, and the URL sits once in a `[<repo>!<iid>]: <url>` definition just above `<!-- start-day:end -->`. Write the inline `[<repo>!<iid>](<url>)` if it is easier; `diary-links` converts it. After every diary edit run `diary-links` on today's diary file (no output when fine). The old tick guard refuses an `[X]` that carries no MR link, `merged` or `· note: <why>`; for a `me` item you ticked on the user's word, write `· note: <what the user said>`.

**Post-deploy verification contract.** When a change will be verified after deploy, at plan-step close file an obligation with `~/.local/bin/obligation add --key <KEY> --action "verify: measure <what, read how>; expected <what counts>; window <when/hours>; after <deploy evidence>" --owner run-day --trigger check:deployed --check-by <YYYY-MM-DD>`. `--check-by` is the first moment the measure is valid: the window's end, or the next morning for an off-peak measurement. It applies to DB performance, notice processing, alerts, UI bugs and integrations, not to docs, formatting, tests-only changes or internal refactors. Deploy and any prod read still go through a decision card; the contract only records what to check and when. If the deploy has not landed by `--check-by`, move the date with `obligation checkin <id> --note "<why>" --next <YYYY-MM-DD>`; if the deploy is dropped or the measure no longer applies, `obligation dismiss <id> --reason "<why>"` and say why in the day's record.

Once a report is handled, whatever the outcome (ticked, retried, blocked, parked on an outage, decision filed), and whenever you or the user stop an agent, set its `agent=` (or `round=`, section 5) to `-` or to the replacement's id. A report or completion notification from an agent id that is no longer the item's `agent=` or `round=` was already processed, by the Wake check (section 10) or before: ignore it.

**Reported commit check.** Before accepting any ticket, rework or review-round agent report that claims a commit, run `commit-claim <worktree> <reported commit SHA>`. Exit 0 only when the exact reported hexadecimal commit (7-40 characters) resolves in the assigned worktree to a commit and equals that worktree's HEAD (`git -C <worktree> rev-parse HEAD`); exit 1 rejects invalid, missing, ambiguous, stale or wrong-worktree claims; exit 2 is bad usage or a path that is not a worktree. It never substitutes HEAD and never evaluates the argument as shell or ref syntax. When a report lists several commits, pass the final commit it claims as its head. A report claiming a commit must name its SHA; a missing SHA or any nonzero exit (127 included) is not success: do not advance the item (no MR recorded, tick, ship or test pass), do not run the claimed tests, and take the failed-check path (one retry, then block). Only after exit 0 run `git -C <worktree> diff --stat` and independently re-run the tests the report names. A report that claims no commit skips only this commit check.

When a ticket agent reports:
1. Read its report. Run `git -C <worktree> diff --stat` and check it matches what the report claims.
2. Confirm it ran the tests it names, by running the same command yourself, and that the MR pipeline status is known: `glab api "projects/<urlencoded path>/merge_requests/<iid>" | jq -r '.head_pipeline.status, .head_pipeline.sha'`. Compare `head_pipeline.sha` with `git -C <worktree> rev-parse HEAD`: a green pipeline on an older sha says nothing about the commit just pushed.
3. All good: run `day-agent mr <key> <repo>!<iid> <url>`, apply the `memory:` block (step 4), and update the run-state line (`mr=`, `agent=-`). If the MR is still a draft (`.draft` in the call of step 2), the line is not done: a draft means unfinished work, and this work is finished. Mark it `[/]`, run `day-agent note <key> progress "finished, shipping"` (old format: `· progress: finished, shipping`), and run the ship step below. Otherwise run `day-agent note <key> done "<evidence: merged <sha> (repo!iid), or why>"` and tick `[X]` (old format: with the MR suffix and link of the Markers rule). Either way, run Keep busy (section 11).
4. A check fails: **one retry** with the next model tier (`sonnet` then `opus`), the failure quoted in the brief, `retries=1`, `agent=<new id>`. A second failure: mark `[!]` (new format: `day-agent note <key> blocked "<reason>"`; old format: `· blocked: <reason>`), set `needs_you=yes` and `agent=-`, call `PushNotification` with the ticket key and the reason, and run Keep busy (section 11).

**Browser/UI verification before shipping.** A finished draft MR with browser-visible changes (dashboard/admin) is not ready for the ship step until the user's Chrome pass succeeds. Use the report's QA steps, or derive the URL, actions, expected result and states (happy path plus empty/loading/error/validation and layout; reset/undo where relevant). Load the Claude-in-Chrome tools with `ToolSearch`, open the branch's app, check every step and state, take a screenshot, and confirm console errors/warnings. If the tools do not load or the extension is not connected, stop and file a decision (section 9) with the steps still to verify and options `You reconnect Chrome and the agent retries` and `Hold <KEY>: leave it in draft, UI unverified`; never switch to Playwright or a terminal browser. On the hold option drop any `waiting=decision`, mark `[!]`, run `day-agent note <key> blocked "UI unverified: browser pass not run"` and set `needs_you=no`. A failed step is a failed check (item 4) with the observed result quoted. After any review-round fix that touches UI, run the same browser pass again before pushing (section 5).

**Ship step.** An MR stays in draft only while its work is unfinished; waiting on another MR, a deploy or a release does not count. A finished MR ships without asking (D-447). An item with `owner=external:<KEY>` is never shipped: the user is working it. Spawn a background `sonnet` agent in the item's worktree (counts toward the cap, `agent=<id>`) to read `~/.claude/commands/ship-mr.md` and follow it on that MR. It may run `mr-ship` for this MR, nothing else outside its brief. Then:
- Its report says `shipped`: run `day-agent note <key> done "shipped <repo>!<iid>, reviewers requested"` and tick `[X]`.
- It says `left in draft: <the unfinished work>`: treat it as a failed check (step 4) with that reason.
- The harness refuses the agent or its push, write or `mr-ship`, the panel could not start, or `mr-ship` still refuses for lack of a review: do not retry another way, and never `--no-review`. The line stays `[/]`; file a decision (section 9), question `Ship <repo>!<iid>?`, options `You run /ship-mr yourself` and `It stays a draft: work is left`, with the refusal quoted in the context.

## 4. Applying a `memory:` block

For `project: <p>` (`ecfx`, `epicmax` or `personal`):

```bash
P=ecfx
Q="$(date +%Y)-Q$(( (10#$(date +%m) + 2) / 3 ))"
mkdir -p ~/wiki/work/projects/$P/log ~/wiki/work/projects/$P/decisions
LAST="$(ls ~/wiki/work/projects/$P/decisions | rg -o '^[0-9]{4}' | sort | tail -1)"
NEXT="$(printf '%04d' $((10#${LAST:-0} + 1)))"
```

- **log**: append to `~/wiki/work/projects/$P/log/$Q.md` a `## YYYY-MM-DD <short title>` heading and the paragraph (100 to 300 words; shorten a longer one). A new file starts with the frontmatter that `~/wiki/work/_templates/log-entry.md` prescribes (`project`, `type: log`, `date` of its first entry), then a blank line:

```bash
P=ecfx
Q="$(date +%Y)-Q$(( (10#$(date +%m) + 2) / 3 ))"
LOGF=~/wiki/work/projects/$P/log/$Q.md
[ -f "$LOGF" ] || printf -- '---\nproject: %s\ntype: log\ndate: %s\n---\n\n' "$P" "$(date +%F)" > "$LOGF"
```
- **decision** (not `none`): create `~/wiki/work/projects/$P/decisions/$NEXT-<slug>.md` from `~/wiki/work/_templates/decision.md`: copy the template, fill its `{{project}}`, `{{date}}`, `{{tickets}}`, `{{repos}}`, `{{num}}` (`$NEXT`) and `{{title}}` tokens, and replace the `<...>` hints under Context, Decision and Consequences with the block's `context`, `decision` and `consequences`. Keep the template's frontmatter as is (`status: accepted`). Delete the commented `# supersedes:` line, unless the decision replaces one: then make it `supersedes: <NNNN-old-slug>` and change the old file's `status` to `superseded`, the only edit a decision file ever gets.
- **state_change**: do not edit `state.md`; `/end-day` consolidates it. Append it as `  <p>: <line>` under `notes:` in the run-state file so it survives compaction.

## 5. Review rounds (automatic, one decision per round)

Trigger: a prompt line `[daily-event] review | ...` or `[daily-event] comment | ...` for an MR attached to a today item (the watcher only sends those; event line format: `[daily-event] <kind> | <repo>!<iid> | <TICKET> | <at> | <summary> | <url>`, empty fields omitted; the wait suffix, when present, follows the URL).

If the item's run-state `owner` is `external:<KEY>`, do not spawn a review-round agent for it: its branch is in a side session. Tell the user the review arrived (MR link per the rule) and that `/daily:pickup` in that session can address it, set `needs_you=yes`, and stop here.

While the priority lock holds (section 11) and the ticket is not a priority item, start no round:
note the event and leave it; the round runs when the lock lifts.

If the summary starts with `[approved by you — reply only, never review]` (`changes-since` marks it `approved_by_me`: someone else's MR we already approved), never start a review round or a re-review on that MR, now or later (D-011). Before starting any review round or re-review without that marker, run `review-gate <project path> <iid>`: exit 1 means the same (class `me`, `already approved`, reply only); exit 3 means do not start it this time. If it asks us something, draft the answer and file it as a decision (`Post this reply on <repo>!<iid>?`, options `The agent posts it` and `The agent posts nothing`); otherwise do nothing. Stop here.

Read the note before anything else. A note with no finding, no question and no action asked of us (a confirmation pass, `no blockers`, `ready to approve`) gets nothing at all: no agent, no draft, no reply, no acknowledgement and no decision, ever, also when the digest marks it as awaiting a reply (D-489). A reply child for it is ticked `not needed`. Stop here.

1. Take the GitLab project path and iid from the event's `url` field (the field after summary; a wait suffix may follow it; empty fields are omitted), never from the short `<repo>!<iid>` form, which has no group. For `https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2231` the path is `ecfx/ecfx-dashboard` and the iid is `2231`:

```bash
URL='<url from the event line>'
PROJECT_PATH="$(printf '%s' "$URL" | sed -E 's#^https?://[^/]+/(.+)/-/merge_requests/[0-9]+.*$#\1#')"
IID="$(printf '%s' "$URL" | sed -E 's#^.*/merge_requests/([0-9]+).*$#\1#')"
ENC="${PROJECT_PATH//\//%2F}"
printf '%s %s %s\n' "$PROJECT_PATH" "$IID" "$ENC"
```

   `<urlencoded path>` below means the `$ENC` value printed by this block (write it out literally in later calls, or derive it again in the same call), `{{PROJECT_PATH}}` is `$PROJECT_PATH`, `{{MR_IID}}` is `$IID`. If the url is `-` or does not match, use the `mr=<group>/<repo>!<iid>` field of the item's run-state line instead; if that is empty too, file a decision asking for the MR link (the user answers with a question back, `c`, or a note) and skip the round until it arrives.
   Find the item's worktree in the run-state file. If it has none, get the branch with `glab api "projects/<urlencoded path>/merge_requests/<iid>" | jq -r .source_branch` and run `wt add <repo> <KEY> <branch>`.
2. Spawn a background `sonnet` subagent (counts toward the cap of `max_agents`) with `${CLAUDE_PLUGIN_ROOT}/templates/review-round-brief.md` filled in. `{{REPLY_FILE}}` is `<scratchpad>/round-<repo>-<iid>.md`. The template's ten placeholders are {{BRANCH}}, {{EVENT_LINE}}, {{KEY}}, {{MR_IID}}, {{MR_URL}}, {{PROJECT_PATH}}, {{PROJECT}}, {{REPLY_FILE}}, {{REPO}}, {{WORKTREE}} (the template is the source of truth); `grep -c '{{'` on the filled review-round brief must print 0. The agent fixes (commits locally, no push) or declines or defers every finding and drafts the reply; `shared:mr-review-response` has no draft-only mode, so the brief stops it before its post step. Record the id the `Agent` call returned as `round=<id>` on the item's run-state line.
3. When it reports (and its id is still the item's `round=`; otherwise ignore it, section 3): run the check from step 3 on the diff and tests. Run only the tests that cover the round's fixes (targeted checks); do not run the full suite — `/ship-mr` runs the full checks once before shipping. If the round changes browser-visible UI, run the browser pass of section 3 on the worktree before allowing the push; a failed step sends the finding back to the round agent (`SendMessage` or a fresh agent) and the push waits for a pass. Set `round=-` (whatever the outcome, section 3) and `needs_you=yes` and file the round as a decision (section 9): `--blocks reply`, question `Push the fixes and post the review reply on <repo>!<iid>?`, the context the findings with their status and SHAs, `git log --oneline` of the new commits and the full draft reply (`cat` the reply file), and the options `The agent pushes and posts the reply` (recommended), `The agent changes the reply first (add a note with n)`, `The agent pushes and posts nothing`. When the answer arrives (section 7), option 1 is `yes`, option 3 is `no`, and option 2 or a question back with changes is `edit`.
4. `yes`: for a UI change, only after the browser pass of section 3 succeeded; `git -C <worktree> push`, then post the reply into the review's discussion:

```bash
glab api --method POST "projects/<urlencoded path>/merge_requests/<iid>/discussions/<discussion id>/notes" -F "body=@<reply file>"
```

   `<discussion id>` comes from the agent's `discussion:` report line. Then set `needs_you=no`, apply the `memory:` block, and file a decision without `--blocks`, `Post a Jira one-liner with the new head SHA on <KEY>?` (options `The agent posts it` and `The agent posts nothing`); on `The agent posts it`, post it through the `jira-write` skill.
   `edit`: apply the user's changes (the decision's note and Discussion) to the reply file or send the agent back (`SendMessage`; `round=<id>` again until it reports). When the changes came as a question back, the round's decision is still open: withdraw and close the old decision first. Then file a new decision for the revised reply. `no`: push and post nothing; leave the commits in the worktree; set the item `[!]` and run `day-agent note <key> note "review round declined by user"` only if the user says to (old format: a `· note: review round declined by user` suffix).

## 6. Other events

- `[daily-event] assigned | ...`: file a decision `Add <KEY> to today's plan?` (options `The agent adds it` and `The agent leaves it`); on `The agent adds it`, add one `- [ ] <key> <summary>` line under `**Today**` (never add on your own) and triage it like step 1.
- `[daily-event] pipeline_failed | ...` on a today MR: dispatch a fix agent under the normal autonomy rule per section 2.2-2.3 (ticket brief, done-when: the pipeline on the branch is green; its id recorded in `agent=`), within the cap of `max_agents`.
- `[daily-event] merged | <repo>!<iid> | ...` on a today MR: the user merged it in the UI; tick it without being told. Take the sha from `glab api "projects/<urlencoded path>/merge_requests/<iid>" | jq -r '.merge_commit_sha // .squash_commit_sha // .sha'`. For every item whose run-state `mr=`, plan line or agent-file MRs name that MR: tick each child whose step is merging it `[X]` and run `day-agent note <key> progress "merged <sha> (<repo>!<iid>)"`. When nothing else on the item is open (every MR in its `mr=` merged, no other open child), run `day-agent note <key> done "merged <sha> (<repo>!<iid>)"`, tick the top-level line `[X]` and set `needs_you=no`; otherwise keep it `[/]` with its few words naming what is next. A line already `[X]` or `[-]` stays as it is. Move the ticket with `ticket-move <KEY> --from-mrs --by run-day` (the key from the MR's branch or title, `ECFX-[0-9]+`; it goes to Ready for QA only once all its MRs merged, and only if it is the user's): exit 3 is a Bug Jira will not move without a Resolution Summary: draft one from the merged MR's description in the jira-write skill's house style, write it to `~/.local/state/run-day/scratch/rs-<key>.txt`, and run `${CLAUDE_PLUGIN_ROOT}/skills/jira-write/scripts/jira-write transition <KEY> "Ready for QA" --resolution-summary <file>` — the same automatic forward move, no card — then `day-agent note <key> progress "merged; Resolution Summary set, Ready for QA"`. A failed move is noted and left for end-day's sync-tickets; exit 1 (Jira down) is left to sync-tickets too. Withdraw and close any open decision about merging that MR (section 9). Then Keep busy (section 11): a merge often clears another item's blocker.
- A tool call fails because GitLab or Jira is unavailable (5xx, timeout, connection refused; not a 401/403 or a 404): do not retry it. Park the item with `waiting=scheduled`, `check=` tomorrow and `day-agent note <key> blocked "<service> down"`, run `wait-for <service> --detach --key <KEY>` (a no-op when one is already waiting) and move on to the next item. A background agent that hits it reports back instead of retrying; park its item the same way and set its `agent=` or `round=` to `-` (section 3). An item parked this way whose `wait-for` lock (`~/.local/state/wait-for/<service>.lock` holding the pid of a running `wait-for`) is gone was given up on: treat it as `gave up` below (`needs_you=yes`, `day-agent note <key> blocked "<service> down"`; old format: `· blocked: <service> down`).
- `[daily-obligation] ...` (from the mod, due/overdue once per date, or attached to a matching `[daily-event]`): run `obligation check` and reconcile each listed ID; a matching event wakes even when its key is not on the plan. Close only with evidence or the user's explicit dismissal; a side-session obligation is surfaced, never dispatched or taken over.
- `[daily-recheck] <N> item(s) due for a recheck: ...` (from the mod, once per date, before the idle nudge): re-derive only the listed items: check the MR, the ticket, the inbox or the person named, then drop `waiting=` and `check=` or set the next `check`; do not re-derive any other item.
- `[daily-event:info] ...` lines: no action. Mention them only if the user asks what changed.
- Parking an item: record why in `waiting=` and, when the watcher cannot observe it (`decision`, `external-session`, `human-response`, `scheduled`, `release`), the date to look again in `check=YYYY-MM-DD`. Observable waits (`approval`, `merge`, `pipeline`) need no `check`: the event wake names them. Do not poll an item whose `check` is later than today; drop both fields when it resumes.
- `inbox: <N> new` (from the mod), with the fresh file names and content in the wake packet (capped at 1,000 chars per file and 4,000 total): process the inbox, section 7. A truncated or omitted file ends with `[+N chars: <filename>]` (N remaining chars); open that full file only when the marker appears.
- `[daily-idle] no agent running: run Keep busy of /daily:run-day (section 11).` (from the mod, once per idle stretch after 10 minutes with no agent outstanding): run section 11.
- `[daily-plan] <N> new plan line…: run Keep busy of /daily:run-day (section 11).` (from the mod, between turns, once per line with no run-state line): run section 11.
- `[daily-slack] check <N>/20: run /daily:slack-check.` (from the mod, between turns, from 15:00 local time every 20 min, 20 checks, the last at 21:20): run `/daily:slack-check` (Skill tool, `daily:slack-check`). It ticks plan lines whose Slack message the user has sent and puts new requests on the plan.
- Before handling any other event or agent report, process the fresh inbox from the wake packet (or list the inbox, section 7, when the wake carried no filenames) and process what is waiting. Open a full inbox or result file only when its packet shows a truncation marker; batch those full reads. Then re-read the plan block: the user edits the diary too. An item they ticked or removed is theirs; do not touch it.
- No mod (the status line stays empty): there is no watcher and no inbox listing. Start `/loop 5m` with the prompt `check the run-day inbox (section 7), then run changes-since --cursor run-day and handle each line it prints as an event`, and keep the rule above.

## 7. Inbox (hand-offs, report-backs, off-plan work)

Other Claude sessions and the terminal leave messages in `~/.local/state/run-day/inbox/` (`day-note`, `/daily:report-back`). Process them when the prompt line `inbox: <N> new` arrives (with its wake packet), when you start or resume, before handling any other event (section 6), and on every `/loop` tick when the mod is not active.

The inbox wake packet carries each fresh file's name and full content, including YAML frontmatter, capped at 1,000 chars per file and 4,000 chars total; a truncated or omitted file ends with
`[+N chars: <filename>]` (N remaining chars). Use the packet and open the full file only for a
file carrying that marker; when no packet came (start, resume, a `[daily-wake]` check, `/loop`
fallback), list the inbox below and batch the reads.

```bash
INBOX=~/.local/state/run-day/inbox
T="$(date +%F)"
ls -1 "$INBOX" 2>/dev/null | grep -E '^[0-9]{8}T[0-9]{6}-[A-Za-z0-9-]+-[A-Za-z0-9]{4}\.md$' | sort
```

Only names of that shape are messages (the same rule as the mod); `*.tmp`, `done/`, `bad/` and any other file are ignored, never moved, and not mentioned in any output, even if they appear in `ls`. `$f` in the commands below is `$INBOX/<name>`.

File names start with a timestamp, so that order is **oldest first**. Handle one file completely before the next. A message is frontmatter between two `---` lines, one summary paragraph, then a `memory:` block (the four fields of an agent report):

```
---
key: ECFX-18169            # empty for off-plan work without a ticket
kind: done | progress | handback | offplan | service | decision | clarify   # service, decision, clarify: no memory block; decision, clarify carry decision: D-<n>
session: ECFX-18169
repo: ecfx-dashboard       # optional
mr: https://gitlab.com/ecfx/ecfx-dashboard/-/merge_requests/2231   # optional
at: 2026-10-08T15:42:00+03:00
---
<one-paragraph summary>

memory:
  project: ecfx
  log: "<one paragraph>"
  decision: {title, context, decision, consequences} | none
  state_change: "<one line>" | none
```

1. **Validate.** The message is malformed when: the frontmatter is missing or has no closing `---`; `kind` is not one of `done`, `progress`, `handback`, `offplan`, `service`, `decision`, `clarify`; `key` (compare case-insensitively; `day-note` upper-cases it) is not `[A-Za-z][A-Za-z0-9]*-[0-9]+` (an empty key is fine for any kind, it makes the message off-plan work, step 2); the summary is empty; or the `memory:` block names a `project` other than `ecfx`, `epicmax` or `personal`. A message with no `memory:` block is not malformed, there is just nothing to apply. A malformed file goes to `~/.local/state/run-day/inbox/bad/`:

```bash
INBOX=~/.local/state/run-day/inbox
f="$INBOX/<name>"
mkdir -p "$INBOX/bad"; mv "$f" "$INBOX/bad/"
```

   Tell the user in one line (file name and the reason), then carry on with the next file. Never repair a file, never stop the queue.
2. **Find the item.** `<key>` is the lowercase `key`. The plan line is the one inside the start-day block whose ticket key equals it exactly, ignoring case (`ecfx-1816` does not match `ecfx-18169`); the run-state line has the same key. A key that is not on the plan, and an empty key, make the message off-plan work whatever its `kind` says (except `handback`, below).
3. **Apply by kind.** On a new-format day (the agent file exists), every note, MR link and piece of evidence goes to the agent file and the plan line only changes its marker and its few words (section 3); on a day with no agent file the old suffix rules of section 3 apply, as the old-format lines below say. The *summary clip* below is the first sentence of the summary, at most 100 characters, with any ` · ` replaced by ` - `. `<key>` is the line's `<!-- pN -->` id when it has one, else its lowercase ticket key (section 3). When the message has an `mr`, run `day-agent mr <key> <repo>!<iid> <url>` (new format) and the run-state `mr=` becomes `<group>/<repo>!<iid>` (derive the path and iid from the url as in section 5).
   - `done`, key on the plan: run the check of section 3 as far as it can be run: `git -C <worktree> diff --stat` when the run-state worktree exists, the MR pipeline status when `mr` is set, the tests the summary names. What cannot be checked (no worktree, no MR) is named to the user as unverified. Checks pass or cannot run: run `day-agent note <key> done "<evidence: merged <sha> (repo!iid), or the summary clip>"` first, then tick `[X]`, leaving the few words as they are (the evidence lives in the agent file). Old format: tick `[X]` with `· MR <repo>!<iid>  [↗][<repo>!<iid>]` when `mr` is set, otherwise `· note: <summary clip>` (`done` replaces any existing `· with you:` / `· progress:` suffix). Either way set `owner=main` and `needs_you=no`. A check fails: do not tick, keep `[/]`, set `needs_you=yes`, tell the user what failed (no agent exists to retry). A line that is already `[X]` stays as it is; never downgrade a ticked line.
   - `progress`, key on the plan: `[/]` and `day-agent note <key> progress "<summary clip>"` (`day-agent note <key> with-you "<KEY>"` while the owner is external); the few words may change to what is next; `owner` stays. Old format: a `· progress:` suffix with the summary clip (after the with-you suffix when the owner is external). A line that is already `[X]` is left entirely as it is (a late `progress` is a no-op; never downgrade a ticked line).
   - A key with no run-state line (a `me` item, or one added to the plan later): skip every run-state edit, apply only the diary line and the memory block.
   - `handback`, key on the plan: `owner=main`, `agent=-`, `needs_you=no`, marker `[ ]`, `day-agent note <key> handed-back "<summary clip>"` (old format: suffix `· handed back: <summary clip>`); the item goes back into the dispatch queue (section 2.2) in plan order. When it is dispatched, append the message body to the filled brief as a `## Hand-back note` section so the agent starts from it. If `test -d <worktree>` fails, the worktree is gone: take the branch from `~/.local/state/run-day/handoff/<KEY>.md` or from the MR (`glab api "projects/<urlencoded path>/merge_requests/<iid>" | jq -r .source_branch`) and run `wt add <repo> <KEY> <branch>`; if no branch can be found, mark `[!]` with `day-agent note <key> blocked "worktree is gone and the branch was not found"` (old format: `· blocked: …` on the line), `needs_you=yes`, and tell the user. Tell the user the item was re-queued. A `handback` for a key that is not on the plan, or with an empty key, has no item to queue: tell the user and only apply its memory block.
   - `decision` and `clarify` make no diary change and no Unplanned line, whatever the key.
   - `decision`: run `decide show <id>` (the `decision:` field) and apply the chosen option (`## Answer`, with any note) as if the user had said it here: dispatch, merge, reply to the reviewer, defer — including the approach decision in section 2 and the UI verification decision in section 3. An answer that reads `your words — <text>` (summary `answered in your own words`) picked none of the options: `<text>` is the user's instruction, so follow it as if they had typed it in the thread, and ask back with `decide add` only when it is unclear. Then clear the item's `needs_you` when `decide list --json` shows no other open decision for its key, run `decide close <id>`, and write one line in the thread: `<id>: <what you did>`.
   - `clarify`: answer with `decide reply <id> "<answer>"` (look it up first: code, MR, ticket; a cheap research agent may help). Nothing in the thread but `<id>: answered your question`.
   - `service`: the summary names the service. A summary ending `gave up` means it stayed down: every item parked on that outage (`waiting=scheduled` and the agent-file note `blocked "<service> down"`; old state files: `waiting=<service>`) loses `waiting=` and `check=`, gets `needs_you=yes`, `[!]` and `day-agent note <key> blocked "<service> down"` (old format: `· blocked: <service> down` on its diary line), and is not resumed. Otherwise (`gitlab is back`) every item parked on that outage loses `waiting=` and `check=` and is picked up again where it stopped: re-dispatch into its existing worktree (section 2.2, without `wt add`), or redo the check that failed. No diary line changes, there is no Unplanned line, and no memory block (step 4 does not apply).
   - `offplan`, or `done` / `progress` for a key that is not on the plan, or an empty key: write one line under the `**Unplanned**` group, the last group of the block. Unplanned lines always go immediately above `<!-- start-day:end -->`; when the group does not exist yet, create it in the same Edit (old_string `<!-- start-day:end -->`):

```
<blank line>
**Unplanned**
- [X] ecfx-18200 fix typo in export header
<!-- start-day:end -->
```

     The line is `- [X] <key lowercase, if any> <few words, at most 80 characters>`, with a trailing `<!-- pN -->` (the next free id from `day-agent id`) when there is no key: `[X]` by default, `[/]` when the summary says the work is unfinished (wip, started, in progress, continuing). The details go to the agent file: `day-agent mr <key> <repo>!<iid> <url>` when `mr` is set, and `day-agent note <key> <done|progress> "<evidence: merged <sha> (repo!iid), or the summary clip>"`, written before an `[X]` (the key is the `pN` id for a keyless line). No run-state line. If the same key already has an Unplanned line, update that line instead of adding another. An `offplan` message whose key is on the plan means the plan changed after it was written: treat it as `progress`. Old format: the line is `- [X] <key> <summary clip, 80 characters> · <evidence>`, the evidence is `MR <repo>!<iid>  [↗][<repo>!<iid>]` when `mr` is set, else `note: <summary clip>`, and the link definition sits above `<!-- start-day:end -->`.
   - A second message for the same key is handled in file order, each in full: the later marker and evidence win, except that you never downgrade `[X]`, and both `memory:` blocks are applied (two log entries).
4. **Memory.** For every kind but `service`, `decision` and `clarify`, apply the `memory:` block (section 4) with the `project` it names.
5. **File it away.** Once steps 3 and 4 succeeded, move the file to `~/.local/state/run-day/inbox/done/$T/` (today's date, not the message's):

```bash
INBOX=~/.local/state/run-day/inbox
T="$(date +%F)"
f="$INBOX/<name>"
mkdir -p "$INBOX/done/$T"; mv "$f" "$INBOX/done/$T/"
```

   If a step failed, leave the file where it is, tell the user, and go on to the next one; never retry in a loop.

When the queue is empty, print one line per message: file name, what changed. MR numbers are links per the rule above.

## 8. Finish

When no item is `[ ]` or `[/]` any more, or everything still open is a merge, direct communication with a teammate, blocked (`wait`, a child whose blocker has not cleared) or with a side session (`owner=external:<KEY>`) and Keep busy (section 11) found nothing, or the user says so: process the inbox once more, then print a summary: done, blocked, deferred, what needs the user. Suggest `/end-day`.

While any item is `[ ]` or `[/]`, never say the queue is clear, nothing is left, or the day is done (2026-11-05, D-407: the session said "the queue is clear" with four tickets and their release steps open). When agents have nothing to do, say so and then list what is open, in plan order: `Agents have nothing to do; open:`, one line per open item with its unticked children joined by `;`, the MR links per the rule above. Only a merge or direct communication with a teammate is called the user's: an item waiting on a pipeline, a deploy, a decision or another person says what it waits on. The same session runs `/end-day`; do not delete the run-state file, `/end-day` does.

## 9. Decisions (questions for the user)

When an item needs the user's call — fix a review nit or merge, defer, pick between product options, anything an agent reports with `needs_you` — file it and go on:

```bash
decide add --key <KEY, or '' for off-plan> --mr <MR url, optional> --blocks "<what waits: merge, dispatch, reply>" \
  --question "<one line>" --option "<first>" --option "<second>" [--recommend <n>] <<'EOF'
<what the user needs to decide without opening anything: the reviewer's words, what each option costs, links>
EOF
```

- Every option names who acts: `The agent …` for this session's work, `You … in the GitLab UI` for the user's own. Never I, me, my or we in an option; a command the user must run goes in a fenced block in the context.
- Set the item's `needs_you=yes`, and write one line in the thread: `decision D-<n> queued: <question>`. Never ask the question in the thread and never wait: continue with other items.
- Only `decide add` puts a question on the deck. `tell_user` files an answer card (no options, gone once the user marks it seen), so never file a decision with it, and call a decision pending only when `decide list` shows it open.
- Recommend when one option is clearly better, and say why in the context.
- A decision that stops mattering (the reviewer resolved it, the MR merged, the item went another way): `decide withdraw <id> "<reason>"` and `decide close <id>`; clear `needs_you` when nothing else is open for the item.
- The user answers in the popup (tmux prefix `y`). The answer arrives as an inbox message of kind `decision` or `clarify` (section 7).
- On a resume (section 0), `decide list` shows what is still waiting: leave it; answers arrive through the inbox.

## 10. Wake check

Run it on a `[daily-wake] woke after …` prompt (the mod sends one when the Mac wakes with agents outstanding), on a `[daily-wake] stuck: …` prompt, and on a resume (section 0). Never file a decision from this section and never ask: act, then say what you did. Items whose run-state line says `owner=external:<KEY>` are never touched here. Act only on what the wake says changed. An item whose `check` is later than today is not due: do not poll it and do not ask about it again before that date. A `[daily-event]` line ending ` | waiting on <reason>` names what it waits for; ` | not due until <date>` says when to look.

1. Read the agents file. The mod rewrites it every 30 s while an `owner=main` item has `agent=` or `round=` set:

```bash
date -u +%FT%TZ
cat ~/.local/state/run-day/$(date +%F).agents 2>/dev/null || echo 'no agents file'
```

   Header `# agents <ISO time>`, then one row per agent: `<key> | ticket|round | <id> | <status> | quiet=<minutes|-> | <transcript|->`. The file is stale when it is missing or its header is more than 2 minutes older than the time printed first: then every id in an `agent=` or `round=` field of an `owner=main` run-state line counts as one row with status `unknown` (transcript `-`).
2. Per row:
   - `running`, `pending` or `waiting`: leave it. Never dispatch a second agent for that item.
   - `completed` or `idle`, and the id is still the item's `agent=` or `round=` (otherwise it was processed already: skip it): `agent-report <transcript>` prints its report. Process it exactly as section 3 ("When a ticket agent reports") for a `ticket` row (a `stage=approach` item: the approach report, section 2 step 2; a `class=review` item: section 2 step 4, "When a review agent reports"), or section 5 step 3 for a `round` row; that sets `agent=-` or `round=-`, so its late completion notification is ignored. No reply (exit 1 or 2, or transcript `-`): treat the row as `failed`.
   - `failed`, `killed` or `unknown`: first `agent-report <transcript>`. A complete final report (it failed, or names what blocks it) is a real failure: process it as section 3 or section 5 step 3, so a failed check takes the normal retry. No reply, or a reply cut off mid-work, means it was interrupted: `SendMessage` to the id: it was interrupted by sleep or a restart; check `git -C <worktree> status` and its last step, then carry on and report as its brief says. If `SendMessage` errors, dispatch a fresh agent into the same worktree (section 2.2 without `wt add`; a `stage=approach` item gets a fresh approach investigator with `approach-brief-<key>.md`; a `round` row gets the review-round brief, section 5 step 2) with its last reply (`agent-report <transcript>`, or `none`) and `git -C <worktree> log --oneline -5` appended to the brief under `## Resume note`, and record the new id in `agent=` or `round=`. It counts as the same attempt, not a retry: `retries` stays. A worktree that is gone is recreated as for a `handback` (section 7); worktree and branch both gone is the blocker there (`[!]`, `needs_you=yes`).
3. On a `[daily-wake] stuck: <KEY> <id>, …` prompt the named agents are `running` but silent for 15 minutes or more: `SendMessage` each once: the machine slept; check its background commands and carry on, or report what blocks it. If a later stuck prompt names the same id again, say in your reply that it is stuck: no decision, no kill, no second agent.
4. Then process the inbox (section 7) and any `[daily-event]` prompts still unanswered, and redo the event you were handling if your last reply was cut off.
5. End with one line per row: `<KEY>: left running | report processed | continued | re-dispatched` (a stuck agent: `messaged` the first time, `stuck` after).

## 11. Keep busy

Run this after every processed agent report, finished or blocked item and answered decision, at the end of the dispatch in section 2, and on a `[daily-idle] no agent running: …` or `[daily-plan] … new plan line…` prompt.

Re-read the plan block first: the user edits it during the day. An open top-level line with no run-state line is new, whoever added it. It gets no triage table and no pause, because adding it is the go-ahead. Classify it (section 1), add its run-state line and, when it has no ticket key, a trailing `<!-- pN -->` from `day-agent id`, leaving the user's words as they are. A line that names several steps is `steps`: write them as children under it. Then it is queued like any other item below, and a status list names it (2026-11-06: a pass said it found nothing, five minutes after the user added an item).

**Priority lock.** The run state's `priority:` header lists the keys the user named as today's
priorities; `-` means none and no lock. Resolve the user's words to plan keys (a name like
"Kira's tickets" means the plan lines about her tickets); unsure which items are meant, file a
decision asking rather than guessing. While any priority item is open (`[ ]`, `[/]`, `[!]`),
fill slots only with work on those items: their queued dispatches, their open children, their
review rounds and their merge decisions. Steps 1-3 skip every other item, step 4 (the sprint) is skipped whole,
and a review or round event on another MR is noted and held, not dispatched. Ticking done lines
and reading events go on: the lock stops new work, not bookkeeping. A plan line the user adds
while the lock holds is worked as normal: adding it is the user's go-ahead. When every priority
item is ticked or dismissed, set `priority: -` and carry on as normal. When no open priority item
can move (each waits on the user, a side session or an outage), file one decision (section 9):
`Priorities are waiting — start other work?`, context listing each open priority item and what it
waits on, options `The agent starts other work` (sets `priority: -`) and `The agent keeps focus` (the lock stays).
Never ask twice while that decision is open, and never start other work on your own while the
lock holds. The user saying other work is fine releases it at any point: set `priority: -`.
While the lock holds, step 5 names what the open priorities wait on instead of running Finish.

While fewer than `max_agents` agents run (ticket, review and round agents all count; the run
state's header), fill the free slots in this order:

1. Queued `auto` and `review` items, in plan order (section 2).
2. Open children, in plan order, under every open item whatever its class. First tick each child that is already done (check its MR, pipeline, Slack or Jira state and the item's agent section, `day-agent show <key>`, where progress notes live; exit 1 means no notes yet, not an error; old format: the parent's `· progress:` suffix; section 3). Then, for each child still open: unless it is a merge in the UI or direct communication with a teammate, an agent works it (draft a reply, a description or a follow-up ticket, fix code, run a check, prepare and run a deploy or release step), dispatched as section 2 step 2, the brief naming that child as the task. A child that changes no code needs no worktree and no Draft MR: its report ticks that child, not the parent, and section 3's diff, test and pipeline checks apply only when it changed code. The parent is ticked with its last child. A reply child is read first: its note may need nothing (section 5), and then it is ticked `not needed`, with nothing dispatched. Anything it would post, file or send under the user's name, any deploy, and any query against production, goes into a decision first (section 9). Leave a child whose blocker has not cleared (after a deploy, after a merge) until it clears. An agent that cannot do a step (no access, refused by the harness) files a decision saying what stopped it: the step does not become the user's by itself. Merges and direct communication stay the user's, also a step the user said they will do themselves: leave them for the Finish list, with the text drafted when it is a message to a teammate.
3. Open `wait` and `me` items whose state moved: a `wait` item whose blocker cleared (the pipeline, the other person's push or reply) is dispatched, and for a `review` item only after `review-gate <project path> <iid>` exits 0 (1: class `me`, `already approved`; 3: leave it); for a merge item with a green pipeline and approvals and no decision open, file the merge decision with the MR link, but only once every other open MR of its ticket is mergeable too, or the MR has a `Merge ahead:` line (Write rules: a feature never merges in parts).
4. The sprint: the user's tickets first, then the team's unassigned To-Do tickets, highest rank first. Each line is `KEY<TAB>status<TAB>summary`:

   Before pulling: `backpressure` — log only, never a gate; if it prints `would pause:`, note it in the run's notes and take tickets anyway.

```bash
jt --list -m
jt --list -u
```

   Skip keys already on the plan or in the run state, the user's tickets whose status is not `To-Do` or `In Progress` (in review, QA or done), epics, and tickets an agent cannot finish alone: read each candidate with `jira-issue <KEY>`; it needs a description that says what done looks like, and one repo you can name. Take as many as there are free slots. For each: add `- [ ] <key> <summary>` under a `**From the sprint**` group (create it after the last group, above the end marker `<!-- start-day:end -->`), run `day-agent note <key> note "sprint: yours"` (or `unassigned`) (old format: a `(sprint: yours|unassigned)` suffix on the line, and the group goes above the `[<repo>!<iid>]: <url>` definitions), track it `class=auto`, and dispatch it as section 2 step 2.
   - An unassigned ticket is not the user's yet: add `## Not yours yet` to its brief with `Commit locally; do not push and do not open an MR.`, and file a decision (section 9): `Take <KEY> from the sprint?`, context its summary, its rank and what the agent is doing; options `The agent takes it` (assigns it in Jira; the agent pushes and opens the Draft MR) and `The agent leaves it`. On `The agent takes it`: `jira-api GET myself | jq -r .accountId`, then `jira-api PUT "issue/<KEY>/assignee" '{"accountId":"<id>"}'` and `ticket-move <KEY> "In Progress" --by run-day` (the `wt add` before it skipped the ticket: it was not the user's yet), and tell the agent with `SendMessage` (if it already reported, a fresh agent in its worktree) to push and open the Draft MR. On `Leave it` (the user's word, so a dismissal): stop the agent, run `day-agent note <key> dismissed "the user chose Leave it: left in the sprint"` and mark the line `[-]` (old format: `[>]` with a `· note: left in the sprint` suffix).
     Its report before `Take it` (also when the Wake check processes it): run section 3 steps 1-2 without the MR and pipeline parts, since there is none yet. Passing: set `agent=-` and mark the line `[/]` and run `day-agent note <key> progress "ready locally, waiting on Take it"` (old format: a `· ready locally, waiting on Take it` suffix; no tick, no retry); `Take it` then sends a fresh agent into the worktree to push and open the Draft MR, and that report gets the full section 3. A failing check takes the normal retry.
   - `jt` fails (Jira down, a missing secret): say so in one line and try again at the next Keep busy.
5. Nothing in steps 1-4: Finish (section 8), naming what each step found empty.

Never end a turn saying the rest is the user's while a slot is free and one of steps 1-4 has something. The priority lock is the one exception: while it holds, other items wait even with free slots. A review, a merge check or a sprint ticket is not the user's work because what comes out of it is posted under their name: an agent drafts it, and a decision asks before anything is posted. A correction on one item does not pause Keep busy for the others: apply it to that item and go on filling slots, without asking first whether to draft (2026-11-06: after one wasted re-review the session stopped dispatching and asked).

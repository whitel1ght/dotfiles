---
description: Standup report of the day's work across commits, MRs, Jira and all Claude sessions, filed in the diary, then folded into the project memory in ~/wiki
argument-hint: [yesterday | YYYY-MM-DD]
model: sonnet
allowed-tools: Bash(~/.local/bin/sync-tickets:*), Bash(~/projects/dotfiles/claude/daily/skills/jira-write/scripts/jira-write:*), Bash(~/.local/bin/obligation:*), Bash(~/.local/bin/end-day:*), Bash(~/.local/bin/harvest-log:*), Bash(~/.local/bin/diary-links:*), Bash(~/.local/bin/day-agent:*), Bash(DAY_AGENT_DATE=* ~/.local/bin/day-agent:*), Bash(~/.local/bin/friction-live:*), Bash(~/.local/bin/coach-fix:*), Agent, Bash(qmd:*), Bash(git -C ~/wiki:*), Bash(date:*), Bash(awk:*), Bash(rg:*), Bash(sort:*), Bash(tr:*), Bash(ls:*), Bash(mv:*), Bash(mkdir:*), Bash(fd:*), Bash(grep:*), Bash(glab api:*), Bash(jq:*), Bash(printf:*), Bash(cat:*), Bash(wc:*), Bash([:*), Bash(test:*), Bash(git -C * diff:*), Bash(wt add:*), Read, Edit, Write
disable-model-invocation: true
---

Sync Jira to the MRs first, so the digest's Jira section is already true:

```bash
~/.local/bin/sync-tickets
```

Report what it did in one line (its summary line). A `needs summary: KEY, …` line after it means a
merged Bug Jira will not move without a Resolution Summary: for each key, draft one from its merged
MR's description (the MR whose branch or title carries the key) in the jira-write skill's house
style, write it to `~/.local/state/run-day/scratch/rs-<key>.txt`, and move it with
`~/projects/dotfiles/claude/daily/skills/jira-write/scripts/jira-write transition <KEY> "Ready for QA" --resolution-summary <file>`
— the same automatic forward move as run-day's (decision 0017), no card. Count these moves in the
reported line; only a failed move stays for tomorrow.

Collect the day's work:

```bash
~/.local/bin/end-day collect $ARGUMENTS
```

The digest has four sections: commits, GitLab activity (each MR marked as mine or a
review for someone else), Jira status changes, and Claude sessions (my prompts and each
session's last reply). A line in brackets means that source was unavailable; mention it
in one line at the end of the report rather than guessing its contents.

## Process the inbox first

Define the day first:

```bash
DAY="$(case "$ARGUMENTS" in (yesterday) date -v-1d +%F ;; (20??-??-??) echo "$ARGUMENTS" ;; (*) date +%F ;; esac)"
fd -d 1 -e md . ~/.local/state/run-day/inbox 2>/dev/null | sort
```

Then process any messages waiting in `~/.local/state/run-day/inbox/*.md` the way the `/run-day` command's Inbox section says (section 7 of the `daily` plugin's `commands/run-day.md`). This is a user-level command, so `CLAUDE_PLUGIN_ROOT` is not set: find that file with `fd -g run-day.md ~/.claude/plugins/cache` (the glob `~/.claude/plugins/cache/*/daily/*/commands/run-day.md`) and read it first; when the plugin is not installed, read `~/projects/dotfiles/claude/daily/commands/run-day.md` in the main checkout instead, before the report is written, so that what was reported counts as reported. This happens whether or not the day has a plan: a missing `<!-- start-day:start -->` block only skips the comparison under "Unreported activity", never this step.

## Obligations

Run:

```bash
~/.local/bin/end-day obligations $ARGUMENTS
```

It runs `obligation check --date <DAY> --strict`: invalid records stop here. Before finishing reconcile every open obligation: each needs a valid owner, trigger and (for `check:`) check-by, and any due or overdue one is checked — close it with evidence (`~/.local/bin/obligation done ID --evidence "<...>"`) or check in with the next date (`~/.local/bin/obligation checkin ID --note "<...>" --next YYYY-MM-DD`); dismiss only on my explicit word. Audit assigned Jira In Progress tickets against active workers, blockers and open obligations; add an obligation (`~/.local/bin/obligation add ...`) or fix/resolve any uncovered one before writing the report.

## Write the report

Write for a teammate at standup: someone who knows the product but wasn't in my
sessions. They care about outcomes, not mechanics. So "Export keeps the column order
users set (backend and dashboard MRs up for review)" rather than "address review round 3
(O3, N9, N10)".

Use this shape, and leave out any section that would be empty. The report opens with a
standup summary (always present), then the sections:

```markdown
**Standup**
Merged ECFX-1001 (backend!6613, tickets In QA). ECFX-1003 is in review on both repos.
Bulk archive (ECFX-1007) waits on product to decide whether it notifies clients. Tomorrow:
start on the ECFX-1004 calendar fix.

**Done**
- ECFX-1001 CSV export keeps column order — merged, ticket In QA
- Reviewed @alice's ECFX-1002 audit-log MR — approved

**In progress**
- ECFX-1003 Rate-limit webhook retries — backend and dashboard MRs open; review addressed
- ECFX-1004 Timezone bug on the calendar — root cause found, fix not started

**Picked up**
- ECFX-1005, ECFX-1006 — moved to In Progress

**Blocked / waiting**
- ECFX-1007 Bulk archive — waiting on product to decide whether it notifies clients

**Waiting on you**
- D-7 ECFX-18313 Fix the nit, or merge now?
```

These tickets are made up to show the shape. Every line you write must come from the
digest.

The **Standup** paragraph is what I paste into the standup thread:

- One paragraph, at most 5 sentences, plain text after the `**Standup**` line.
- Highlight what matters, not a rewrite of the list: what shipped or merged (ticket keys
  and MR ids as plain text, like `backend!6613`), what is in flight and its state,
  blockers or anything waiting on others, key decisions, and the first focus for
  tomorrow. Skip routine items.
- No markdown links in the paragraph (`diary-links` would add trailing refs to it), no
  bullets, no headings, no emoji.

How to get there:

- **One line per ticket**, merging everything about it from all four sources: several
  commits, an MR in three repos and two sessions become one line. Lead with the ticket key
  and a plain-language name for the work, then the state it ended the day in.
- **Done** means something finished: an MR merged, a ticket moved to In QA or Done, a
  review given, a question answered or a decision made. **In progress** is everything
  else that moved forward. **Picked up** is a ticket that only moved to In Progress, with
  nothing else yet. **Blocked / waiting** is anything waiting on a person, a release or a
  decision. My prompts and the sessions' replies are the best evidence for this.
  **Waiting on you** lists the open decisions from `decide list` (id, key, question), one
  line each; leave the group out when there are none. They stay open: the next `/run-day`
  picks them up.
- **Account for every ticket.** Before writing, list every ticket key in the digest,
  across all four sections. Each one must end up in a line, or be one you dropped as
  noise on purpose. A ticket with activity in several repos is easy to under-report:
  check each of its MRs, because one may have merged while another opened.
- **Work without a ticket** counts too when it is ECFX work: investigations, proposals,
  write-ups, ECFX tooling, tickets filed, answers to someone's question. Name what came
  out of it. Local reviews I ran on my own MRs belong in that ticket's line, as what they
  found, not as separate lines.
- **Leave out the noise:** merge commits, formatting fixes, and a session that only ran
  this report or small talk. Review-round numbers and finding IDs belong in the MR, not
  here.
- **ECFX work only** (standing direction D-003): leave out personal projects, dotfiles
  and setup/config work entirely — from the sections and the standup — even when the
  day's digest lists it.
- Keep each line under about 20 words. A normal day is 5–12 lines in total.

## File it

Print the report in the chat, then save the same text into the diary, Standup first. Use a quoted
heredoc so nothing in the report gets expanded:

```bash
~/.local/bin/end-day save $ARGUMENTS <<'REPORT'
<the report>
REPORT
```

`save` replaces the block it wrote on an earlier run and never touches my own lines, so
running it again the same day is safe. When the diary already has a `<!-- daily-report:start -->` block for the day, read it first and build on it: keep every Done line that carries an MR link or other evidence, and only add new material or move a line forward. Never regress a line, for example `Done` to `In progress`, because this run's digest is thinner than the earlier one. When the diary's block already has a `**Standup**` paragraph, rewrite it for the whole day rather than appending. Links in the report may be written inline or as trailing `[↗][label]` refs; `save` converts them to refs. Note the path it printed, then continue with the next section.

## Harvest

Put the saved report into the day's Harvest time entry (project ecfx, task Programming):

```bash
DAY="$(case "$ARGUMENTS" in (yesterday) date -v-1d +%F ;; (20??-??-??) echo "$ARGUMENTS" ;; (*) date +%F ;; esac)"
~/.local/bin/harvest-log "$DAY"
```

It copies the **Done** and **In progress** sections of the diary's `daily-report` block, nothing else (no Standup, no Blocked / waiting), into the entry's notes and prints one line: `created …, 8h` (the day had no entry; I adjust the hours in Harvest myself), `updated the notes … (Nh kept)` (the hours are never touched), `already up to date`, `skipped: …` (exit 2: no report block or no Done / In progress in it, or no `HARVEST_TOKEN` / `HARVEST_ACCOUNT_ID`, which I add with `secrets`) or `failed: …` (exit 1). Repeat that line in the closing message, never in the diary. Harvest never blocks the rest: on a skip or a failure go on to the next section. A second /end-day the same day replaces the notes with the new report.

## Unreported activity

The safety net for work nobody wrote into the plan. Skip the comparison, in one line, when `~/wiki/diary/$DAY.md` has no `<!-- start-day:start -->` block (nothing to compare with). The inbox was already processed above. Otherwise take the ticket keys and MR numbers the plan already mentions, the plan being the start-day block only (its `**Unplanned**` group included):

```bash
DAY="$(case "$ARGUMENTS" in (yesterday) date -v-1d +%F ;; (20??-??-??) echo "$ARGUMENTS" ;; (*) date +%F ;; esac)"
PLAN="$(awk '/<!-- start-day:start -->/{f=1;next} /<!-- start-day:end -->/{f=0} f' ~/wiki/diary/$DAY.md)"
printf '%s\n' "$PLAN" | rg -oi '\b[a-z]{2,10}-[0-9]{2,6}\b' | tr 'A-Z' 'a-z' | sort -u
printf '%s\n' "$PLAN" | rg -o 'merge_requests/[0-9]+' | sort -u
if test -f ~/wiki/diary/.agent/$DAY.md; then DAY_AGENT_DATE="$DAY" ~/.local/bin/day-agent mrs | rg -o '^\S+|merge_requests/[0-9]+' | sort -u; fi
```

On a new-format day (the agent file `~/wiki/diary/.agent/$DAY.md` exists) the MR links no longer sit on the plan lines, so the last command adds the keys and MR numbers of `day-agent mrs` (one `key<TAB>repo!iid<TAB>url` line per MR) to the two lists; count them with the plan's. On a day with no agent file the plan block alone gives both lists.

Compare the digest's four sections with those two lists. A digest item is **unreported** when its ticket key is not among the plan's keys and, for an MR, its `merge_requests/<n>` is not among the plan's MR numbers. Items with neither a key nor an MR (a commit or a session without a ticket) are grouped per repo or session topic and shown for the user to judge; drop obvious noise (merge commits, the edits made by this very report) and anything outside ECFX work (personal projects, dotfiles, setup) — never offer it. Only the plan block counts, never the diary's report block.

If nothing is unreported, say so in one line. Otherwise show a short list, one line each: `<key or topic> - <one-line summary> - <evidence: MR link or commit>`. Ask which to add, then stop and wait for the user's answer (yes or no per item), and do not continue until answered. Do not go on to "Consolidate memory", and do not add anything, before the answer arrives. For each yes, add one line under the plan block's `**Unplanned**` group (create the group as the last group, just above `<!-- start-day:end -->`, when it is missing). On a new-format day the line is short and carries no evidence: `- [X] <key> <few words, at most 80 characters>`, or `- [X] <few words> <!-- pN -->` with the next free id from `DAY_AGENT_DATE="$DAY" ~/.local/bin/day-agent id` when there is no key; the evidence goes to the agent file, run before the tick: `DAY_AGENT_DATE="$DAY" ~/.local/bin/day-agent mr <key> <repo>!<iid> <url>` when there is an MR, and `DAY_AGENT_DATE="$DAY" ~/.local/bin/day-agent note <key> done "<evidence: merged <sha> (repo!iid), or the summary>"` (the key is the `pN` id for a keyless line), because the diary's tick guard refuses a top-level `[X]` with no `done` entry. Use `[/]` and kind `progress` for work that is clearly unfinished. On a day with no agent file the old rules apply: `- [X] <key> <summary> · MR <repo>!<iid>  [↗][<repo>!<iid>]` (the URL goes in a `[<repo>!<iid>]: <url>` line above the end marker; an inline `[<repo>!<iid>](<url>)` is fine too), or `· note: <summary>` when there is no MR, because the old tick guard refuses an `[X]` without an MR link, `merged` or `· note:`; `[/]` for unfinished work. After the edits run `~/.local/bin/diary-links ~/wiki/diary/$DAY.md`. Never add a line the user did not approve and never edit a line outside the block.

## Consolidate memory

Skip this step, and say so in one line, when `~/wiki/work/projects` does not exist or the day has no log entries below (the commit and the end of the run below still happen). It is the only place project `state.md` files change; during the day `/run-day` only appends logs and decisions.

`$DAY` was defined above (set it again in each command, since shell state may not carry over). Find which projects were touched. The scripts do this (`end-day touched` prints, one project name per line, the projects with a `## <day> <title>` log entry or a decision dated `<day>`; empty output means none):

```bash
DAY="$(case "$ARGUMENTS" in (yesterday) date -v-1d +%F ;; (20??-??-??) echo "$ARGUMENTS" ;; (*) date +%F ;; esac)"
~/.local/bin/end-day touched "$DAY"
```

For each project `<p>` it prints:

1. Read `~/wiki/work/projects/<p>/state.md`, the day's log entries (`~/.local/bin/end-day entries "$DAY" <p>`), the decisions dated that day (`rg -l "^date: $DAY" ~/wiki/work/projects/<p>/decisions`), and the `<p>:` lines under `notes:` in `~/.local/state/run-day/$DAY.md` if it exists (the `state_change` lines `/run-day` collected).
2. Rewrite `state.md` in full from the old state plus those: current focus, open threads (drop what finished, add what started), links to existing notes. Keep the file's frontmatter and headings, set its `date` to `$DAY`, and keep it at **60 lines or fewer** (`wc -l` it). It is a snapshot, not a history: history lives in the log.
3. If the project's one-line focus changed, update its line in the `## Long-term memory (projects)` section of `~/wiki/index.md` (the existing vault index; edit only that section).

## Reflect on friction

Read the prepared summary only; do not mine, classify, launch work or wait for the worker:

```bash
DAY="$(case "$ARGUMENTS" in (yesterday) date -v-1d +%F ;; (20??-??-??) echo "$ARGUMENTS" ;; (*) date +%F ;; esac)"
S="$(~/.local/bin/friction-live summary "$DAY")"
[ -z "$S" ] || printf '%s\n' "$S" | ~/.local/bin/end-day friction "$DAY"
```

If the summary is missing, empty or unavailable, say `friction: no prepared summary` in one line and continue. Only end-day writes the diary block.

## Check the system

Run `~/.local/bin/system-check --record`; it prints JSON with the findings that are new since its last recorded run, and records them as seen (without `--record` it only looks, so a run by hand leaves them for this step). For each `new` item, fix the page it names (`~/wiki/work/system/` or `~/wiki/tools/`), or ask me before moving a stray script into dotfiles or before adding a line to `known.txt`. An id containing `:failed` means a check itself is broken: report it as "check broken: <detail>" and do not edit a page for it. An `install` finding has no page to fix: list it under the **System** line and ask once, for all of them together, whether to add each to the Brewfile (or `pi/settings.json`, or `install.sh` for a Claude plugin or marketplace), uninstall it, or acknowledge it with an `install <glob>` line in `known.txt` (with a `# reason`); then do what I answer. Commit page fixes with `~/.local/bin/wiki-commit --by claude -m "<msg>" -- <paths>`; if it exits 2 only because there is no wiki, carry on. List what changed under a **System** line in the closing message to me, never in the diary report.

## Index, commit and end the run

This always runs, even when the memory step was skipped: the report and the diary edits still get committed. Set `DAY` again here (new shell):

```bash
DAY="$(case "$ARGUMENTS" in (yesterday) date -v-1d +%F ;; (20??-??-??) echo "$ARGUMENTS" ;; (*) date +%F ;; esac)"
qmd update && qmd embed
git -C ~/wiki add -A -- diary work index.md tools ':(exclude)work/friction'
git -C ~/wiki diff --cached --quiet || git -C ~/wiki commit -m "wiki: $DAY day"
~/.local/bin/wiki-sync
```

If `qmd` fails, say so in one line and still commit. `wiki-sync` pushes the day (and anything
else changed) to the VPS; if it fails, show its one-line error and point at `wiki-sync status`.
Never touch `*.pdf` or `*.kdbx`.

Finally end the run:

```bash
~/.local/bin/end-day end-run $ARGUMENTS
```

It moves `~/.local/state/run-day/$DAY.md` into `~/.local/state/run-day/done/` only when the obligation store passes strict validation, and is a no-op when the state file is missing; invalid records exit nonzero and leave the state in place. That switches off the SessionStart hook, the plan panel and the watcher.

## Land the coach's fixes

The last step that changes anything, after the report is saved and the day committed. It lands the fixes the coach built in the background today (each one the user said yes to in /start-day). Landing can re-run a fix's test suites for minutes, so it runs detached and this call returns at once:

```bash
~/.local/bin/coach-fix land --detach
```

It prints one line: "landing in the background; log: <path>", "a land is already running", or "a day session is running; landing waits" (leave it: never add `--force-check` here). Put that line under a **Coach** line in the closing message to me, never in the diary report. Do not wait for the land or read its log: it writes each result to the ledger, `wiki-sync`'s next run commits it, and tomorrow's /start-day reports what landed or why it failed.

## Offer the laptop watch

Do not start it: the laptop watch is the user's to run by hand, so nothing happens on the review Mac
unless they decide to. After the coach's land, put these two lines under a **Laptop watch** line in the
closing message to me, never in the diary report, and run nothing:

```bash
~/.local/bin/laptop-watch start --every 3600 --until 03:00 --next-day \
  --slots "17:00,18:00,19:00,20:00,21:00,22:00,23:00,00:00,01:00,02:00"
```

Say in one short line what it would do (hourly `/watch-mrs` on the laptop from 17:00 to 02:00,
stopping at 03:00, inside Qwen's night discount), so I can copy the command and start it when I want
it. To end a watch early and bring its results here, I run `laptop-watch finish`; otherwise tomorrow's
/start-day does it.

## Offer reviews

Do not run these; ask whether to:

```bash
d=$(date +%-d); w=$(date +%u)
[ "$w" = 5 ] && echo "offer: /daily:review week"
if { [ "$d" -eq 1 ] && [ "$w" -le 5 ]; } || { [ "$w" -eq 1 ] && [ "$d" -le 3 ]; }; then echo "offer: /daily:review month"; fi
```

Friday offers `/daily:review week`; the first workday of a month offers `/daily:review month`. Print nothing if neither line appears. End with the diary path, the projects consolidated, and the commit, then print the Standup paragraph once more (the `**Standup**` line and the paragraph, nothing else) as the very last thing, so I can copy it.

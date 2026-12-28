# Handoff playbook

Only when the user explicitly asks to work this item themselves; never on your own initiative.
Run in the main session, including after `/start-day` and before `/run-day`. Do not dispatch an
agent or ask for confirmation. The write rules of `/run-day` hold: never write to `~/wiki` beyond
the item's diary line and the `day-agent` note, and never edit the worktree's files.

## 1. Find the item

Use the explicit first argument as the key; never guess from injected context or examples. If
missing or there are extra arguments, stop with the adapter's usage. `<KEY>` is the argument in
uppercase (`ECFX-18169`); a bare number (`18169`) is `ECFX-` plus the number. `<key>` is the
lowercase form used in run state.

Read today's complete diary plan block and `~/.local/state/run-day/$T.md` (`T` is `date +%F`). If
there is no regular state, read and reuse `~/.local/state/run-day/$T.pre-run.md` as provisional
state, including its external rows. This prevents a handoff from starting day status, keepwarm
or watchers. Never start a watcher, seed a cursor or claim day ownership here.

A matching run-state row is eligible; otherwise require exactly one matching open top-level
ticket line (`[ ]`, `[/]`, `[!]`), matching the whole key case-insensitively. If absent or
ambiguous, say so and stop without writes. If the row already has `owner=external:<KEY>`, say it
is already handed off, repeat step 7 and change nothing.

## 2. Defer while work is outstanding

Never stop a running worker for a transfer. For either `agent=` or `round=` with an id other than
`-`, defer while the worker is running, its status is unknown, or its work is unreconciled.
Collect read-only progress as in step 3 from an existing valid worktree if available. Tell the
user the hand-off is deferred until normal run-day reconciliation has processed the report and
cleared the id. Return without writes, including no worktree creation, hand-off note, ownership
change, decision withdrawal or diary edits. Once the work is reconciled, proceed on retry.

## 3. Resolve the worktree and collect progress

Use the existing row's valid worktree first, otherwise reuse a unique existing
`~/projects/worktrees/<repo>/<KEY>` worktree. Otherwise determine one repo from the optional repo
argument, the item's MR/agent-file evidence or explicit plan evidence. If conflicting or unknown,
stop and request an explicit repo using the adapter's invocation; never guess. Validate the repo
is a local clone and the selected worktree belongs to it; never overwrite an existing worktree.
For an existing MR use its source branch; otherwise use the key branch. Create only if absent
with `WT_TICKET_MOVE=0 wt add <repo> <KEY> [branch]` (no Jira status change); stop on failure.

Collect progress from the resolved worktree, not from the agent. Do not wait or invent facts.
Use its absolute path for `$W` in these examples:

```bash
git -C "$W" branch --show-current
git -C "$W" log --oneline @{upstream}..HEAD 2>/dev/null || git -C "$W" log --oneline -10
git -C "$W" diff --stat
git -C "$W" status --short
```

## 4. Write the hand-off note

Write `~/.local/state/run-day/handoff/<KEY>.md` (`mkdir -p` the directory) in this shape:

```markdown
# Hand-off: <KEY> — <one-line summary>
Handed off: <ISO timestamp>
Repo: <repo>
Worktree: <path>
Branch: <branch>
MR: <url or none>

## Original brief
<filled brief-<key>.md from the dispatch scratchpad, verbatim; otherwise the plan line and Jira summary (jira-issue <KEY>)>

## Progress so far
<commits, diff --stat, dirty files from the collected git output; plus the agent's last report if this session received one>

## Open questions
<what the agent's last report said it could not decide, or "none recorded">
```

`<repo>` is the name from the worktree's git remote, or, with no remote, the `<repo>` in the
worktree path `.../worktrees/<repo>/<KEY>`. Never write in the note that Duplo Cloud checks or
changes go through the main or owner session's tools or cards: the side session runs them itself
with the user's permission after the hand-off.

## 5. Update run state and withdraw decisions

If there is no row, insert one before `notes:`:

```text
- <key> | class=auto | agent=- | round=- | worktree=<absolute path> | mr=- | retries=0 | needs_you=no | owner=external:<KEY>
```

Use known MR refs for `mr=`. If creating provisional state, write `# run-day <T>`,
`max_agents: 5`, `priority: -`, `triage=needed`, the row and `notes:`. If regular state exists,
append only the row, preserving all other state; never add the triage marker. For an existing
row, set `agent=-`, `needs_you=no`, `owner=external:<KEY>` and the resolved `worktree` (including
when it was `worktree=-`); leave all other fields. Step 2 requires any review round to have
been reconciled (`round=-`) before this update.

Withdraw the item's open decisions; the side session files its own cards from here on:

```bash
for id in $(decide list --json | jq -r --arg k "<KEY>" '.[] | select(.key == $k) | .id'); do
  decide withdraw "$id" handed off && decide close "$id"
done
```

## 6. Mark the diary

Set the item's line to `[/]` and run `day-agent note <key> with-you "<KEY>"` (`<key>` is the
line's `<!-- pN -->` id when it has one, else the lowercase ticket key). The MR link is already
in the agent file; the plan line keeps only its marker and its few words. Edit only that line.
Old format (no `~/wiki/diary/.agent/<date>.md`): put ` · with you: <KEY>` first in the line's
evidence, keeping any MR evidence after it, for example
`- [/] ecfx-18169 fix the 3 majors · with you: ECFX-18169 · draft MR dashboard!2231  [↗][dashboard!2231]`;
keep its trailing refs last, then run the adapter's `diary-links` command on today's diary.

## 7. Give the user the pickup instructions

Tell the user the note is ready and give them the absolute worktree path and the adapter's
pickup instructions, substituting the literal key and the path from run state (a leading `~`
becomes `$HOME`). Include the adapter's report-back instructions for when they stop. Do not
run the commands, open a tmux window, or start pickup yourself — opening the harness and picking
its model is the user's step.

---
description: Hand one in-flight item to a side session — write the hand-off note, mark the run state external, tell the user how to pick it up. Only when the user explicitly asks to work this item themselves; never on your own initiative.
argument-hint: <KEY> [repo]
---

# /handoff <KEY> [repo]

Arguments: $ARGUMENTS

Use the explicit first argument as the requested key; never guess it from injected context or examples. If it is empty or there are extra arguments, stop and give the usage `/handoff <KEY> [repo]`. Normalize an uppercase or lowercase `ECFX-<number>` key as the lowercase key used by run state, or a bare number as `ecfx-<number>`.

Move an item out of this day's session so a side session can finish it, without losing context.
Run it in the main session, including after `/start-day` and before `/run-day`. Writes the hand-off note, the run state and
the diary — asks nothing. Never write `~/wiki` beyond the item's diary line and the `day-agent` note, and never touch the
worktree's files.

Only when the user explicitly asks to work this item themselves; never on your own initiative.

`<KEY>` is the argument in uppercase (`ECFX-18169`); a bare number (`18169`) is `ECFX-` plus the number, `<key>` the lowercase form the run state uses.

Read today's complete diary plan block and run state. A matching existing run-state line remains eligible as before; otherwise require exactly one matching open top-level ticket line (`[ ]`, `[/]`, `[!]`) in the plan block, matching the whole key case-insensitively. If absent or ambiguous, say so and stop without writes. If the line already has `owner=external:<KEY>`, say it is already handed off, do step 6 again and change nothing.

If there is no run state, use `~/.local/state/run-day/$(date +%F).pre-run.md` as a provisional run state: read it first and reuse its external rows. This separate file prevents a handoff from starting day status, keepwarm or watchers. If the regular state exists, use it instead. Never start a watcher, seed a cursor or claim day ownership here.

Resolve the worktree: use the existing line's valid worktree first, otherwise reuse a unique existing `~/projects/worktrees/<repo>/<KEY>` worktree. Otherwise determine one repo from the optional repo argument, the item's MR/agent-file evidence or explicit plan evidence. If conflicting or unknown, stop clearly needing `/handoff <KEY> <repo>`; never guess. Validate the repo is a local clone and the selected worktree belongs to it; never overwrite an existing worktree. For an existing MR use its source branch; otherwise use the key branch. Create only if absent with `WT_TICKET_MOVE=0 wt add <repo> <KEY> [branch]` (no Jira status change); stop on failure.

In step 4, after the note is written, if the selected state has no row, insert one before `notes:` with `- <key> | class=auto | agent=- | round=- | worktree=<absolute path> | mr=- | retries=0 | needs_you=no | owner=external:<KEY>` (use known MR refs for `mr=`). If creating provisional state, write `# run-day <T>`, `max_agents: 5`, `priority: -`, `triage=needed`, the row and `notes:`. If regular state exists, append only the row, preserving all other state; never add the triage marker. For a row with `worktree=-`, set it to the resolved path. Do not dispatch an agent.

1. Collect progress from the resolved worktree, not from the agent, and do not wait for the
   agent — one command per call, no invented facts:

```bash
W=<worktree>
git -C "$W" branch --show-current
git -C "$W" log --oneline @{upstream}..HEAD 2>/dev/null || git -C "$W" log --oneline -10
git -C "$W" diff --stat
git -C "$W" status --short
```

2. Never stop a running worker for a transfer. If the line has an agent id (`agent=` not `-`) and
   that subagent is still running, the transfer is deferred until the work is reconciled (its report
   processed and the id cleared): collect the progress below, tell the user the hand-off is deferred
   for that reason, and stop without writes. If it already finished, proceed.

3. Write `~/.local/state/run-day/handoff/<KEY>.md` (`mkdir -p` the directory), exactly this shape:

```markdown
# Hand-off: <KEY> — <one-line summary>
Handed off: <ISO timestamp>
Repo: <repo>
Worktree: <path>
Branch: <branch>
MR: <url or none>

## Original brief
<the filled brief from ~/.local/state/run-day/scratch/brief-<key>.md, verbatim; if it is gone, the plan line and the ticket summary>

## Progress so far
<what the collected git output actually shows: commits, diff --stat, dirty files; plus the agent's last report if this session received one>

## Open questions
<what the agent's last report said it could not decide, or "none recorded">
```

   `<repo>` is the name from the worktree's git remote, or, with no remote, the `<repo>` in the
   worktree path `.../worktrees/<repo>/<KEY>`.

   Never write in the note that Duplo Cloud checks or changes go through the main or owner
   session's tools or cards: the side session runs them itself with the user's permission after
   the hand-off.

4. Create or append the run-state row as above if missing; otherwise update the line for `<key>`:
   `agent=-`, `needs_you=no`, `owner=external:<KEY>` and the resolved `worktree`. Leave every other
   field (`class`, `mr`, `retries`, ...). An existing running `round=` id defers the transfer the
   same way (step 2); never stop it for the transfer.

   Withdraw the item's open decisions; the side session files its own cards from here on:

   ```bash
   for id in $(decide list --json | jq -r --arg k "<KEY>" '.[] | select(.key == $k) | .id'); do
     decide withdraw "$id" handed off && decide close "$id"
   done
   ```
5. Diary: set the item to `[/]` and run `day-agent note <key> with-you "<KEY>"` (`<key>` is the
   line's `<!-- pN -->` id when it has one, else the lowercase ticket key). The MR link is already
   in the agent file; the plan line keeps only its marker and its few words. Edit only that line.
   Old format (no `~/wiki/diary/.agent/<date>.md`): put ` · with you: <KEY>` first in the line's
   evidence, keeping any MR evidence after it, for example
   `- [/] ecfx-18169 fix the 3 majors · with you: ECFX-18169 · draft MR dashboard!2231  [↗][dashboard!2231]`;
   keep its trailing refs last, then run `~/.local/bin/diary-links ~/wiki/diary/$(date +%F).md`.

6. Do not open the session yourself. Tell the user the hand-off note is ready and give them the
   absolute worktree path and both pickup commands, so they choose the harness and model:

```bash
cd <worktree>
pi -n <KEY> "/pickup <KEY>"                # pi
claude -n <KEY> "/daily:pickup <KEY>"      # Claude Code
```

   Use the literal key and the absolute worktree path from the run-state line (a leading `~` becomes `$HOME`).
   Tell them to run `/report-back done` (or `handback`) in that session when they stop; in
   Claude Code the namespaced `/daily:report-back done`. Do not run either command, open a tmux
   window, or start pickup yourself — opening the harness and picking its model is the user's
   step.

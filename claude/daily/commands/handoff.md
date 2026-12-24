---
description: For the /run-day session — hand a tracked ticket over to a session the user drives ("hand off 18384", "I'll take ECFX-18384 myself"); leaves the worktree and pickup command for the user to open with the model they choose. Only when the user explicitly asks to work this item themselves; never on your own initiative.
argument-hint: KEY [repo]
allowed-tools: Bash(diary-links:*), Bash(day-agent:*), Bash(git -C:*), Bash(mkdir:*), Bash(date:*), Bash(ls:*), Bash(wt:*), Bash(jira-issue:*), Bash(decide:*), Bash(jq:*), Read, Edit, Write, TaskStop
---

# Hand off a ticket

Arguments: $ARGUMENTS

Run this in the main session, including after `/start-day` and before `/run-day`. It moves one ticket from a background agent to a Claude session you drive yourself. The write rules of `/run-day` hold: here you edit only the diary plan block, the run-state file, the hand-off note and (through `day-agent`) the agent file. Never write to `~/wiki` beyond the diary line and the `day-agent` note, and never touch the worktree's files.

Only when the user explicitly asks to work this item themselves; never on your own initiative.

Paths (`T` is `date +%F`): run state `~/.local/state/run-day/$T.md`, note `~/.local/state/run-day/handoff/<KEY>.md`. `<KEY>` is the argument in uppercase (`ECFX-18169`); a bare number (`18169`) is `ECFX-` plus the number, `<key>` the lowercase form used in the run state.

1. Check the explicit arguments: `/daily:handoff <KEY> [repo]`; stop with usage if the key is missing or there are extra arguments. Normalize the key as above. Read today's complete diary plan block and run state. A matching existing run-state line remains eligible as before; otherwise require exactly one matching open top-level ticket line (`[ ]`, `[/]`, `[!]`) in the plan block, matching the whole key case-insensitively. If absent or ambiguous, say so and stop without writes. If the line already says `owner=external:<KEY>`, say it is already handed off, do step 7 again, and stop without changing anything.

   If there is no run state, use `~/.local/state/run-day/$T.pre-run.md` as a provisional run state: read it first and reuse its external rows. This separate file prevents a handoff from starting day status, keepwarm or watchers. If the regular state exists, use it instead. Never start a watcher, seed a cursor or claim day ownership here.

   Resolve the worktree: use the existing line's valid worktree first, otherwise reuse a unique existing `~/projects/worktrees/<repo>/<KEY>` worktree. Otherwise determine one repo from the optional repo argument, the item's MR/agent-file evidence or explicit plan evidence. If conflicting or unknown, stop clearly needing `/daily:handoff <KEY> <repo>`; never guess. Validate the repo is a local clone and the selected worktree belongs to it; never overwrite an existing worktree. For an existing MR use its source branch; otherwise use the key branch. Create only if absent with `WT_TICKET_MOVE=0 wt add <repo> <KEY> [branch]` (no Jira status change); stop on failure.

   In step 5, after the note is written, if the selected state has no row, insert one before `notes:` with `- <key> | class=auto | agent=- | round=- | worktree=<absolute path> | mr=- | retries=0 | needs_you=no | owner=external:<KEY>` (use known MR refs for `mr=`). If creating provisional state, write `# run-day <T>`, `max_agents: 5`, `priority: -`, `triage=needed`, the row and `notes:`. If regular state exists, append only the row, preserving all other state; never add the triage marker. For a row with `worktree=-`, set it to the resolved path. Do not dispatch an agent.
2. Collect the progress from the worktree, not from the agent, and do not wait for the agent:

```bash
W=<resolved worktree>
git -C "$W" branch --show-current
git -C "$W" log --oneline @{upstream}..HEAD 2>/dev/null || git -C "$W" log --oneline -10
git -C "$W" diff --stat
git -C "$W" status --short
```

3. If the line has an agent id (`agent=` not `-`) and the agent is still running, stop it with `TaskStop` (load it with ToolSearch first if it is deferred). The worktree is kept exactly as the agent left it. If the agent already finished, skip this step.
4. Write the hand-off note (create the directory). `<repo>` is the name from the git remote, or, with no remote, the `<repo>` in the worktree path `.../worktrees/<repo>/<KEY>`. Original brief: the scratchpad file `brief-<key>.md` from dispatch when it exists, otherwise the plan line plus the Jira summary (`jira-issue <KEY>`). Open questions: what the agent's last report in this session said it could not decide, or `none recorded`.

```
# Hand-off: <KEY> — <summary>
Handed off: <ISO time>
Repo: <repo>
Worktree: <path>
Branch: <branch>
MR: <url or none>

## Original brief
<brief>

## Progress so far
<log, diff --stat, status, the agent's last report if this session received one>

## Open questions
<questions or "none recorded">
```

   Never write in the note that Duplo Cloud checks or changes go through the main or owner
   session's tools or cards: the side session runs them itself with the user's permission after
   the hand-off.

5. Run state: create or append the row as in step 1 if missing; otherwise set `agent=-`, `needs_you=no`, `owner=external:<KEY>` and the resolved `worktree` on the line; leave `class`, `mr`, `retries`. For an existing `round=` id, stop a running review-round agent too and clear `round=-` before marking external.
   Withdraw the item's open decisions; the side session files its own cards from here on:

   ```bash
   for id in $(decide list --json | jq -r --arg k "<KEY>" '.[] | select(.key == $k) | .id'); do
     decide withdraw "$id" handed off && decide close "$id"
   done
   ```
6. Diary: set the item's line to `[/]` and run `day-agent note <key> with-you "<KEY>"` (`<key>` is the line's `<!-- pN -->` id when it has one, else the lowercase ticket key). The MR link is already in the agent file; the plan line keeps only its marker and its few words. Edit only that line. Old format (no `~/wiki/diary/.agent/<date>.md`): put `· with you: <KEY>` first in the line's evidence, keeping any MR evidence after it (for example `- [/] ecfx-18169 fix the 3 majors · with you: ECFX-18169 · draft MR dashboard!2231  [↗][dashboard!2231]`), keep its trailing refs last, then run `diary-links ~/wiki/diary/$(date +%F).md`.
7. Do not open the session yourself. Tell the user the hand-off note is ready and give them the absolute worktree path and the pickup command, so they choose the model:

```bash
cd <worktree>
claude -n <KEY> "/daily:pickup <KEY>"
```

   Use the literal key and the absolute worktree path from the run-state line (a leading `~` becomes `$HOME`). Tell them to run `/daily:report-back done` (or `handback`) in that session when they stop. Do not run the command, open a tmux window, or start pickup yourself — opening the harness and picking its model is the user's step.

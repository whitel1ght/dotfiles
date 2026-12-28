---
description: For the /run-day session — hand a tracked ticket over to a session the user drives ("hand off 18384", "I'll take ECFX-18384 myself"); leaves the worktree and pickup command for the user to open with the model they choose. Only when the user explicitly asks to work this item themselves; never on your own initiative.
argument-hint: KEY [repo]
allowed-tools: Bash(diary-links:*), Bash(day-agent:*), Bash(git -C:*), Bash(mkdir:*), Bash(date:*), Bash(ls:*), Bash(wt:*), Bash(jira-issue:*), Bash(decide:*), Bash(jq:*), Read, Edit, Write
---

# Hand off a ticket

Arguments: $ARGUMENTS

Read the entire shared playbook at `${CLAUDE_PLUGIN_ROOT}/templates/playbooks/handoff.md`
(`../templates/playbooks/handoff.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Usage: `/daily:handoff <KEY> [repo]`. Look for the dispatch brief in the session scratchpad.
- Old diary format: `diary-links ~/wiki/diary/$(date +%F).md`.
- Give the user this pickup command and tell them to run `/daily:report-back done` (or `handback`) in that session when they stop:

  ```bash
  cd <worktree>
  claude -n <KEY> "/daily:pickup <KEY>"
  ```

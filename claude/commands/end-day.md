---
description: Standup report of the day's work across commits, MRs, Jira and all Claude sessions, filed in the diary, then folded into the project memory in ~/wiki
argument-hint: [yesterday | YYYY-MM-DD]
model: sonnet
allowed-tools: Bash(~/.local/bin/sync-tickets:*), Bash(~/projects/dotfiles/claude/daily/skills/jira-write/scripts/jira-write:*), Bash(~/.local/bin/obligation:*), Bash(~/.local/bin/end-day:*), Bash(~/.local/bin/harvest-log:*), Bash(~/.local/bin/diary-links:*), Bash(~/.local/bin/day-agent:*), Bash(DAY_AGENT_DATE=* ~/.local/bin/day-agent:*), Bash(~/.local/bin/friction-live:*), Bash(~/.local/bin/coach-fix:*), Agent, Bash(qmd:*), Bash(git -C ~/wiki:*), Bash(date:*), Bash(awk:*), Bash(rg:*), Bash(sort:*), Bash(tr:*), Bash(ls:*), Bash(mv:*), Bash(mkdir:*), Bash(fd:*), Bash(grep:*), Bash(glab api:*), Bash(jq:*), Bash(printf:*), Bash(cat:*), Bash(wc:*), Bash([:*), Bash(test:*), Bash(git -C * diff:*), Bash(wt add:*), mcp__epictime__list_time_entries, mcp__epictime__log_time, mcp__epictime__update_time_entry, mcp__epictime__list_projects, mcp__epictime__list_tasks, ToolSearch, Read, Edit, Write
disable-model-invocation: true
---

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/end-day.md`
(`../daily/templates/playbooks/end-day.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Collect as shown: the digest includes Claude sessions (my prompts and each session's last reply).
- Inbox: this is a user-level command, so `CLAUDE_PLUGIN_ROOT` is not set. Find section 7
  (Inbox) with `fd -g run-day.md ~/.claude/plugins/cache` (the glob
  `~/.claude/plugins/cache/*/daily/*/commands/run-day.md`). If the plugin is not installed,
  read `~/projects/dotfiles/claude/daily/commands/run-day.md` in the main checkout instead.
- Check the system: use `claude` as `<wiki-author>`.
- Ending the run switches off the SessionStart hook, the plan panel and the watcher.
- Use `/daily:review` as `<review-command>`: offer `/daily:review week` or `/daily:review month`.

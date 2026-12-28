---
name: jira-write
description: Move a Jira ticket to a status or add a comment on it (ecfxdev.atlassian.net), always after the user confirms the exact change. Use when a plan item needs a Jira transition ("move ECFX-123 to Ready for QA") or a Jira comment, for example a review-round one-liner with a new head SHA.
allowed-tools: Bash(*/jira-write --dry-run:*)
---

# jira-write

Read the entire canonical skill at `~/projects/dotfiles/pi/skills/jira-write/SKILL.md` (absolute
path from `$HOME`) before taking any workflow action. Follow it with these Claude settings:

- In each Bash call replace `"$J"` in the examples with the literal unquoted path
  `${CLAUDE_PLUGIN_ROOT}/skills/jira-write/scripts/jira-write` so the permission rule matches.
  Only the `--dry-run` form is pre-approved; a real write always prompts.
- Use the session scratchpad for comment and Resolution Summary files.

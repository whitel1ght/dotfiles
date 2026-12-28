---
name: jira-write
description: Move a Jira ticket to a status or add a comment on it (ecfxdev.atlassian.net), always after the user confirms the exact change. Use when a plan item needs a Jira transition ("move ECFX-123 to Ready for QA") or a Jira comment, for example a review-round one-liner with a new head SHA.
---

# jira-write

Two writes, both over `~/bin/jira-api` (it reads the Jira token from `~/.secrets` itself). Jira writes are visible to other people, so **you never run one without the user's yes in this conversation for exactly that change**. Exception: the automatic forward moves of decision 0017 (`~/wiki/work/system/decisions/0017-ticket-statuses-move-with-the-work.md`) — run-day's merged event and end-day's sync step move the user's own merged tickets to Ready for QA without a card, drafting a Bug's Resolution Summary from the merged MR in the house style below (decision 0021, `~/wiki/work/system/decisions/0021-merged-bug-drafts-its-resolution-summary.md`). Always run the `--dry-run` form first and show its output.

The script lives in Claude Code's `daily` plugin. In pi, use it in place as shown below; in Claude Code, use the path and shell rules from the plugin skill adapter:

```bash
J=~/projects/dotfiles/claude/daily/skills/jira-write/scripts/jira-write
```

Set `J` again in every bash call.

## Transition

When an MR merges, the ticket goes In MR → **Ready for QA** (transition "Code review completed"), not In QA or Done; it stays In MR while a follow-up MR or a manual check is still open (`~/wiki/work/projects/ecfx/decisions/0005-merged-tickets-go-to-ready-for-qa.md`).

1. `"$J" --dry-run transition ECFX-123 "Ready for QA"` resolves the status name to a transition id (case-insensitive) and prints what it would do. Exit 3 lists the statuses reachable from the ticket's current status: show them and ask which one.
2. Show the user the dry-run line and ask for confirmation.
3. On yes: `"$J" transition ECFX-123 "Ready for QA"`.

A transition can be named by its name or by its target status ("Ready for QA" finds "Code review completed"); both match case-insensitively.

### Bug to Ready for QA or In QA

Jira refuses a Bug there without a Resolution Summary, and `jira-write` exits 4 before sending when it is missing. Always draft the summary in the house style: one or two plain-language sentences for CS and customers, "Fixed <area> to <what now happens>, so <symptom> no longer <happens>. MR !NNNN." No class or method names; add "deployed to dev01" only when verified. Write it to a file (blank line starts a new paragraph), pass it with `--resolution-summary <file>` in both the dry run and the real call, and show the summary with the dry-run line in the same confirmation.

## Comment

1. Write the comment text to a file under `~/.local/state/run-day/scratch/` (or `/tmp`). Plain text; a blank line starts a new paragraph.
2. `"$J" --dry-run comment ECFX-123 <file>` and show the user the text that would be posted.
3. On yes: `"$J" comment ECFX-123 <file>`.

An exit code other than 0 means nothing was written (exit 1: Jira refused, its message is on stderr).

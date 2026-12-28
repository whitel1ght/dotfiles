---
description: Hand one in-flight item to a side session — write the hand-off note, mark the run state external, tell the user how to pick it up. Only when the user explicitly asks to work this item themselves; never on your own initiative.
argument-hint: <KEY> [repo]
---

# /handoff <KEY> [repo]

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/handoff.md`
(`../../claude/daily/templates/playbooks/handoff.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- Usage: `/handoff <KEY> [repo]`. Dispatch scratchpad: `~/.local/state/run-day/scratch/`.
- Collect git progress one command per call. Old diary format: `~/.local/bin/diary-links ~/wiki/diary/$(date +%F).md`.
- Give the user both pickup commands so they choose the harness. Tell them to run `/report-back done`
  (Claude Code: `/daily:report-back done`) or `handback` in that session when they stop.

  ```bash
  cd <worktree>
  pi -n <KEY> "/pickup <KEY>"                # pi
  claude -n <KEY> "/daily:pickup <KEY>"      # Claude Code
  ```

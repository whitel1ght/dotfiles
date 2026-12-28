---
description: Dedicated session for the friction backlog — classify entries that lack a proposal, queue every proposed fix through coach-fix, hold safety items for a decisions-card yes, land after the day and write the report
---

# /friction-session

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/friction-session.md`
(`../../claude/daily/templates/playbooks/friction-session.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- Follow `/orchestrate`'s rules (`~/projects/dotfiles/pi/prompts/orchestrate.md`) for briefs and checking results,
  and `~/projects/dotfiles/pi/model-selection.md` for the model; subagent models come from the
  live selected-and-available list, as `/fix-friction --auto` already does.
- In step 4, export `COACH_HARNESS` to match the launch harness (`claude` or `pi`); in step 6, use `pi` as `<report-author>`.

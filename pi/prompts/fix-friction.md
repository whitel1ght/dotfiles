---
description: Turn a proposed friction-ledger entry into a tested fix on a branch, stop for your test, and fast-forward it into local main on your approval (or, with --auto, build it unattended for coach-fix to land; with --revise, answer your questions on the card unattended)
argument-hint: <F-NNN> [--auto|--revise]
---

# /fix-friction <F-NNN>

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/fix-friction.md`
(`../../claude/daily/templates/playbooks/fix-friction.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- A subagent writes the fix. Follow `/orchestrate` (`~/projects/dotfiles/pi/prompts/orchestrate.md`) for models, briefs and checking results, and `~/projects/dotfiles/pi/model-selection.md` for the model. Use `pi` as `<wiki-author>`.
- Launch the implementer with `subagent({ role: "worker", model, task, cwd: "<W>", label: "$F", max_minutes: 90 })`. Use a capable coding model, explicitly an exact `provider/id` from the live list. Pass the self-contained brief as `task`: the child starts empty.
- In interactive step 3, end the turn after dispatch. On the `[pi-sub]` wake-up, `read` the result before checking it. Include the earlier result path in a fresh child's failure brief.
- Headless commands: `/fix-friction F-NNN --auto` and `/fix-friction F-NNN --revise` (`pi -p`, no window).
- For auto review use `subagent({ role: "reviewer", model, task, cwd: "<W>", label: "$F-review" })`, with `model` an exact `provider/id` from the live list that is not the implementer's and is at least as strong.

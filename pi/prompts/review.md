---
description: Write a weekly, monthly, quarterly or yearly review of past work into ~/wiki/work/reviews
argument-hint: "week|month|quarter|year [period, e.g. 2026-W40, 2026-09, 2026-Q3, 2025]"
---

# Review

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/review.md`
(`../../claude/daily/templates/playbooks/review.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- Scripts (read-only use): `S=~/projects/dotfiles/claude/daily/scripts`. Scratchpad: `R=~/.local/state/review/<requested id>` (`mkdir -p` it). Set both again in every bash call: shell state does not carry over. Use that scratchpad for `<scratchpad>`.
- In step 3 launch one `subagent({ role: "worker", model: <chosen>, cwd: "$R", label: "review-<id>", task: <the brief, filled in> })`. Use `worker` so it can write its result file. Pick a mid-tier writer, not the cheapest, from the live `<subagent_models>` list (see `~/.pi/agent/model-selection.md`). Then end the turn; on the `[pi-sub]` wake-up do the pre-assembly work and assemble. Generate periods one at a time: a month needs its weeks written first.
- During assembly, fix a failed check yourself or re-launch with the failure named.

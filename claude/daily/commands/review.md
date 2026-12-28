---
description: Write a weekly, monthly, quarterly or yearly review of past work into ~/wiki/work/reviews
argument-hint: week|month|quarter|year [period, e.g. 2026-W40, 2026-09, 2026-Q3, 2025]
disable-model-invocation: true
---

# Review

Arguments: $ARGUMENTS

Read the entire shared playbook at `${CLAUDE_PLUGIN_ROOT}/templates/playbooks/review.md`
(`../templates/playbooks/review.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Set `S="${CLAUDE_PLUGIN_ROOT}/scripts"` in each Bash call that uses the scripts. Use the session scratchpad for `<scratchpad>`.
- Spawn a `sonnet` subagent (foreground) with the filled-in brief in step 3.

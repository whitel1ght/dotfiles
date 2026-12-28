---
description: Turn a proposed friction-ledger entry into a tested fix on a branch, stop for your test, and fast-forward it into local main on your approval (or, with --auto, build it unattended for coach-fix to land; with --revise, answer your questions on the card unattended)
argument-hint: <F-NNN> [--auto|--revise]
disable-model-invocation: true
---

# Fix a friction entry

Arguments: $ARGUMENTS

Read the entire shared playbook at `${CLAUDE_PLUGIN_ROOT}/templates/playbooks/fix-friction.md`
(`../templates/playbooks/fix-friction.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Follow `/orchestrate`'s rules (`~/.claude/commands/orchestrate.md`) for models, briefs and checking results. Use `claude` as `<wiki-author>`.
- Dispatch the implementer (interactive and auto) with `Agent`, explicit `model: "sonnet"`, cwd `$W`. For auto review, use `Agent`, `model: "opus"`, read-only.
- Headless commands: `/daily:fix-friction F-NNN --auto` and `/daily:fix-friction F-NNN --revise` (`claude -p --permission-prompts none`, no window).
- In auto mode, anything that would ask for permission is denied: take a denial as a reason to `fail`, never work around it. Dispatch every agent in the foreground (`run_in_background: false`).
- In revise mode the scratch folder named in step 3 is the one this unattended job may write without asking.

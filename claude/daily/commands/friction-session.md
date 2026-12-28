---
description: Dedicated session for the friction backlog — classify entries that lack a proposal, queue every proposed fix through coach-fix, hold safety items for a decisions-card yes, land after the day and write the report
disable-model-invocation: true
---

# Friction session

Invoked as `/daily:friction-session`.
Read the entire shared playbook at `${CLAUDE_PLUGIN_ROOT}/templates/playbooks/friction-session.md`
(`../templates/playbooks/friction-session.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Follow `/orchestrate`'s rules (`~/.claude/commands/orchestrate.md`) for briefs and checking results.
  The jobs run `/daily:fix-friction --auto` with its own model policy (implementer `model: "sonnet"`, reviewer `model: "opus"`);
  any subagent you dispatch yourself names its model explicitly.
- In step 4, use `COACH_HARNESS=claude`; in step 6, use `claude` as `<report-author>`.
- In step 5, `ask_user` is deferred: load it with `ToolSearch` `select:mcp__decisions__ask_user,mcp__decisions__wait_for_answer`.

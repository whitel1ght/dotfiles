---
description: Plan the working day from overnight reviews, tickets, Slack, meetings and yesterday's leftovers, filed in the diary
argument-hint: "[--since 2026-09-24T15:00:00Z]"
---

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/start-day.md`
(`../../claude/daily/templates/playbooks/start-day.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- Slack: the Slack MCP server is registered as `slack` (tools `mcp__slack__<tool>`).
  Do not assume tool names: from a codemode script, discover the server's search,
  thread-read, channel-history, conversation-list and user-profile tools with
  `searchTools` / `describeNamespace("mcp__slack")`. Find my user ID from the tool
  descriptions or profile tools. Keep the mention search result in the script and
  print only what the plan needs.
- Calendar: only my epicmax events in Google Calendar. If a read-only Google Calendar
  tool is actually registered this session, list events from the primary calendar.
  Otherwise, or if it needs a sign-in, write "Google Calendar not connected".
- MR notes: use `subagent({ role: "researcher", model: <a model from the live
  <subagent_models> list that can read a diff>, label: "notes-<repo>-<iid>", max_minutes: 15,
  task: <that MR's notes and diff, with the one-line-per-note brief> })`. Distinguish notes
  with no finding, no question and no action asked of us from ones that need a reply.
- Monthly tool review: use `subagent({ role: "researcher", model: <a capable model from
  the live <subagent_models> list; web research and judgement, not bounded classification>,
  cwd: "~/projects/dotfiles", label: "tool-review", max_minutes: 45, task: <the brief> })`;
  the `[pi-sub]` wake-up comes later.

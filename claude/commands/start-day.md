---
description: Plan the working day from overnight reviews, tickets, Slack, meetings and yesterday's leftovers, filed in the diary
argument-hint: [--since 2026-09-24T15:00:00Z]
model: sonnet
allowed-tools: Bash(~/.local/bin/start-day:*), Bash(~/.local/bin/obligation:*), Bash(~/.local/bin/day-agent:*), Bash(day-agent:*), Bash(~/.local/bin/sync-tickets:*), Bash(~/.local/bin/clean-worktrees:*), Bash(~/.local/bin/friction-ledger:*), Bash(~/.local/bin/friction-cards:*), Bash(date:*), Bash(rg:*)
disable-model-invocation: true
---

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/start-day.md`
(`../daily/templates/playbooks/start-day.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Slack: use the claude.ai Slack connector (load deferred tools with `ToolSearch`),
  only `slack_search_public_and_private`, `slack_read_thread`, `slack_read_channel`,
  `slack_list_user_channels` and `slack_read_user_profile`. The tool description gives
  my user ID. In DM search use `channel_types: "im,mpim"`, `sort: "timestamp"`,
  `include_context: false`, `limit: 20` and default (detailed) format; filter out `[BOT]`.
  Follow `cursor` until "End of results". Each result names its channel ID, participants,
  author and `Message_ts`; pass the channel ID and `Message_ts` to `slack_read_thread`.
  For DM fallback list with `types: "im,mpim"` and read with `oldest` = window start.
  Keep mention search pages in the tool results.
- Calendars: ECFX meetings live in Outlook. Use the Microsoft 365 connector's
  `outlook_calendar_search` with query `*`, `order: oldest`; its times are in the
  mailbox's named time zone, so show them as local time. List my epicmax events with
  the Google Calendar connector's `list_events` on the primary calendar. If either
  needs a sign-in, name it as not connected at the end of the plan.
- MR notes and monthly tool review: use the general-purpose `Agent` tool, run in the
  background, with the corresponding brief. For the MR notes, distinguish notes with
  no finding, no question and no action asked of us from ones that need a reply.

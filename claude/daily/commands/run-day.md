---
description: Work today's plan with parallel ticket agents, tick the diary, and record decisions and project updates in ~/wiki
argument-hint: [--dry | resume]
disable-model-invocation: true
---

Arguments: $ARGUMENTS

Read the entire shared playbook at `${CLAUDE_PLUGIN_ROOT}/templates/playbooks/run-day.md`
(`../templates/playbooks/run-day.md` relative to this command) before taking any workflow action.
Follow it with these Claude settings:

- Run context: while today's run state exists the SessionStart hook, the status line and the
  watcher are active; `/day-plan` (or prefix+e in tmux) opens today's plan in nvim in a popup.
- Mod prompts name `/daily:run-day` in `[daily-idle]` and `[daily-plan]` sections 11 and
  `[daily-wake]` section 10, and `/daily:slack-check` in `[daily-slack]`: follow the section
  each names.
- Orchestration: `/orchestrate`'s rules live at `~/.claude/commands/orchestrate.md` (choosing
  models, writing briefs, checking results and escalating). This command invokes the day as
  `/daily:run-day`; side sessions use `/daily:pickup` and `/daily:report-back`; handoff runs the
  `daily:handoff` skill through the Skill tool (the item's key as argument); Slack check is
  `/daily:slack-check` (Skill tool, `daily:slack-check`).
- Brief templates: `${CLAUDE_PLUGIN_ROOT}/templates/ticket-brief.md`,
  `${CLAUDE_PLUGIN_ROOT}/templates/approach-brief.md`,
  `${CLAUDE_PLUGIN_ROOT}/templates/review-round-brief.md` and
  `${CLAUDE_PLUGIN_ROOT}/templates/review-brief.md`. Legacy instructions:
  `${CLAUDE_PLUGIN_ROOT}/templates/run-day-legacy.md`.
- Dispatch and models: spawn background subagents with the `Agent` tool
  (`run_in_background: true`, `model: "sonnet"`, a `description` naming the key, the repo's
  specialist `subagent_type` when one exists, and a prompt that points at the brief file). The
  approach investigator is a background read-only `sonnet` agent. A check failure retries with
  the next model tier (`sonnet` then `opus`), the failure quoted in the brief. Send an agent a
  note or continue it with `SendMessage`; if `SendMessage` errors, dispatch a fresh agent into the
  same worktree. A second failure calls `PushNotification` with the ticket key and the reason.
  The ship agent is a background `sonnet` agent that reads `~/.claude/commands/ship-mr.md` and
  follows it on that MR.
- Duplo Cloud: a Duplo Cloud or production card (any `kubectl`/`duploctl` call, SQL query, sign-in,
  script or index build, on dev01, staging01 or prod01) follows `CLAUDE.md`: its Context ends with
  the line for the user to type in this session after answering, e.g. `run pass 1 on prod01`, and
  names the session. Claude Code's auto mode usually denies that call after a deck answer and
  allows it after a typed message (D-531). After a yes, run it only when that line arrives. If a
  call is denied even then, stop, say so, and don't retry it another way. Before the first
  `kubectl --context prod01` call of a step, run `prod-kube-preflight`. Exit 3 means the Duplo
  sign-in expired and a card is filed: stop that step and report it blocked, don't call kubectl
  (it would hang on the login).
- Jira moves: use `${CLAUDE_PLUGIN_ROOT}/skills/jira-write/scripts/jira-write transition <KEY>
  "Ready for QA" --resolution-summary <file>` for the automatic merged-Bug move, and post the
  Jira one-liner through the `jira-write` skill.
- Resume variants: `resume updated` logs what changed with
  `git -C ~/projects/dotfiles log --oneline -3 -- claude/daily`. When the argument is
  `resume restarted`, the user asked for a restart with `day-restart` (or `/daily:restart-day`):
  the session was respawned, which reloads settings, CLAUDE.md, skills and MCP servers too, or,
  with `--in-place`, only resumed. Handle it like `resume updated`: before the Wake check say in
  one line that the day restarted and what changed in the setup today
  (`git -C ~/projects/dotfiles log --oneline --since=midnight -- claude bin | head -5`, or
  "nothing new"); background agents of a respawned session are gone, and the Wake check
  re-dispatches them into their worktrees; then Keep busy (section 11), following this text from
  now on.
- No mod (the status line stays empty): there is no watcher and no inbox listing. Start
  `/loop 5m` with the prompt `check the run-day inbox (section 7), then run changes-since --cursor
  run-day and handle each line it prints as an event`, and keep the rule above.

**Browser/UI verification before shipping.** A finished draft MR with browser-visible changes (dashboard/admin) is not ready for the ship step until the user's Chrome pass succeeds. Use the report's QA steps, or derive the URL, actions, expected result and states (happy path plus empty/loading/error/validation and layout; reset/undo where relevant). Load the Claude-in-Chrome tools with `ToolSearch`, open the branch's app, check every step and state, take a screenshot, and confirm console errors/warnings. If the tools do not load or the extension is not connected, stop and file a decision (section 9) with the steps still to verify and options `You reconnect Chrome and the agent retries` and `Hold <KEY>: leave it in draft, UI unverified`; never switch to Playwright or a terminal browser. On the hold option drop any `waiting=decision`, mark `[!]`, run `day-agent note <key> blocked "UI unverified: browser pass not run"` and set `needs_you=no`. A failed step is a failed check (item 4) with the observed result quoted. After any review-round fix that touches UI, run the same browser pass again before pushing (section 5).

## Claude wake mechanics (section 10)

1. Read the agents file. The mod rewrites it every 30 s while an `owner=main` item has `agent=` or `round=` set:

```bash
date -u +%FT%TZ
cat ~/.local/state/run-day/$(date +%F).agents 2>/dev/null || echo 'no agents file'
```

   Header `# agents <ISO time>`, then one row per agent: `<key> | ticket|round | <id> | <status> | quiet=<minutes|-> | <transcript|->`. The file is stale when it is missing or its header is more than 2 minutes older than the time printed first: then every id in an `agent=` or `round=` field of an `owner=main` run-state line counts as one row with status `unknown` (transcript `-`).
2. Per row:
   - `running`, `pending` or `waiting`: leave it. Never dispatch a second agent for that item.
   - `completed` or `idle`, and the id is still the item's `agent=` or `round=` (otherwise it was processed already: skip it): `agent-report <transcript>` prints its report. Process it exactly as section 3 ("When a ticket agent reports") for a `ticket` row (a `stage=approach` item: the approach report, section 2 step 2; a `class=review` item: section 2 step 4, "When a review agent reports"), or section 5 step 3 for a `round` row; that sets `agent=-` or `round=-`, so its late completion notification is ignored. No reply (exit 1 or 2, or transcript `-`): treat the row as `failed`.
   - `failed`, `killed` or `unknown`: first `agent-report <transcript>`. A complete final report (it failed, or names what blocks it) is a real failure: process it as section 3 or section 5 step 3, so a failed check takes the normal retry. No reply, or a reply cut off mid-work, means it was interrupted: `SendMessage` to the id: it was interrupted by sleep or a restart; check `git -C <worktree> status` and its last step, then carry on and report as its brief says. If `SendMessage` errors, dispatch a fresh agent into the same worktree (section 2.2 without `wt add`; a `stage=approach` item gets a fresh approach investigator with `approach-brief-<key>.md`; a `round` row gets the review-round brief, section 5 step 2) with its last reply (`agent-report <transcript>`, or `none`) and `git -C <worktree> log --oneline -5` appended to the brief under `## Resume note`, and record the new id in `agent=` or `round=`. It counts as the same attempt, not a retry: `retries` stays. A worktree that is gone is recreated as for a `handback` (section 7); worktree and branch both gone is the blocker there (`[!]`, `needs_you=yes`).
3. On a `[daily-wake] stuck: <KEY> <id>, …` prompt the named agents are `running` but silent for 15 minutes or more: `SendMessage` each once: the machine slept; check its background commands and carry on, or report what blocks it. If a later stuck prompt names the same id again, say in your reply that it is stuck: no decision, no kill, no second agent.
4. Then process the inbox (section 7) and any `[daily-event]` prompts still unanswered, and redo the event you were handling if your last reply was cut off.
5. End with one line per row: `<KEY>: left running | report processed | continued | re-dispatched` (a stuck agent: `messaged` the first time, `stuck` after).

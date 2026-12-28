# daily (pi extension)

The pi half of the daily-run system. It shares the same diary and run state as
[Claude Code's daily plugin](../../../claude/daily), and reuses its harness-free
parsers through the [`mod`](mod) symlink.

## Setup

Follow the [Pi install and link instructions](../../README.md#install-and-link).
The playbooks are linked into `~/.pi/agent/prompts/`: [run-day](../../prompts/run-day.md),
[handoff](../../prompts/handoff.md), [pickup](../../prompts/pickup.md) and
[report-back](../../prompts/report-back.md). Run one harness per day; both write
the same files. Env overrides honoured by both: `RUN_DAY_STATE_DIR`, `WIKI_DIR`,
`RUN_DAY_DATE`.

Set role models and thinking levels in [`pi/daily-models.json`](../../daily-models.json);
see [daily model selection](../../model-selection.md#the-daily-session) for dispatch policy,
the [run-day prompt](../../prompts/run-day.md) for role assignments, and [`models.ts`](models.ts)
for validation and built-in defaults.

Use `/run-day` for a normal day, `/run-day --v2` to opt in on a fresh day,
`/run-day --v2 --dry` for a read-only preview, and `/run-day --v1` for rollback
at an idle, reconciled boundary. See [the v2 playbook](../../prompts/run-day.md#v2-review-lane-and-plan-reconciliation)
and [startup and planner instructions](../../prompts/run-day.md#0-start-or-resume).
For the system overview (including mode persistence and accounting), see the
[run-day wiki page](../../../../../wiki/work/system/run-day.md#moving-parts) (`~/wiki`,
assuming the dotfiles checkout is in `~/projects`). The optional `PI_DAILY_STABLE_PROMPT=1`
launch setting is documented in [the stable-prompt decision](../../../../../wiki/work/system/decisions/0048-stable-daily-prompt.md).

## What the extension does

- **`before_agent_start`** injects `<daily_run_state>` on every turn in the owning
  session when today's state file exists, including after compaction. The context
  is capped at 6000 characters, trimming the diary plan before the run state.
  The extension announces newly `needs_you` items once each.
- **`tool_call`** guards today's diary. It rejects edits that delete the plan block
  or newly tick `[X]` without evidence (an MR link, `[↗]` ref, `merged` or `· note:`).
- **`run_day_watch`** ([`watch.ts`](watch.ts)) checks the inbox every 30 s and runs
  `changes-since --cursor run-day` every 3 min. `[daily-event]` wakes the owner;
  `[daily-event:info]` is queued for the next turn. Inbox packets include fresh
  filenames and content; `[+N chars: <filename>]` means to open the original.
  Event check failure and recovery are announced once each; timeouts log friction.
  The watcher uses `watch.lock`, stops on `stop`, session shutdown or removal of
  run state, and sets low thinking for routine wakes and high for the next turn
  on user input or new information.
- **Decisions cards** ([`question.ts`](question.ts)) show in the transcript and
  widget. The next typed message answers through `decide answer`/`tell`; an answer
  from the deck closes the card here too.

## Recovery

State defaults to `~/.local/state/run-day/`.

- **Live foreign owner or watcher:** resume that session. A live pid in the
  dated mode marker or a live `watch.lock` holder blocks takeover.
- **Crashed owner:** resume the original session ID if possible. Otherwise, when
  the old pid is dead and no live watcher holds the lock, type `/run-day` in the
  new session. This replaces the stale owner and starts a fresh segment; the old
  marker is returned for reconciliation. A live claim-lock holder still blocks.
- **Malformed or mismatched `.pi-mode`/`.owner`:** reconcile the dated files
  manually before retrying. If `.pi-mode` is missing for the current session's
  active segment, type `/run-day --v1` or `/run-day --v2` explicitly to recreate it;
  plain or extension-injected resumes do not downgrade silently.
- **Model configuration blocks startup or input after reload:** repair the config
  or restore the orchestrator's availability, then type `/run-day` again.
- **Uncertain launch:** reconcile outstanding IDs or reservations before retrying,
  even after rollback. For an id-less, launch-uncertain planner consultation use
  `/daily-advice cancel <KEY>`; it refuses while a matching planner is running or an
  agent ID is already recorded, and does not refund the consultation. For an
  uncertain review, see the playbook's `/daily-review release <call-or-id>` rules.

## Diagnostics and tests

- Use `/run-day --dry` (or `/run-day --v2 --dry`) to preview without claiming the
  day. The v2 preview shows model availability, eligibility, routes and blockers.
- Use `day-plan` (tmux popup) for the plan, `/agents` or the pi-sub footer for
  running agents, and `run_day_watch` with `status` to check the watcher. If
  `<daily_run_state>` is missing in the day session, check the dated `.owner` file
  and today's run-state file first.
- `bin/pi-day-metrics --v2 YYYY-MM-DD` (from the repo root) gives an offline JSON
  report from `<state>/pi-metrics/<date>.jsonl`. Missing usage is unknown, not
  zero; consumption can include concurrent sessions and is not billing evidence.
  Counters, digests and allowance snapshots are local; no transcripts or tool
  payloads are logged to the ledger. It prunes files older than 31 days on a segment
  boundary. [`v2-replay.test.ts`](v2-replay.test.ts) checks the report against a
  hand-counted fixture ledger.

From this directory:

```bash
npm test   # node --test *.test.ts
```

From a pi-sub child, use `env -u PI_SUBAGENT npm test` so owner-session fixtures
run as a normal Pi session.

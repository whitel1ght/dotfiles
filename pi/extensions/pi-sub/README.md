# pi-sub

Subagents as detached bare `pi` children that wake the session that launched them.

Tools (main session only; none are registered when `PI_SUBAGENT` is set):

- `subagent({ role, model, task, cwd?, skills?, with?, label?, idle_minutes?, max_minutes? })`
  launches a child and returns its id at once. `role` is a file in `~/.pi/agent/agents/`
  (`PI_SUB_AGENTS_DIR`); `model` must be in the live `<subagent_models>` list, optionally
  with a `:<thinking>` suffix (`off`…`max`) that sets the child's thinking level — the gate
  checks the base id, pi's `--model` parses the suffix.
- `subagent_result({ id, lines?, full?, acknowledge? })`, `subagent_stop({ id })`:
  the tail of a finished result or live activity, the whole result/activity with `full: true`,
  and a lightweight explicit release with `acknowledge: true` only when an unredacted canonical
  v2 wake block on the owner session's current branch already carried the entire nonempty result;
  otherwise it reports `acknowledged: false`, `complete: false` and points to `full: true`.
- `subagent_handoff()` marks this session's agents for the next session;
  `subagent_adopt({ from })` takes them over.

`acp_delegate*` are removed from the main model's tools in `before_agent_start`.

Independent agents launch in parallel: make one `subagent` call per child as sibling calls
in the same message where the harness supports it. pi-sub has no concurrency cap or launch
queue; each call returns its id immediately.

The child runs `pi --mode json --no-session --no-extensions --no-skills --no-context-files
--no-prompt-templates --tools <role tools> --append-system-prompt <role body>` under
`run.mjs`, spawned detached in its own process group, so closing or crashing the window
does not kill it. Write-capable roles also load pi-lens with autofix, autoformat and
tests off. `with: ["web"]` adds pi-web-access; `with: ["playwright"]` adds its skill.

State lives in `~/.local/state/pi-sub/<id>/` (`PI_SUB_STATE_DIR`): `meta.json`,
`events.jsonl`, `result.md`, `exit.json`, and `delivered` once the wake is confirmed on
the owner session branch. A watcher in the owning session batches same-sweep completions into one
recovery-format `[pi-sub]` wake with `triggerTurn`, each block carrying the last 30 lines/2,500 chars
of `result.md` (with `… (truncated)` when cut) and the result/activity paths, so the session reacts
without anyone typing. Enqueue does not mark
delivery: only a persisted `custom_message` on the current branch (checked at `agent_settled`
and reconciled at `session_start`) writes `delivered`. In-flight wakes are not resent on sweeps;
an aborted settlement reconciles persisted entries first but retains unconfirmed queued wakes
until the next normal settlement or restart, and unconfirmed wakes recover on restart or after
a cleared queue. Failed idle-start sends retry through `deliverPending` with capped exponential
backoff (1s base, 30s cap, at most five retries: 1s, 2s, 4s, 8s, 16s) only while the same
session is idle and no `agent_start` occurred since the wake, never timing out active or queued
sends, and the custom details
(`{ version: 2, blocks: [{ id, ended_at, role, status, model, label, start, end }] }`, UTF-16
content offsets; version 1 still parses for legacy acks) let delivery matching ignore stale owners
and sessions without copying report bodies. Sending a wake never acknowledges or releases a review;
`acknowledge: true` requires a matching `done` block whose canonical slice contains the actual entire
result (not clipped by the 30-line or 2,500-character wake caps). Exits missed while the session was closed
arrive together in one `[pi-sub]` wake at `session_start` (`deliverPending`). A user input that reaches pi without a
`streamingBehavior` (the CLI's initial prompt) waits for a streaming wake turn to end
instead of making pi reject it. A child quiet for `idle_minutes` (10) flags the
session; one past `max_minutes` (60) is stopped. Agents whose owner is gone appear as
orphans in a `session_start` notice and in the window.

A finished, delivered run is deleted at `session_start` once its folder is older than
`piSub.retentionDays` (default 7; `0` keeps every run). Running and undelivered agents
are never deleted, so an orphan still waits to be adopted. Metas and exits are parsed
once and re-read only when the file changes, which keeps listing the folder cheap as
history grows; every sweep and redraw lists it at most once.

A child that ends on a quota or rate-limit error is retried once by `run.mjs` on
`opencode-go/deepseek-v4.1-flash` (`fallback.ts`): `meta.json` records the new `model`
and `fallback_from`, and the wake names both models. When the first attempt ran tools,
the retry keeps the original assignment and appends minimal recovery instructions with
the bounded `events.jsonl` byte range (untrusted data), asking it to verify existing
state and not replay uncertain side effects; no tool payloads are copied into the prompt.
An explicit stop prevents the retry; a second failure is reported normally.

`ctrl+space` toggles the window and `/agents [id]` opens it: `j/k` move, `l` open, `x` stop,
`m` flag to main, `/` filter, `zf` earlier days' finished, `zr` finished too (the window opens
on running agents only), `q` close. Rebind keys under
`piSub.keys` in settings. The popup is shaded with the `userMessageBg` theme
colour; set `piSub.panelBg` to another bg token, or `"none"`. The popup is painted with
the Tokyo Night Storm palette (`tokyo.ts`), not pi's current theme. `/agents adopt <session>` adopts from the command line.

Verified against Pi 1.2.0. Run `node --test *.test.ts` here; `bin/pi-contract` checks
the real behaviour (bare child, survives its launcher, wake-up once, initial prompt kept,
pi-lens path).

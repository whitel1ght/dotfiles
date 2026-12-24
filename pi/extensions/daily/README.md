# daily (pi extension)

The pi half of the daily-run system. Claude Code's `daily` plugin
(`~/projects/dotfiles/claude/daily`) stays untouched; this extension is the independent pi
glue over the **same** on-disk state, so either harness can drive a day and both read each
other's bytes.

Three jobs, all reusing Claude Code's harness-free parsers in place
(`../../../claude/daily/mod/*.ts` — diary, events, guard, inbox, runstate):

- **`before_agent_start`** — injects today's run state and diary plan block as the
  `<daily_run_state>` system section at the start of every turn in the day session. Replaces CC's `SessionStart`
  hook and, unlike it, refreshes after a compaction. (`context_with_system` looks like the
  right hook but its sections never reach the request — measured on pi 1.2.0.) Silent unless this session owns the day (`<date>.owner`, claimed by a typed `/start-day` or `/run-day` without `--dry`, a watcher start, or a reload while its `watch.lock` holds) and `~/.local/state/run-day/<today>.md` exists. Same 6000-char cap
  and the same trim order (diary block first, run state always survives). Also announces
  items whose `needs_you` flipped on, once each — pi's replacement for `PushNotification`.
- **`tool_call`** — the diary tick guard. Blocks an `edit`/`write` on today's diary that would
  newly tick `[X]` without evidence (an MR link, a `[↗]` ref, `merged`, or `· note:`), or that
  would delete the plan block. pi's edit tool takes `{path, edits:[{oldText,newText}]}`, so the
  edits are applied in order through CC's `applyEdit` before `checkTicks` judges the result.
- **`run_day_watch` tool** ([`watch.ts`](watch.ts)) — the event and inbox watcher, CC's
  `hooks/register.tsx` `watch`/`watchInbox` on the same code: the inbox every 30 s,
  `changes-since --cursor run-day` every 3 min, events classified by `mod/events.ts` into
  `[daily-event]` lines (start a turn) and `[daily-event:info]` lines (added for the next
  turn), and an `inbox: N new` wake packet with each fresh message's filename and content
  (full content including frontmatter, capped at 1,000 chars per message and 4,000 total, with a
  `[+N chars: <filename>]` marker when cut; stale messages are not repeated). One notice when event checks start failing and one
  when they recover; a timeout is logged as friction (changes-since logs its own outages).
  Started by `/run-day` in its own session, so other pi sessions open the same day are never
  woken; `watch.lock` in the state dir keeps a second pi session from consuming the same
  cursor. Stops on `stop`, on session shutdown, and by itself once the run state is gone.
  While the watcher runs it also sets the session's thinking level: low is the daily default
  (watcher start and `/daily-update` resume set low). Timer wakes (`[daily-wake]`,
  `[daily-plan]`, `[daily-slack]`, `[daily-idle]`, `[daily-obligation]`, `[daily-recheck]`) run at
  low; user input, a typed `/run-day`, decision nudges and wakes that bring new information
  (`inbox: N new` packets, `[daily-event]`) raise the next turn to high, and the end of that turn drops
  it back to low. A low request during a high turn waits for the turn to end.
- **Decisions questions in the session** ([`question.ts`](question.ts)) — a card this session
  asks shows in the transcript with its options and as a widget line; the next typed message
  answers it through `decide answer`/`tell`, and an answer from the deck closes it here. How it
  works: `~/wiki/work/system/decisions-app.md`.

`pi/daily-models.json` configures the orchestrator, implementation and bounded worker models,
plus worker, complex, bounded, routine and important thinking levels. `/run-day` reads it at
startup or resume, selects the orchestrator for this session and injects the worker choices.
Workers must also be in the live `<subagent_models>` list: one available worker covers both
roles; neither means no dispatch. Invalid configuration or an unavailable orchestrator stops
startup. Reload restores the configuration for a previously started daily session; if it fails,
input is blocked until `/run-day` succeeds. Missing fields use the defaults in `models.ts`
(`qwen-token-plan-individual/qwen4-max`, `openai-codex/gpt-6.1-terra` and
`openai-codex/gpt-6-luna`); Pi clamps unsupported thinking levels.
This does not change global defaults or the quota fallback. The plan display is `day-plan`
(tmux popup), running agents are the `pi-sub` footer and `/agents` overlay.

Playbooks: `~/projects/dotfiles/pi/prompts/{run-day,handoff,pickup,report-back}.md`
(symlinked to `~/.pi/agent/prompts/`).

## Opt-in v2 mode

Plain `/run-day` stays **v1** (the default); v2 is selected only by typed flags on a raw
`/run-day` line — never by a model/provider choice, a flag in prose, or an
extension-injected resume:

- `/run-day --v2` — DeepSeek parent (`opencode-go/deepseek-v4.1-flash`, `v2Models` in
  `models.ts`, independent of `pi/daily-models.json` so a missing file cannot quietly
  select v1's Qwen defaults), Ember worker (`opencode-go/muse-ember-1.1`), bounded =
  the DeepSeek parent. After fresh triage it waits for the literal typed reply
  `go ahead`; nothing launches or starts the watcher before that.
- `/run-day --v2 --dry` — local preview only: eligibility, routes, blockers, externally
  owned keys and anticipated briefs from the current files. No claim, marker, state
  write, watcher, agent, usage read or approval. Dry runs in either mode stay previews
  even when a foreign session currently owns or watches the day.
- `/run-day --v1` — explicit rollback at a safe boundary (idle, after reconcile): stops
  new v2 dispatches, closes the v2 measurement segment (`rollback`), and resumes the
  same run state, watcher and diary under v1. No checkout/reset, new session, cursor
  rewind, job relaunch or diary-format migration; a late v2 planner reply arriving in
  v1 is ignored as stale. Mixed days are labelled `mixed_v1` by the metrics report.

Mode is kept in `<date>.pi-mode` (Pi-only, mode 0600) beside `<date>.owner`: resume and
`/daily-update` preserve the active mode for that owner/date, and ownership is
revalidated on takeover — a marker for another session/date, a live watcher in another
process, or a malformed marker fails closed instead of downgrading to v1. `/end-day`
removes the marker and closes the segment. `daily:segment` bus events
(`start|resume|end` + reason) carry the segment UUID into accounting; the same events
are appended as `daily-segment` session entries.

**Ownership/marker recovery.** A live foreign owner — marker pid alive, or a live
watcher holding `watch.lock` — always blocks (resume that session). If a day
session crashed, a new pi session may take over only when the old marker's pid
is dead and no live watcher holds the lock: type `/run-day` in the new session
(advisory: resume the original session id if you still have it); the prior
marker is returned for reconciliation, its segment is ended (`switch`), the
stale owner file is atomically replaced, and a fresh segment starts — the new
session is never treated as a resume of the old segment. Malformed markers,
owner/marker session mismatches and ambiguous state stay blocked: reconcile
them manually (fix or remove the dated `.pi-mode`/`.owner` in the state dir)
before retrying. Takeover claims are serialized with a short-lived claim lock
(a dead holder is recovered, a live one fails closed), and saving the mode marker
re-verifies both owner and marker so a raced claim cannot proceed. If the `.pi-mode` file is missing while this session has an
active segment, plain and extension resumes stay blocked (no automatic v1
downgrade); type an explicit `/run-day --v1` or `/run-day --v2` to reconcile,
which recreates the marker and clears the block.

A synchronous `subagent` launch error (known not-launched, no job id) releases
its reservation, restores a review gate consumed for that launch, and releases
any consultation created for that call (cap refunded) so the key/question is not
wedged; launches that returned an id, or whose outcome is uncertain, stay
fail-closed until reconciled. A launch-uncertain inflight consultation with no
agent id can be cleared with the typed `/daily-advice cancel <KEY>`: it marks
only that segment's id-less inflight records `cancelled`, refuses while a
planner job for the key is still running or an inflight record already has an
agent id, and keeps the consultation counted (an uncertain launch may have spent
a request). A planner wake whose head is not `done` (`failed`/`stopped`) is
rejected, scrubbed and never stored or reused as advice.

**Deterministic queue and wake guard (v2).** `reconcileQueue` (`queue.ts`) is a pure
function over the full current plan, run state, provisional state, reservations,
running/finished IDs and the live model pool — never a truncated prompt. It returns
dispatches in plan order within queued auto/review items, then open children in plan
order, up to `max_agents` free slots (every route counts), with
blocked reasons for external/disputed ownership, the priority lock, waits, needs-you,
missing stage/approach/review-gate evidence, evidence already in the diary, and
uncertain launches (`Reconcile …; do not retry`). Rows must use the current run-state
fields (`owner`, `needs_you`, `agent`, `round`); legacy/Claude rows missing them fail
closed as malformed instead of being guessed. On rollback or a new segment, stale
advice records are dropped but reservations are intentionally retained and keep
blocking dispatch (fail closed: a prior-segment job may still be running; reconcile
it before relaunching). The extension rechecks at launch and
again when a result lands (`resultCurrent`): a completion whose key, revision or
recorded ID no longer matches is stale and is never applied or relaunched. Duplicate
tool callbacks record one dispatch; the same reservation survives a reload until the
job's exit is reconciled. Routine watcher wakes that are exact duplicates, an unchanged
idle queue, or an unchanged wait are suppressed and counted (`suppressed`) with no model
turn; changed plans, inbox, due rechecks, matched obligations and health failures still
wake. v1 keeps its existing wake behaviour.

**Qwen planner advice (v2 only).** Qwen4 Max advises through the existing read-only
`planner` role (`subagent` with role `planner`, model `qwen-token-plan-individual/qwen4-max`,
label `advice:<key>`) — never a parent-model switch and never a silent paid-API fallback.
It is armed explicitly per question with the typed `/daily-advice consult <KEY>
<conflict|scope|design|diagnosis|user> <one question>`; an unarmed or background launch
is refused/flagged, and externally owned items are excluded. One consultation in flight
per question, unchanged advice reused for free, a cap of 10 consultations/day (counted
consultations, not pi-sub's inner inference attempts; the count is per day and
survives rollback/new segments while stale segment records are dropped), and a missing planner parks only
that question. The packet is objective, constraints, verified excerpts fenced as data,
failed options and the one question — no transcript or raw inbox. Advice whose evidence
revision or owner changed in flight, from another segment, after rollback, or delivered
by a fallback model is rejected/stale, never adopted as Qwen approval; `/daily-advice
adopt|reject <KEY>` records the user's decision while the evidence is still current;
`/daily-advice cancel <KEY>` clears launch-uncertain id-less inflight records as above.

**Claude handoff safeguards.** `/handoff <KEY>` before dispatch is the normal path; the
user starts Claude Code themselves — v2 never auto-starts a session or stops a running
worker to transfer ownership (a mid-flight transfer defers until the work is reconciled).
`owner=external:<KEY>` items (including provisional reservations in
`<date>.pre-run.md`) are excluded from dispatch, review rounds and advice; where
provisional and regular ownership disagree the key stays blocked in both. Disputed
ownership is enforced in `queue.ts` (`reservation conflict` blocks the key). `/report-back
done` supplies evidence through the normal checked path; a handback returns eligibility
only, never an automatic restart of work. Handback/report-back application is
prompt-enforced (no plugin hook observes inbox processing); `assessHandback` and
`ownershipDisputed` in `advice.ts` are pure policy predicates covered by tests, not
runtime gates.

**Accounting.** While a v2 segment is active the extension appends compact rows to
`<state>/pi-metrics/<date>.jsonl` (0600, dir 0700) via pi-sub's `ledger.ts`: segment
boundaries with a passive allowance snapshot (start, resume, pre/post-reset around a
known window reset, end; Claude is never probed with a process call — its window reads
`unknown` when unavailable), outcome counters (`dispatch`, `wake`, `suppressed`,
`stale`, `consult`, `adopted`, `rejected`, `handoff`, `verified`, `rework`), responses,
tool times, human wait spans and HTTP/quota errors. `verified` is emitted when a v2
diary edit passes the evidence guard and ticks a main-owned auto/review/steps run-state
item `[X]`; `rework` when a v2 retry dispatch (`stage=retry` or `retries>0`) records an
agent id. `correction` is defined in the report schema but not emitted by plugin code
(user corrections are semantic/prompt-level); it reports `null` and stays for human
review rather than claiming automatic coverage. A failed usage source records an empty sample, never
a fake zero, and never blocks the day. `bin/pi-day-metrics --v2 YYYY-MM-DD` prints the
deterministic offline JSON report: segments/owners/resumes, outcome totals, child
attempts by actual model (fallback attempts kept separate), allowance samples with
reset identity (changes are never subtracted across a reset), coverage gaps (missing
snapshots, unobserved/incomplete jobs, duplicates removed) and `actual_bill_usd: null`
unless billing evidence exists — list-price equivalents are never added to subscription
fees. `v2-replay.test.ts` drives the whole sequence against fixtures and checks the
report totals against a hand-counted ledger.

**Privacy and retention (known limits).** New telemetry carries counters, digests,
window percentages and reset timestamps only — no prompts, transcripts, tool payloads,
credentials or raw inbox (the replay scans for a fixture secret marker). Files are
local to the state dir with restrictive modes; `ledger.ts` prunes `pi-metrics/*.jsonl`
older than 31 days when a boundary is written, and the dated `.pi-mode` marker is
pruned with the other per-date markers by `prune.ts`. Unknowns are shown, not hidden:
account allowance deltas include concurrent sessions, planning/handoff cost outside a
segment is out of scope unless linked, a lost usage source or child record is a coverage
gap (unknown ≠ zero), and one day cannot prove monthly fit — the report's 20-day figure
is a scenario, not a measurement.

Env overrides, honoured by both harnesses: `RUN_DAY_STATE_DIR`, `WIKI_DIR`, `RUN_DAY_DATE`.

Run one harness per day. Both write the same diary lines and the same run-state file; two
`/run-day` sessions on one day will fight. `/run-day` step 0 asks before taking over a day it
did not start.

```bash
npm test   # node --test *.test.ts
```

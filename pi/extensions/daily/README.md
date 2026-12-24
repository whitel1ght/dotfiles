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

Env overrides, honoured by both harnesses: `RUN_DAY_STATE_DIR`, `WIKI_DIR`, `RUN_DAY_DATE`.

Run one harness per day. Both write the same diary lines and the same run-state file; two
`/run-day` sessions on one day will fight. `/run-day` step 0 asks before taking over a day it
did not start.

```bash
npm test   # node --test *.test.ts
```

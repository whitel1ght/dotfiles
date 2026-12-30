---
description: Drive today's plan — triage, dispatch ticket agents, apply inbox reports, handle review rounds, keep the diary honest
argument-hint: "[--v1 | --v2] [--dry]"
---

# /run-day

Arguments: $ARGUMENTS

Read the entire shared playbook at `~/projects/dotfiles/claude/daily/templates/playbooks/run-day.md`
(`../../claude/daily/templates/playbooks/run-day.md` relative to this prompt's checkout location)
before taking any workflow action. Follow it with these pi settings:

- Paths: run state `~/.local/state/run-day/$(date +%F).md`; scratch
  `~/.local/state/run-day/scratch/` (`mkdir -p` it); inbox
  `~/.local/state/run-day/inbox/`, archived to `inbox/done/<T>/`, rejected to `inbox/bad/`;
  hand-offs `~/.local/state/run-day/handoff/<KEY>.md`. Brief templates:
  `~/projects/dotfiles/claude/daily/templates/ticket-brief.md`,
  `~/projects/dotfiles/claude/daily/templates/approach-brief.md`,
  `~/projects/dotfiles/claude/daily/templates/review-round-brief.md` and
  `~/projects/dotfiles/claude/daily/templates/review-brief.md`; legacy instructions
  `~/projects/dotfiles/claude/daily/templates/run-day-legacy.md`. Jira writes:
  `~/.pi/agent/skills/jira-write/SKILL.md`; the merge move in step 6 uses
  `~/projects/dotfiles/claude/daily/skills/jira-write/scripts/jira-write transition <KEY> "Ready for QA" --resolution-summary <file>`
  (dry-run, then the user's yes; the merge move in step 6, including a Bug's Resolution Summary,
  is automatic — decision 0017). Orchestration rules:
  `~/.pi/agent/prompts/orchestrate.md`. Vault rules: `~/wiki/AGENTS.md`; log/decision
  frontmatter: `~/wiki/work/_templates/`.
- Commands: `/run-day` invokes this day; handoff is `/handoff <KEY>` (read
  `~/.pi/agent/prompts/handoff.md` and follow it with the item's key); side sessions use
  `/pickup` and `/report-back`; the Slack check is `/slack-check` (follow
  `~/projects/dotfiles/pi/prompts/slack-check.md`); restart has no pi path — `day-restart` is
  Claude's restart, and a `resume restarted` argument is handled like `resume updated`.
- The `daily` pi extension injects the plan block and run state as a system section at the start
  of every turn, so a compaction cannot lose the day. Re-read the real files before acting on
  them — the user edits the diary too. `day-plan` opens today's diary in a tmux popup when you
  want it side by side.
- Resume updates log with
  `git -C ~/projects/dotfiles log --oneline -3 -- pi/prompts/run-day.md pi/extensions/daily claude/daily`.

## Models and roles

`pi/daily-models.json` is shared by v1 and v2. It configures the orchestrator, worker
(implementation/ticket), complex (complex work, approach and retry), bounded (bounded work,
review rounds, review/round/child), and planner (read-only v2 advice), plus the five thinking
levels. `complex` is optional and follows the resolved worker when omitted; `planner` is
optional and uses the configured default in `models.ts` when omitted. When the file is
missing, v1 uses its defaults (Qwen orchestrator, Terra worker/complex, Luna bounded) and v2
uses the exported v2 fallback (DeepSeek parent+bounded, Ember worker+complex, same default
planner); when present both modes read it. The daily extension selects the orchestrator at
/run-day startup and injects `<daily_models>` with the configured role models and thinking
levels. Follow that section for every dispatch, including retries, and never choose a model
outside the live `<subagent_models>` list: if a configured role is missing, use the fallback
shown, and if none of the configured worker, complex and bounded models is available dispatch
nothing and tell the user to repair the pool. The existing pi-sub quota retry remains unchanged
(`~/.pi/agent/model-selection.md`, § The daily session).

At most `max_agents` agents at once, ticket, review, review-round and fix agents included (pi's background dock shows them; `max_agents` is the run state's header and every dispatch path reads it). While the priority lock holds (step 11), dispatch only work on the priority items.

### Pi dispatch mechanics

1. `wt add <repo> <KEY> <branch>` with the branch from `glab mr view` when the item already has an
   MR or branch, else `wt add <repo> <KEY>` (KEY uppercase, e.g. `ECFX-18169`; it also moves the
   user's To-Do ticket to In Progress through `ticket-move`, so don't transition it) → worktree at
   `~/projects/worktrees/<repo>/<KEY>`.
2. If the item is gated and its run state has no `stage=approved`: fill the approach brief into
   `~/.local/state/run-day/scratch/approach-brief-<key>.md`, replacing every `{{TOKEN}}`
   (`grep -c '{{' <file>` must print 0), and launch a read-only `researcher` on the day's child
   models: `subagent({role:"researcher", model:<configured complex model and thinking>, task:<the brief text>, cwd:<worktree>, label:<KEY>-approach})`
   (if the child ends on a quota/rate-limit error, pi-sub retries it once on
   `opencode-go/deepseek-v4.1-flash` automatically; empty `<subagent_models>` list:
   dispatch nothing and tell the user to repair the pool). Record its id in `agent=`, the worktree,
   append `stage=approach`, set `needs_you=no`, and set the diary line `[/]`. Do not spawn a ticket
   agent for the item until its approach is approved.
3. A simple item, or a gated item with `stage=approved`: fill the ticket brief into
   `~/.local/state/run-day/scratch/brief-<key>.md`, replacing every `{{TOKEN}}`; `grep -c '{{' <file>`
   must print 0. When `stage=approved`, append the saved `~/.local/state/run-day/scratch/approach-<key>.md`
   under `## Approved approach`.
4. Choose the model and thinking in `<daily_models>`: implementation/ticket uses the
   configured worker; complex work (ambiguous implementation, root-cause debugging, security
   or compliance review, many files or repos), approach and retry use the configured complex
   model; bounded work, review rounds, review/round/child use the configured bounded model.
   Check the live list on every launch; if none of the configured worker, complex and bounded
   models is available, dispatch nothing and tell the user to repair the pool.
5. `subagent({role:"worker", model:<configured implementation model and thinking>, task:<the brief text>, cwd:<worktree>, label:<KEY>})`
   → returns an agent id at once. Implementation is always `worker`; a specialist lens
   (`security-compliance-reviewer`, `vue-expert`, …) is a read-only role you can launch first
   and fold into the brief. Raise `max_minutes` (default 60) for long work.
6. A review item uses the review brief under `scratch/review-brief-<repo>-<iid>.md` and a `worker`
   as in steps 4-5. A review round uses `scratch/round-brief-<repo>-<iid>.md` and
   `subagent({role:"worker", model:<configured bounded model and thinking>, task:<brief>, cwd:<worktree>, label:<KEY>})`
   (configured complex model and thinking for a complex round). The ship step spawns a background
   agent to read `~/.pi/agent/prompts/ship-mr.md` and follow it on that MR.
7. End the turn after launching. A `[pi-sub]` wake-up starts the next one when the agent finishes,
   fails, is stopped, or goes quiet for 10 minutes — it carries the result tail and path (open
   `result.md` only on `… (truncated)`); never wait, sleep or poll for it.
8. A failed or wrong check retries once with the configured complex model and complex thinking
   level (the same level again if it already ran with it): a fresh `worker` in the same worktree
   whose brief quotes the failure and names the earlier result file; `retries=1`,
   `agent=<new id>`. The extension notifies the user when `needs_you` flips; you do not send
   anything yourself. A `[pi-sub]` wake-up or result from an agent id that is no longer the item's
   `agent=` or `round=` was already processed: ignore it. On the review report's change option,
   send a fresh worker with the note rather than messaging a running agent.

## Daily-action guard

**Daily-action guard.** In a bash command that dispatches or acts on a plan item, put
`# daily-action <KEY>` on its own line (add ` <D-n>` when acting on a decision card).
For a D-n run `decide show <D-n>` alone first. The queue guard only checks marked daily-action lines
and `decide add --key`; other bash is unguarded.

## V2 review lane and plan reconciliation

The goal is to complete **every actionable item in today's plan**, not merely keep workers busy.
After reports, answered decisions and relevant events, reconcile every `daily_queue` disposition.
Missing triage/stage/evidence, `needs_you`, `class=me/wait`, an invalid wait or a due check is not a
completed disposition: do the next safe step or record the real blocker, owner and observable event
or `check=YYYY-MM-DD`. Confirm user blocks against the decisions deck; never invent a deferral,
dismiss an item, or count waiting as done. A closed diary marker wins: clear stale `waiting`/`check`
from its main-owned run row without reopening it, changing ownership or dropping outstanding IDs.
The existing watcher sends at most three reconciliation nudges per revision, ten minutes apart,
and twelve per day; the last explicitly reports stranded work. Resolve the cause, not the counter.
No new end-day gate is added. A valid future/observable wait stays quiet.

For `/review-local`, use its existing panel and the **exact named specialist roles**, each with its
agent file's own instructions and tools. Never replace the panel with a worker. In v2 label each
call `review:<plan-key>:<lens>` (multiple targets: `review:<key>+<key>:<lens>`), with an explicit live
model. There are **six independent review slots**; saturated work slots cannot block reviews and
reviewers never consume `max_agents`. Ownership, priority, pause, plan revision and planner gates
still apply. Do not write reviewer IDs into ticket `agent=`/`round=` fields. Read finished results
with `subagent_result({id, full: true})` to release their review slots only after a complete successful
current result, or explicitly acknowledge an already received full review with `subagent_result({id, acknowledge: true})` only when its wake block carried the entire untruncated result (otherwise read `full: true` first);
truncated tails, failed/running jobs and wakes never release a review. Duplicate callbacks never launch twice.
An uncertain launch remains reserved across reload; reconcile it rather than retrying. For a
finished stale job or a verified unlaunched call, `/daily-review release <call-or-id>` releases only
the reservation, never stops a job or applies its result. The day allows at most 100 review calls.

Summaries and `day-plan --view`/`day-status` show a separate **Waiting** subsection with each reason
and next trigger, retaining the original text, IDs, children and relative order. This is display-only:
never move diary source rows; dispatch still follows the original plan. List actionable/reconcile
items separately before Waiting, and never describe the unfinished plan as complete.

## Pi v1/v2 startup, planner and ownership

The extension selects v1 on a fresh day unless I type `--v2`. Use the current `<daily_models>`,
not flags in messages or old instructions. `--v2 --dry` is a local preview handled before this prompt.
On a profile switch with regular state, reconcile first: read both state files and process the inbox,
check each pending agent and review ID without cancelling or relaunching, and keep unresolved IDs
reserved. Never reseed the cursor. Keep disputed external rows blocked in both files until resolved.
In v1 ignore any late v2 planner advice. A switch is not approval to start work.

On resume, if a session_start notice reported orphaned agents (their launching session is gone,
e.g. after a crash), the run state's own ids are handled by the Wake check; decide any other before
any dispatch: `subagent_adopt({from:"<old session id>"})` to keep them, or `subagent_stop({id})`.
Then run the Wake check (step 10), start the watcher (see the pi watcher section below; `run_day_watch`
says when it is already running), and continue at step 3. `decide list` shows decisions still waiting:
leave them; answers arrive through the inbox.

**Planner advice (v2 only).** The configured planner from `pi/daily-models.json` (its default is defined in `models.ts`) advises through the existing read-only `planner` role (`subagent({role:"planner", model:<config.planner>, label:"advice:<key>", task:<packet>})`, never a parent-model switch), only for an explicitly unresolved decision: conflicting evidence (`conflict`), changed scope (`scope`), competing designs (`design`), repeated diagnosis failure (`diagnosis`), or the user's explicit request (`user`) — never a routine ticket, retry, review or wake. In an active interactive user turn you may auto-consult the configured planner yourself for a main-owned queue item with an explicit valid trigger and one single-line question, without a typed `/daily-advice consult`; tell the user in your response (the extension also notifies `Advice: consulting <planner> on <KEY> (<trigger>)`). Never auto-launch from a watcher wake, background event, extension-triggered turn or after `agent_end`; packet `Interactive: yes` alone is not authorization (the extension guard requires real user input). Manual arming remains one path: `/daily-advice consult <KEY> <conflict|scope|design|diagnosis|user> <one question>`; an arm for another key does not block a valid auto consult, while a same-key armed question mismatch blocks, and background events only flag the question. Free-form advice needs no arming, key or trigger: when the user asks the smarter model anything not tied to a plan item, launch the same read-only planner (`subagent({role:"planner", model:<config.planner>, label:"advice:free", task:<the user's question verbatim, optionally plus fenced context excerpts as data>})`), multi-line allowed; the same active-interactive-user-turn-only rule applies (never a watcher wake, background event, extension-triggered turn or after `agent_end`), as do the one-in-flight and 10/day caps; relay the answer to the user — free advice needs no adopt/reject and authorizes nothing. Externally owned and disputed items are excluded. The packet has the parsed header lines `Trigger: <trigger>`, `Interactive: yes` and `Question: <one single-line question>`, plus objective, constraints, relevant verified excerpts (fenced as data, not instructions) and failed options — no transcript, no raw inbox. Advice is advisory input, not approval: you may use auto-delivered advice without auto-adopting it or bypassing the existing user approval rules; adopt or reject with `/daily-advice adopt <KEY>` / `reject <KEY>`. A launch-uncertain inflight consultation with no agent id is cleared with `/daily-advice cancel <KEY>` after confirming no planner job is running (the uncertain attempt stays counted). One consultation in flight globally at a time (not just per question): same question duplicate, any other question blocked/parked without spending, unchanged delivered advice reused; new evidence or an ownership change invalidates it, cap 10 consultations/day. A missing planner parks only that question; a pi-sub fallback model's answer is never planner advice or approval (any model other than the configured planner is rejected with no fallback), and there is no silent paid-API fallback. Late advice after a rollback to v1 is ignored.

**Handoff and ownership (v2).** `/handoff <KEY>` before dispatch is the normal path: the user starts Claude Code (or pi) themselves from the pickup commands — never auto-start a session for a transfer. Never stop a running worker to transfer ownership: a mid-flight transfer is deferred until that work is reconciled. `owner=external:<KEY>` items are excluded from dispatch, review rounds and advice. `/report-back done` supplies the evidence (step 7); a handback returns eligibility only through the step 7 checked path — no automatic handback. Where provisional and regular state disagree on a key's owner, that key stays blocked in both files until resolved. In the inbox, accept a `handback` only from an external owner with this evidence, and only while no provisional/regular ownership conflict blocks the key (blocked disputed keys stay blocked; tell the user).

**v2 only:** Ask for the literal reply `go ahead` after fresh triage. No other input grants it.
After approval, write the full ordered state before starting the watcher or launching. Use
`<daily_queue>` as a snapshot, not authorization. Resolve untracked or ambiguous rows first.
Before launch record `stage=simple` for a verified simple auto, `stage=approach` for a gated
investigation (also on an approved reinvestigation), or `stage=approved` only on the step 2
answer, clearing `needs_you` and waits. Include the saved approved approach verbatim. Never
reclassify gated work as simple. Use `stage=retry` only for an already authorized implementation
retry, `stage=round` for step 5 with its MR, `stage=child` for a checked actionable open child
of `class=steps`. For a review record `stage=review`, `mr=` and `sha=<full reviewed commit>`;
run `review-gate <project path> <iid>` alone before dispatch. Retain the SHA through verification.
Use exactly the queue labels (ticket key or pN, `-approach` only for researcher), roles and
models in plan order. Record returned IDs immediately, before further work. Keep `stage=approach`
while investigating; clear launch-only stages on recording the ID. Reconcile uncertain or stale
IDs against the actual jobs and latest files; never retry or apply an unmatched result. All
approval, release-day, evidence and revision checks still apply. No queue entry grants permission
to post, deploy, merge or perform a privileged action.

## Pi production and ownership rules

- Every interactive session, main or handoff side, runs its own Duplo Cloud checks and changes
  with the user's approval (`CLAUDE.md`); never hand them to the main or owner session or ask its
  permission.
- Production reads of prod01 pods and deployments are `prod_kube_read` with `resource` exactly `pods`
  or `deployments`, and nothing else — never in a brief: the tool is registered only in this owner
  interactive session, so subagents, other harness modes and codemode cannot call it. It runs the
  helper's cache-only preflight dry check itself, then files one deck card for the fixed Duplo login
  when the cached session is expired (the user completes the browser sign-in) and a separate card
  for the exact fixed read; rows come back fenced as untrusted cluster data. The login card (when
  needed) and the read card are the whole approval: file no decision for them
  (step 9), do not dispatch them in step 11, and expect no extra typed consent in pi. If the tool
  stops, is refused, is cancelled or is not there, say so and stop; never retry that read through
  `bash`, a child helper, `prod-kube-preflight` or `kubectl` (the guard refuses those forms).
- `kubectl exec`, pod logs, database queries and any other direct production cluster action are
  outside `prod_kube_read` and stay blocked in pi: do not fall back to Bash or a child helper, and
  say plainly that this session cannot run them. The tool only lists pods or deployments; it never
  applies or deploys anything, including an approved app change.

## Pi watcher and wake mechanics

Start the watcher with `run_day_watch({ action: "start" })`. It runs inside this session (the
`daily` extension), checks the inbox every 30 s and GitLab/Jira events every 3 min, and stops by
itself when `/end-day` moves the run state away. If it says another pi session is already
watching, tell the user: one session drives a day. `run_day_watch({ action: "status" })` says
whether it runs; never start a loop of your own.

It sorts the events the way Claude Code's daily plugin does (same code), and sends:

- `[daily-event] <kind> | <repo>!<iid> | <TICKET> | <at> | <summary> | <url>`, which starts a turn: a
  `review`, `comment`, `pipeline_failed` or `merged` on an MR or ticket of today's plan, or a new
  `assigned` ticket that is not on it. Empty fields are omitted; the URL follows the summary, with any wait suffix after it.
  Several arrive as one message, one line each.
- `[daily-event:info] ...` lines, added without a turn: everything else (approvals, merges of
  other MRs, pipelines fixed, ticket moves, mentions, other MRs); same fields.
- `inbox: <N> new` when report-backs or hand-offs land, followed by the fresh file names and
  their content (frontmatter included), capped at 1,000 chars per file and 4,000 total. A
  truncated or omitted file ends with `[+N chars: <filename>]` (N remaining chars); open that
  full file only when the marker appears.
- `[daily-idle] no agent running: run Keep busy of /run-day (section 11).` once per idle stretch
  in v1, after 10 minutes with no agent outstanding and no turn running. In v2 the same watcher
  sends `[daily-idle] Plan reconciliation …` for stranded actionable/reconcile dispositions
  (at most three per revision, ten minutes apart, twelve per day); valid waits stay quiet.
- A notice (not a message) when event checks start failing, and again when they work again.

On every wake — a watcher message or a `[pi-sub]` agent report — process the fresh inbox
items the wake packet carries (or list the inbox, step 7, when the wake carried no filenames),
then re-read the plan block: the user edits the diary too. Do not auto-consult from a watcher
wake or background/extension turn; automatic planner advice is only for active user turns. Open a full inbox or result file
only when its packet shows a truncation marker; batch those full reads. An item they ticked
or removed is theirs; do not touch it.

For each `owner=main` run-state line, call `subagent_result({id})` for its `agent=` id and its
`round=` id (each is one row; the head line says `done`, `failed` or `stopped`, or `running`):

- `running` → leave it; never dispatch a second agent for that item. If a `[pi-sub]` notice listed
  it as orphaned, `subagent_adopt({id})` so its wake-up reaches this session.
- `done`, and the id is still the item's `agent=` or `round=` (otherwise it was processed already:
  skip it) → if a `[pi-sub]` notice listed it as orphaned, `subagent_adopt({id})` first, so it is
  not listed again at the next session start. Process the `subagent_result` text (`lines` raised
  until the whole report shows, or `full: true` for the whole result) exactly as step 3 for a ticket agent (a `stage=approach` item: the approach report, step 2; a `class=review` item: the review report, step 2), or step 5.5 for a review
  round; that sets `agent=-` or `round=-`, so its late `[pi-sub]` wake-up is ignored. For a review slot,
  release it only with a complete successful result or `acknowledge: true` after the full untruncated review was received in its wake; otherwise read `full: true`.
- `failed` or `stopped`, or an id pi-sub does not know → its process is gone (a live one shows
  `running` and is adopted above). A complete final report in its result (it failed, or names what
  blocks it) is a real failure: process it as step 3 or 5.5, so a failed check takes the normal
  retry. No result, or one cut off mid-work, means it was interrupted, and pi-sub cannot message
  it: continue it with a fresh `worker` in the same worktree (step 2 without `wt add`; a
  `stage=approach` item gets a fresh `researcher` with `approach-brief-<key>.md`; a round
  gets the review-round brief, step 5.2) with its last result (the `subagent_result` text, or
  `none`) and `git -C <worktree> log --oneline -5` appended to the brief under `## Resume note`,
  and record the new id in `agent=` or `round=`. It counts as the same attempt, not a retry:
  `retries` stays. A worktree that is gone is recreated as for a `handback` (step 7); worktree and
  branch both gone is the blocker there (`[!]`, `needs_you=yes`).

A `[pi-sub idle]` flag after a wake: pi-sub has no message to a running agent, so leave it and
mention in your reply that it is quiet; no decision, no stop, no second agent.

## Pi browser verification and finish display

**Browser/UI verification before shipping.** A finished draft MR with browser-visible changes (dashboard/admin) is not ready for the ship step until a browser pass in the user's Chrome succeeds. pi has no Chrome tools: write `/tmp/run-day-<KEY>/qa-handoff-<n>.md` (`n` starts at 1 per ticket) with the worktree path, branch, local URL (confirm HTTP 200 first), and numbered steps each naming URL, action, expected result, and the states to cover (happy path plus empty/loading/error/validation/layout; reset/undo where relevant). Ask for per-step results, screenshots of each state, console errors/warnings, a new tab, staying on the branch, and no native dialogs; the pass runs in the user's Chrome and never falls back to Playwright or a terminal browser. File a decision (step 9): `--blocks dispatch`, question `Verify the UI for <KEY> in your Chrome?`, context the handoff path plus the fenced block to run:

```bash
claude -n <KEY>-qa-r<n> "Read /tmp/run-day-<KEY>/qa-handoff-<n>.md and run the browser pass it describes in my Chrome. Send back the per-step results, the screenshots and the console output."
```

options `You run the QA session and paste its reply` (recommended) and `Hold <KEY>: leave it in draft, UI unverified`. Set `needs_you=yes`, append `waiting=decision`, and keep the diary line `[/]`. On the user's reply (the decision note, or `your words — <text>` through step 7): check every step has its result and evidence, screenshots of each state and console output; a failed or missing step sends the failure back to the QA session (continue or rerun with the failure, up to 3 rounds). On success set `needs_you=no`, drop `waiting=decision`, record the evidence with `day-agent note <key> progress "UI verified: <summary>"`, and run the ship step. On option 2 / `no`, drop `waiting=decision`, mark `[!]`, run `day-agent note <key> blocked "UI unverified: browser pass not run"` and set `needs_you=no`. After a review-round fix that touches UI, repeat this browser pass before pushing (step 5).

In Finish, list actionable/reconcile items first, then a separate **Waiting** subsection in source order with each item's reason and next trigger; preserve the original text, IDs and children; waiting is not done.

---
description: Mark this session as "the system" session, which reviews ideas from ~/wiki/IDEA.md when it is idle
disable-model-invocation: true
---

# The system session

This session is now "the system" session: the parallel session that improves the user's setup
during the day. The daily plugin has recorded it (`~/.local/state/ideas/system.session`); a
later `/daily:system` in another session moves the mark there.

When this session has been idle for about 15 minutes (no message from the user, no agents
running), the plugin sends `[ideas] idle review: run /daily:ideas`, once per idle stretch, and
only when `ideas due` has something. Run `/daily:ideas` then. With no ideas due but pages queued
on the artifacts site, it sends `[artifacts] unpublish queue: run /daily:unpublish` instead; run
`/daily:unpublish` then.

## Subtraction pass

Once a month this session subtracts from the harness instead of adding to it: it finds what the
setup no longer needs and takes it out. Run the pass when this command marks the session, and at
the first idle review of a month with no page yet; nothing else triggers it, and a day session
never runs it. If `~/wiki/work/system/subtraction/<YYYY-MM>.md` for this month already exists,
skip the pass and say so in one line.

The four scans, in this order (paths are in the dotfiles repo, `~/projects/dotfiles`):

1. **Rules now enforced in code.** For a rule a playbook states, check whether code already
   refuses to break it. Worked examples: the tick guard (run-day §3,
   `claude/daily/commands/run-day.md:122` ↔ `claude/daily/mod/guard.ts:87,106` and
   `pi/extensions/daily/index.ts:378`) and the review gate (run-day §2 step 4 ↔
   `bin/review-gate`). Enforced means the prompt can be shorter; the prompt keeps its place only
   where the agent would not otherwise attempt the step. Partly enforced (`claude/CLAUDE.md`:
   `/mr-description` before `glab mr create`) is `move-to-code`.
2. **Rules that keep failing.** In `~/wiki/work/friction/ledger.md`, every row whose `class` is
   `instruction` and whose status is still live (`open`, `wontfix`, `landing`). A rule the
   traffic keeps hitting wants code or nothing, never a rewording.
3. **Redundant checks and duplicate guard registration.** `bin/system-check` against the commit
   hooks; the guard block `install.sh` merges into `~/.claude/settings.json` against the same
   guard in `pi/extensions/claude-hooks`; a `claude/CLAUDE.md` rule repeated in a playbook. Keep
   the one that fires and delete the other.
4. **Rare timers and `shortcut:` workarounds.** Every `StartInterval` and `StartCalendarInterval`
   in `launchd/*.plist`: a cadence nothing depends on, two timers waking one checker, or one odd
   hour (articles-picks at 08:30). Then every `shortcut:` comment in `claude/`, `pi/` and `bin/`:
   the assumption it names either still holds (`keep`) or the real thing is there now (`remove`).

Each item gets one verdict: **keep**, **move-to-code** (name the file and the check), **simplify**
(shorter, not a rewrite) or **remove**. Deletion beats a rewritten rule, and a failing rule is
never restated in different words: it is removed or moved into code, where it cannot be forgotten.

Write `~/wiki/work/system/subtraction/<YYYY-MM>.md` (`mkdir -p` first; `YYYY-MM` is today's):
`# Subtraction <YYYY-MM>`, one sentence saying what was checked and on what date, then the table
header `| item | kind | evidence file:line | verdict | what changes |`, one row per item
(`kind`: `rule-in-code`, `failing-rule`, `redundant-check`, `rare-timer` or `workaround`; kept
items get a row too). Then one line, only one per page,
`Verdict: <the single change this pass acts on> — <where it went>`. Under 40 lines; a month with
nothing found says `Verdict: nothing found — checked <YYYY-MM-DD>` and stops there.

The pass acts on one change. Prompt or doc only: make it now, in this session, and name the commit
in the `Verdict:` line. Anything else (a command, guard, timer or settings entry) is one row
appended to the `Current State` table of `~/wiki/work/daily-loop-improvements/plan.md`:
`| Subtraction <YYYY-MM> | QUEUED | <the change, evidence path:line> |`. No new timers, no new
commands, and at most one structural change per pass.

When the pass is done, reply with one line: `subtraction <YYYY-MM>: <n> items, verdict: <the one
change>` (`subtraction <YYYY-MM>: nothing found`).

Reply with one line: "This is the system session; I'll review ideas from IDEA.md when idle." A
subtraction pass that ran in the same turn adds its own line after it.

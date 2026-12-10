# Laptop watch: the ThinkPad answers MR reviews in the evening

Status: built 2026-12-01. The user decided the shape on the deck:
- D-1545: from /end-day until 23:00, checking every 30 minutes;
- D-1547: no notifications at all. Anything that needs the user is skipped, and a
  convenient finish tells the Mac what was done.

## Why

The ECFX reviewers work in the user's evening. Before this, `/watch-mrs` covered that only when the
user started it by hand on the ThinkPad (`ssh -t thinkpad tmux new -A -s mrs`, `pi`, `/watch-mrs`).
Now `/end-day` starts it, the laptop updates itself first, and the evening's results reach the Mac.

**Models.** The watch runs on `qwen4-max`. Subagents use `deepseek-v4.1-flash`, `qwen3.8-flash`
or `qwen3.8-max`.

*Update 2026-12-10:* the watch moved to `qwen3.8-max` with `qwen3.8-flash` subagents, and its
slots to 17:00–02:00 with the stop at 03:00, so every round lands in Qwen's night discount
window (22:00–08:00 UTC+8 = 17:00–03:00 here).

**Anti-goals:**
- two machines answering the same note;
- a laptop push that leaves the Mac's own unpushed work diverged;
- a watcher stuck on a question nobody reads;
- a morning that does not know what the laptop did.

## Checked on the laptop

All on `dmitry-ThinkPad-T480`, over `thinkpad-away`, on 2026-12-01.

**pi and models:**
- pi is 1.7.0, and all four models are available under `qwen-token-plan`.
- `pi --model …/qwen4-max --models <the three>` scopes the injected `<subagent_models>` list to
  exactly those three. A one-shot pi printed them.
- A prompt template given as a CLI message (`"/watch-mrs 900"`) expands with its arguments.
- `pi -p` over SSH waits for stdin to close, so scripted calls pass `</dev/null`.
- No pi guard asks interactively, so nothing can sit waiting for a confirm.

**Tools:**
- `glab` is authenticated.
- `mr-watch`, `wt`, `ecfx-docker`, Java 25 and Node 24 are present.
- The laptop's `mr-watch` and `wt` find the grouped clones in `~/projects/ecfx/`.

**State that needed fixing:**
- The dotfiles checkout is `ubuntu` with no upstream set; `laptop-watch` sets one.
- claude-components was three weeks old; `repos-sync` and `team-plugins-sync` refresh it on each
  start.
- The decisions binary was not built. It is now, at `59eed27`; the user wants the app on Ubuntu.
  The watch does not use it: pi starts with `--no-mcp`.

## Approaches

1. **One script, `laptop-watch`, driven from the Mac over SSH (built).**
   - `/end-day` runs `start`. `/start-day` runs `finish --no-sync`, then `unseen`.
   - `start` copies the script to the laptop, so the laptop always runs the Mac's version.
   - The laptop stops itself at 23:00, so nothing depends on the Mac being awake.
2. **A systemd timer on the laptop (16:00–23:00).** Rejected. It starts on a clock rather than
   when the day ends, and it cannot see the Mac's unpushed work.
3. **Keep it manual.** Rejected: that is what the user asked to replace.

## How it works

### `laptop-watch start` (end of `/end-day`)

**On the Mac:**
1. Pick `thinkpad` when the LAN answers, else `thinkpad-away`, the same rule as `qbit-tunnel`.
2. Copy itself to the laptop at `~/.local/state/laptop-watch/laptop-watch`.
3. Build the skip list. It holds each open MR of the user's whose Mac worktree has tracked
   uncommitted changes or unpushed commits. Each one is reported as `skipped tonight`.

**On the laptop:**
1. If the tmux session `laptop-watch` already exists, report "already running" and stop there.
2. Refuse when it is past `--until` (default 23:00).
3. Update: pull the `ubuntu` dotfiles (ff-only), then `repos-sync`, then `team-plugins-sync`.
   A failure here is reported, and the watch still starts.
4. Preflight: `glab api user` answers, `mr-watch` is on PATH, pi lists all four models, and no
   stray `mr-watch wait` is running. A failure here stops the start.
5. Write the skip list to `~/.local/state/mr-watch/skip`.
6. Start tmux session `laptop-watch` with two windows:
   - `pi`: `pi --no-mcp --append-system-prompt <unattended.md> --model qwen4-max --models
     <the three> --session-dir ~/.local/state/laptop-watch/sessions "/watch-mrs 1800"`;
   - `stopper`.
7. Wait up to 5 minutes for the first check. Report "first check done: N MR(s)", or say it is
   still running, or report that pi exited, with its last lines.

### During the evening

- `/watch-mrs` from the `ubuntu` branch fixes, pushes and replies.
- `unattended.md` tells it:
  - never to ask or wait;
  - to skip whatever it would hold for the user (no reply, no ack, no card);
  - to keep status lines in its own chat.
- `mr-watch` (`ubuntu` `e8c1a33`) reports a branch on the skip list as
  `skipped (STALE: the Mac has unpushed or uncommitted work …)`, and `/watch-mrs` leaves STALE
  MRs alone.
- The stopper window kills the session at 23:00, once `mr-watch wait` is running (the round is
  done) and no pi-sub child is alive. It kills it 45 minutes later at the latest. A pi-sub child
  is never killed: it commits at most and never pushes.

### `laptop-watch finish [--no-sync]`

1. Ask the watch to stop and wait up to 10 minutes for the round in flight.
2. Print the report: one line per round since the start (`replied`, `HELD`, `acked` or
   `SKIPPED: left for the Mac`), with the first lines of each reply and `mr-watch held`.
3. Save the report to `~/.local/state/laptop-watch/reports/<day>.md` on the Mac.
4. Run `repos-sync`, so the Mac's MR worktrees fast-forward to what the laptop pushed. `--no-sync`
   skips this.

**Run from `/start-day`.** `start-day collect` calls `finish --no-sync` before its own
`repos-sync`, then `unseen` prints each saved report once under `## Laptop watch (last evening)`.

**Unanswered notes.** A held or skipped round's notes stay unanswered on GitLab. So they also show
under the user's open MRs, and the plan picks them up there.

### `laptop-watch status`

Prints whether the watch is running, since when and until when, and the rounds so far.

## Tests

- `bin/laptop-watch.test.sh`: 21 Mac-half checks, which run anywhere, and 38 laptop-half checks,
  which need Linux. The laptop half was run on the ThinkPad.
- `bin/start-day.test.sh`: the new laptop-watch source, including an unreachable laptop.
- `ubuntu` `bin/mr-watch.test.sh`: the skip list, run on the ThinkPad (95 passed).
- Rehearsal: `laptop-watch start --rehearse` runs the real update, preflight, tmux and pi launch
  with the real flags. A rehearsal template then checks five things and writes a result file:
  - the model list;
  - that the tools exist;
  - one `mr-watch check`;
  - one `qwen3.8-flash` worker;
  - one `bg_start` wake.

  It posts and pushes nothing.

## Left open

- The laptop must be awake; it never sleeps on AC (`home-link.md` §6).
- The first live run is tonight's `/end-day`. Tomorrow's `/start-day` section is where it shows.

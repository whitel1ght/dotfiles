#!/bin/bash
# Tests for bin/laptop-watch. ssh, scp, nc, glab, tmux, pgrep, pkill, zsh, repos-sync and
# team-plugins-sync are stubs on PATH, so nothing reaches the network, GitLab or a real pi.
# Both halves run on macOS and Linux.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CMD="$TEST_DIR/laptop-watch"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_lacks() { case "$1" in *"$2"*) fail "$3" "[$2] unexpectedly in [$1]" ;; *) pass "$3" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${SANDBOX:?}"' EXIT
STUBS="$SANDBOX/stubs"; mkdir -p "$STUBS"
stub() { printf '#!/bin/bash\n%s\n' "$2" > "$STUBS/$1"; chmod +x "$STUBS/$1"; }
git_q() { git -c user.email=t@t -c user.name=t -c init.defaultBranch=main "$@" >/dev/null 2>&1; }
touch_ago() { # file, spec; GNU touch -d, else the BSD equivalent for the two specs used here
  touch -d "$2" "$1" 2>/dev/null && return
  case "$2" in
    '2 days ago') touch -t "$(date -v-2d +%Y%m%d%H%M)" "$1" ;;
    '1 hour ago') touch -t "$(date -v-1H +%Y%m%d%H%M)" "$1" ;;
  esac
}

echo "laptop-watch (Mac half)"

# A Mac projects dir: ecfx/api has three MR worktrees: clean, dirty, unpushed.
PROJ="$SANDBOX/projects"; mkdir -p "$PROJ/ecfx"
git_q init --bare "$SANDBOX/api.git"
git_q clone "$SANDBOX/api.git" "$PROJ/ecfx/api"
git_q -C "$PROJ/ecfx/api" commit --allow-empty -m init
git_q -C "$PROJ/ecfx/api" push -u origin main
for b in clean dirty ahead; do
  git_q -C "$PROJ/ecfx/api" branch "feat/$b"
  git_q -C "$PROJ/ecfx/api" push -u origin "feat/$b"
  git_q -C "$PROJ/ecfx/api" worktree add "$PROJ/worktrees/api/$b" "feat/$b"
  git_q -C "$PROJ/worktrees/api/$b" branch -u "origin/feat/$b"
done
echo x > "$PROJ/ecfx/api/tracked"; git_q -C "$PROJ/ecfx/api" add tracked
git_q -C "$PROJ/worktrees/api/dirty" checkout origin/main -- . 2>/dev/null
echo tracked > "$PROJ/worktrees/api/dirty/f"; git_q -C "$PROJ/worktrees/api/dirty" add f
git_q -C "$PROJ/worktrees/api/ahead" commit --allow-empty -m local
echo untracked > "$PROJ/worktrees/api/clean/scratch"

cat > "$SANDBOX/mrs.json" <<'EOF'
[{"references":{"full":"grp/api!1"},"source_branch":"feat/clean"},
 {"references":{"full":"grp/api!2"},"source_branch":"feat/dirty"},
 {"references":{"full":"grp/api!3"},"source_branch":"feat/ahead"},
 {"references":{"full":"grp/web!4"},"source_branch":"feat/noclone"}]
EOF
stub glab "cat '$SANDBOX/mrs.json'"
stub nc "[ -e '$SANDBOX/lan-up' ]"
# ssh: log the host and command, keep stdin, answer like the laptop half would
stub ssh "for a; do last=\"\$a\"; done; host=\"\${@: -2:1}\"; echo \"\$host|\$last\" >> '$SANDBOX/ssh.log'
case \"\$last\" in *laptop-start*) cat > '$SANDBOX/skip.sent'; echo 'started (stub)' ;; mkdir*) [ ! -e '$SANDBOX/down' ] ;;
  *laptop-finish*) [ ! -e '$SANDBOX/down' ] && printf 'Laptop watch 2026-12-01T16:05:00–2026-12-01T23:01:00\n- grp/api!3 replied (round r)\n' ;; *) echo 'remote (stub)' ;; esac"
stub repos-sync "echo synced >> '$SANDBOX/sync.log'"
stub scp "echo \"\$*\" >> '$SANDBOX/scp.log'"

MACSTATE="$SANDBOX/mac-state"
mac() { ( PATH="$STUBS:$PATH" PROJECTS_DIR="$PROJ" LAPTOP_WATCH_STATE="$MACSTATE" \
  LAPTOP_WATCH_REPOS_SYNC="$STUBS/repos-sync" "$CMD" "$@" ) 2>&1; }

out=$(mac start)
assert_contains "$out" "started (stub)" "start runs the laptop half over ssh"
assert_eq "grp/api feat/dirty
grp/api feat/ahead" "$(sort -r "$SANDBOX/skip.sent")" "the skip list holds the dirty and the unpushed branch, not the clean one"
assert_contains "$out" "skipped tonight (push it to let the laptop answer): grp/api feat/ahead — 0 uncommitted, 1 unpushed" "the report names an unpushed branch"
assert_contains "$out" "grp/api feat/dirty — 1 uncommitted" "the report names a dirty branch"
assert_lacks "$out" "feat/clean" "untracked files alone do not hold a branch back"
assert_contains "$(cat "$SANDBOX/scp.log")" "m1-away:.local/state/laptop-watch/laptop-watch" "away from the LAN it copies itself over the home link"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" 'm1-away|export PATH=' "and runs on the laptop with the Homebrew and pi paths"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" 'laptop-watch" laptop-start' "and starts the watch there"

touch "$SANDBOX/lan-up"; : > "$SANDBOX/ssh.log"
mac start --until 22:30 --every 900 >/dev/null
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" 'm1|export PATH=' "on the LAN it goes straight to the laptop"
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "laptop-start --until 22:30 --every 900" "passing --until and --every"

: > "$SANDBOX/ssh.log"
mac start --until 09:00 --next-day --slots 18:00,19:00 >/dev/null
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "laptop-start --until 09:00 --next-day --slots 18:00,19:00" "passing --next-day and --slots"

: > "$SANDBOX/ssh.log"
mac start --rehearse >/dev/null
assert_eq "" "$(cat "$SANDBOX/skip.sent")" "a rehearsal sends no skip list"

touch "$SANDBOX/down"
out=$(mac start); rc=$?
assert_eq 1 "$rc" "an unreachable laptop exits 1"
assert_contains "$out" "not reachable over m1; retry with: laptop-watch start" "and says how to retry"
rm -f "$SANDBOX/down"

out=$(mac finish)
assert_contains "$(tail -1 "$SANDBOX/ssh.log")" "laptop-finish" "finish asks the laptop"
assert_contains "$out" "- grp/api!3 replied" "finish prints the laptop's report"
assert_eq "Laptop watch 2026-12-01T16:05:00–2026-12-01T23:01:00
- grp/api!3 replied (round r)" "$(cat "$MACSTATE/reports/2026-12-01.md")" "and keeps it on the Mac under the watch's day"
assert_eq "synced" "$(cat "$SANDBOX/sync.log")" "then repos-sync brings the Mac worktrees up to the laptop's pushes"
: > "$SANDBOX/sync.log"; mac finish --no-sync >/dev/null
assert_eq "" "$(cat "$SANDBOX/sync.log")" "--no-sync leaves repos-sync to the caller"
out=$(mac unseen)
assert_contains "$out" "grp/api!3 replied" "unseen prints a report not shown before"
out=$(mac unseen)
assert_eq "(no laptop watch since the last report)" "$out" "and only once"
touch "$SANDBOX/down"; out=$(mac finish); rc=$?; rm -f "$SANDBOX/down"
assert_eq 1 "$rc" "finish with the laptop away exits 1"
assert_contains "$out" "retry with: laptop-watch finish" "and says how to retry"
out=$(mac bogus); assert_contains "$out" "laptop-watch start" "an unknown command prints usage"

echo "laptop-watch (laptop half)"
H="$SANDBOX/home"; mkdir -p "$H/.local/state" "$H/.local/bin"
ST="$H/.local/state/laptop-watch"; MRW="$H/.local/state/mr-watch"
# the laptop's dotfiles checkout: main with an upstream that moved on
git_q init --bare "$SANDBOX/dot.git"
git_q clone "$SANDBOX/dot.git" "$SANDBOX/dot-up"
git_q -C "$SANDBOX/dot-up" commit --allow-empty -m one
git_q -C "$SANDBOX/dot-up" push origin main
git_q clone -b main "$SANDBOX/dot.git" "$SANDBOX/dot"
git_q -C "$SANDBOX/dot" branch --unset-upstream
git_q -C "$SANDBOX/dot-up" commit --allow-empty -m two
git_q -C "$SANDBOX/dot-up" push origin main

# tmux: a session "exists" while $SANDBOX/tmux-up does; new-session logs its command
stub tmux "case \"\$1\" in
  has-session) [ -e '$SANDBOX/tmux-up' ] ;;
  new-session) touch '$SANDBOX/tmux-up'; echo \"\$*\" >> '$SANDBOX/tmux.log'
    [ ! -e '$SANDBOX/wait-after-start' ] || touch '$SANDBOX/waiting' ;;
  new-window) echo \"\$*\" >> '$SANDBOX/tmux.log' ;;
  kill-session) rm -f '$SANDBOX/tmux-up'; echo kill >> '$SANDBOX/tmux.log' ;;
  list-windows) echo pi ;;
  capture-pane) echo pane ;;
esac"
stub pgrep "[ -e '$SANDBOX/waiting' ]"
stub pkill "rm -f '$SANDBOX/waiting'"
stub glab "[ ! -e '$SANDBOX/glab-down' ]"
stub zsh "case \"\$2\" in
  *'auth check'*) [ -e '$SANDBOX/pi-no-auth' ] || echo ready ;;
  *) printf 'opencode-go  deepseek-v4.1-flash  1M\nopencode-go  qwen3.8-flash  1M\n' ;;
esac"
stub repos-sync "echo synced"
stub team-plugins-sync "echo plugins"
stub mr-watch "echo held-list"
cp "$CMD" "$H/.local/state/laptop-watch.sh" 2>/dev/null || true

lap() { ( HOME="$H" PATH="$STUBS:$PATH" LAPTOP_WATCH_DOTFILES="$SANDBOX/dot" \
  LAPTOP_WATCH_VERIFY_TRIES=2 LAPTOP_WATCH_VERIFY_SLEEP=0 LAPTOP_WATCH_STOPPER_SLEEP=0 "$CMD" "$@" ) 2>&1; }

out=$(printf 'grp/api feat/ahead\n' | lap laptop-start --until 09:00 --next-day --every 3600 --slots "18:00,19:00")
assert_contains "$out" "started /watch-mrs at 18:00,19:00 on deepseek-v4.1-flash" "it starts the watch at the slots"
assert_contains "$(head -1 "$SANDBOX/tmux.log")" '"/watch-mrs 3600 --slots 18:00,19:00"' "with the slots passed to the wait"
rm -f "$SANDBOX/tmux-up"; : > "$SANDBOX/tmux.log"

out=$(printf 'grp/api feat/ahead\n' | lap laptop-start --until 23:59 --every 1800)
assert_contains "$out" "update: dotfiles main at" "start pulls the main dotfiles"
assert_eq "two" "$(git -C "$SANDBOX/dot" log -1 --format=%s)" "even when the branch had no upstream set"
assert_contains "$out" "update: repos-sync ok" "it runs repos-sync"
assert_contains "$out" "update: team plugins ok" "and team-plugins-sync"
assert_contains "$out" "started /watch-mrs every 1800s on deepseek-v4.1-flash (subagents: deepseek-v4.1-flash), until 23:59" "it starts the watch"
assert_contains "$(head -1 "$SANDBOX/tmux.log")" "--model opencode-go/deepseek-v4.1-flash --models opencode-go/deepseek-v4.1-flash" "pi gets the main model and the subagent scope"
assert_contains "$(head -1 "$SANDBOX/tmux.log")" '"/watch-mrs 1800"' "with the watch prompt and interval"
assert_contains "$(head -1 "$SANDBOX/tmux.log")" "pi --no-mcp --append-system-prompt $ST/unattended.md" "unattended: no MCP (no deck, no Slack) and the skip-what-needs-the-user instruction"
assert_contains "$(cat "$ST/unattended.md")" "is skipped: no reply, no ack, no card" "the instruction says to skip, not ask"
assert_contains "$(cat "$SANDBOX/tmux.log")" "-n stopper" "a stopper window is opened"
assert_eq "grp/api feat/ahead" "$(cat "$MRW/skip")" "the skip list lands where mr-watch reads it"
assert_contains "$out" "first check had not finished" "a first check still running is reported, not failed"

out=$(echo | lap laptop-start)
assert_contains "$out" "already running since" "a second start never makes a second watcher"
rm -f "$SANDBOX/tmux-up"; : > "$SANDBOX/tmux.log"

touch "$SANDBOX/wait-after-start"
out=$(echo | lap laptop-start --until 23:59)
assert_contains "$out" "first check done: 0 MR(s) with new notes" "a check that found nothing is reported once the wait starts"
rm -f "$SANDBOX/tmux-up" "$SANDBOX/wait-after-start"
out=$(echo | lap laptop-start --until 23:59); rc=$?
assert_eq 1 "$rc" "a stray mr-watch wait stops the start"
assert_contains "$out" "an mr-watch wait is already running outside the watch" "with the reason"
rm -f "$SANDBOX/waiting" "$SANDBOX/tmux-up"

out=$(echo | lap laptop-start --until 00:00); rc=$?
assert_eq 1 "$rc" "past the stop time it refuses"
assert_contains "$out" "past 00:00; not started" "and says so"

touch "$SANDBOX/glab-down"
out=$(echo | lap laptop-start --until 23:59); rc=$?
assert_eq 1 "$rc" "a GitLab that does not answer stops the start"
assert_contains "$out" "preflight: glab cannot reach GitLab" "with the reason"
assert_eq "" "$(ls "$SANDBOX/tmux-up" 2>/dev/null)" "and nothing is started"
rm -f "$SANDBOX/glab-down"

touch "$SANDBOX/pi-no-auth"
out=$(echo | lap laptop-start --until 23:59); rc=$?
assert_eq 1 "$rc" "a model provider with no sign-in stops the start"
assert_contains "$out" "preflight: opencode-go has no working sign-in" "with the reason"
rm -f "$SANDBOX/pi-no-auth"

# rounds since the start: one of each outcome, and one from before
mkdir -p "$MRW/rounds/old" && touch_ago "$MRW/rounds/old" '2 days ago'
touch_ago "$ST/started" '1 hour ago'
for r in posted held acked open; do
  mkdir -p "$MRW/rounds/$r"; printf '1\t2\tgrp/api!%s\n' "$r" > "$MRW/rounds/$r/mr"
done
touch "$MRW/rounds/posted/posted" "$MRW/rounds/acked/acked"
printf '\n## Round 2 pushed\n\n| B1 | Fixed |\n| B2 | Fixed |\nmore\n' > "$MRW/rounds/posted/response.md"
printf 'held reply\n' > "$MRW/rounds/held/response.md"
touch_ago "$ST/started" '1 hour ago'
out=$(lap laptop-finish)
assert_contains "$out" "Laptop watch " "finish: a header with the watch's times"
assert_contains "$out" "grp/api!posted replied" "finish: a posted round"
assert_contains "$out" "    ## Round 2 pushed
    | B1 | Fixed |
    | B2 | Fixed |" "finish: with the reply's first lines"
assert_lacks "$out" "more" "finish: and no more of it"
assert_contains "$out" "grp/api!held HELD: reply written, not posted" "finish: a held round"
assert_contains "$out" "grp/api!acked acked, nothing to answer" "finish: an acked round"
assert_contains "$out" "grp/api!open SKIPPED: left for you (needs your decision" "finish: a round the watch left open"
assert_lacks "$out" "rounds/old" "finish: rounds from before the watch are left out"
assert_contains "$out" "held-list" "finish: mr-watch held is included"

# open rounds: one MR found by two checks, one skipped for Mac work, one with a dirty laptop worktree
for r in 1-7-20261201T1600 1-7-20261201T1630 1-8-20261201T1600 1-9-20261201T1600; do
  mkdir -p "$MRW/rounds/$r"; printf '1\t2\tgrp/api!%s\n' "${r:2:1}" > "$MRW/rounds/$r/mr"
done
printf -- '- worktree: %s\n' "/wt/a (clean)" > "$MRW/rounds/1-7-20261201T1630/review.md"
printf -- '- worktree: %s\n' "skipped (STALE: the Mac has unpushed or uncommitted work on feat/b)" > "$MRW/rounds/1-8-20261201T1600/review.md"
printf -- '- worktree: %s\n' "/wt/c (DIRTY: 2 changed files)" > "$MRW/rounds/1-9-20261201T1600/review.md"
out=$(lap laptop-status)
assert_contains "$out" "grp/api!8 SKIPPED: the Mac has unpushed or uncommitted work on the branch" "a branch on the skip list says so"
assert_contains "$out" "grp/api!9 SKIPPED: laptop worktree DIRTY: 2 changed files" "a dirty laptop worktree says so"
assert_eq 1 "$(grep -c 'grp/api!7 ' <<<"$out")" "an MR found by two checks is listed once"
assert_contains "$out" "rounds/1-7-20261201T1630)" "with its newest round"
touch "$SANDBOX/tmux-up"; rm -f "$SANDBOX/waiting"
out=$(lap laptop-status)
assert_contains "$out" "grp/api!7 in progress" "while the watch is working, an open round is in progress, not skipped"
touch "$SANDBOX/waiting"
out=$(lap laptop-status)
assert_contains "$out" "grp/api!7 SKIPPED: left for you" "once it waits for the next check, a round it left open was skipped"
rm -f "$SANDBOX/tmux-up" "$SANDBOX/waiting"
rm -rf "$MRW"/rounds/1-*

touch "$SANDBOX/tmux-up" "$SANDBOX/waiting"
out=$(lap laptop-finish)
[ ! -e "$SANDBOX/tmux-up" ] && pass "finish while waiting for the next check stops at once" || fail "finish stops an idle watch" "still up"
assert_lacks "$out" "STILL RUNNING" "and does not call it running"

touch "$SANDBOX/tmux-up"; rm -f "$SANDBOX/waiting" "$ST/stop-request"; : > "$SANDBOX/tmux.log"
out=$( ( HOME="$H" PATH="$STUBS:$PATH" LAPTOP_WATCH_FINISH_TRIES=2 LAPTOP_WATCH_FINISH_SLEEP=0 "$CMD" laptop-finish ) 2>&1)
assert_contains "$out" "STILL RUNNING: a round was in flight" "finish mid-round says the round is still going"
[ -e "$SANDBOX/tmux-up" ] && pass "and leaves the session up" || fail "and leaves the session up" "it was killed"
[ -e "$ST/stop-request" ] && pass "with a stop request for the stopper" || fail "with a stop request" "none"
assert_contains "$(cat "$SANDBOX/tmux.log")" "-n stopper" "and a stopper window to act on it"

# stopper: the stop time has passed and the watch is idle
touch "$SANDBOX/tmux-up" "$SANDBOX/waiting"; echo 00:00 > "$ST/until"
lap laptop-stopper >/dev/null
[ ! -e "$SANDBOX/tmux-up" ] && pass "the stopper ends an idle watch after the stop time" || fail "the stopper ends an idle watch" "still up"
# stopper: past the stop time, busy, grace over
touch "$SANDBOX/tmux-up"; rm -f "$SANDBOX/waiting"
( HOME="$H" PATH="$STUBS:$PATH" LAPTOP_WATCH_GRACE_MIN=0 LAPTOP_WATCH_STOPPER_SLEEP=0 "$CMD" laptop-stopper ) >/dev/null 2>&1
[ ! -e "$SANDBOX/tmux-up" ] && pass "the stopper ends a busy watch once the grace is over" || fail "the stopper ends a busy watch" "still up"

echo
echo "passed: $PASS, failed: $FAIL"
[ "$FAIL" -eq 0 ]

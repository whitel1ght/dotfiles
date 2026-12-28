#!/bin/bash
# Tests for bin/day-plan. tmux and nvim are PATH stubs that write their argv to a
# log; DIARY_DIR points into a sandbox, so no popup opens and ~/wiki is not read.
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/day-plan"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${SANDBOX:?}"' EXIT
BIN="$SANDBOX/bin"; DIARY="$SANDBOX/diary"; LOG="$SANDBOX/tmux.log"
mkdir -p "$BIN" "$DIARY"
# FAKE_NOSERVER: no server (nothing logged); FAKE_CLIENT_PANE: one client, its active pane
cat > "$BIN/tmux" <<'STUB'
#!/bin/bash
[ -z "${FAKE_NOSERVER:-}" ] || exit 1
{ echo "--- tmux"; printf '%s\n' "$@"; } >> "$TMUX_LOG"
case "$1" in
  list-clients) [ -z "${FAKE_CLIENT_PANE:-}" ] || echo "100 /dev/ttys001" ;;
  display-message) case "$*" in *"-c /dev/ttys001"*) echo "$FAKE_CLIENT_PANE" ;; *) exit 1 ;; esac ;;
esac
exit 0
STUB
chmod +x "$BIN/tmux"

[ "$(PATH="$BIN:$PATH" command -v tmux)" = "$BIN/tmux" ] || { echo "refusing to run: the tmux stub is not first on PATH"; exit 1; }
TODAY=$(date +%F)
printf '# %s\n\n<!-- start-day:start -->\n- [ ] ecfx-1 x\n<!-- start-day:end -->\n' "$TODAY" > "$DIARY/$TODAY.md"

run() { : > "$LOG"; (PATH="$BIN:$PATH" TMUX_LOG="$LOG" DIARY_DIR="$DIARY" TMUX=/tmp/tmux-1/default,1,0 TMUX_PANE= "$SCRIPT" "$@" 2>"$SANDBOX/stderr"); }
errs() { cat "$SANDBOX/stderr"; }
log() { sed 's/^/|/' "$LOG" | tr '\n' ' '; }

echo "day-plan — popup (--wait)"
run --wait; rc=$?
assert_eq "0" "$rc" "exit 0"
L=$(log)
assert_contains "$L" "|--- tmux |display-popup |-E |-B |-w |85% |-h |85% " "display-popup, closes on exit, no tmux border (a busy pane overwrites it), 85% x 85%"
assert_contains "$L" "plan · $(date '+%a %F')" "title carries weekday and date"
assert_contains "$L" "lua require('whitelight.day_plan').float('plan · $(date '+%a %F')') " "opens the plan in a framed float with the dated title"

echo "day-plan — the float (headless nvim)"
NV="$TEST_DIR/../nvim"
out="$(nvim --headless --clean --cmd "set rtp^=$NV" -c "edit $DIARY/$TODAY.md" \
  -c "lua require('whitelight.day_plan').float('plan · test')" \
  -c "lua local c = vim.api.nvim_win_get_config(0); io.write(table.concat({c.relative, vim.inspect(c.border), vim.inspect(c.title)}, '|'))" \
  -c 'qa!' 2>&1)"
assert_contains "$out" "editor|" "a float over the whole popup"
assert_contains "$out" "╭" "rounded border"
assert_contains "$out" "plan · test" "title in the border"
out="$(nvim --headless --clean --cmd "set rtp^=$NV" -c "edit $DIARY/$TODAY.md" \
  -c "lua require('whitelight.day_plan').float('t')" -c 'close' \
  -c "lua vim.defer_fn(function() io.write('STILL RUNNING') vim.cmd('qa!') end, 300)" 2>&1)"
assert_eq "" "$out" "closing the float quits nvim"
assert_contains "$L" "|nvim " "runs nvim"
assert_contains "$L" "|+/\\V<!-- start-day:start --> |-c |normal! zt " "searches for the plan block then zt"
assert_contains "$L" "|-c |set autoread |-c |autocmd FocusGained,BufEnter,CursorHold * checktime " "autoread and checktime"
assert_contains "$L" "|-- |$DIARY/$TODAY.md " "opens today's diary from DIARY_DIR"
assert_eq "no" "$(grep -q '^run-shell$' "$LOG" && echo yes || echo no)" "does not go through run-shell"

echo "day-plan — non-blocking"
run; rc=$?
assert_eq "0" "$rc" "exit 0"
L=$(log)
assert_contains "$L" "|--- tmux |run-shell |-b " "default path is tmux run-shell -b"
assert_eq "no" "$(grep -q '^display-popup$' "$LOG" && echo yes || echo no)" "and does not open the popup itself"
assert_contains "$L" "DIARY_DIR=$DIARY" "the background job keeps DIARY_DIR"
assert_contains "$L" "--wait" "and re-enters with --wait"
(PATH="$BIN:$PATH" TMUX_LOG="$LOG" DIARY_DIR="$DIARY" TMUX=x TMUX_PANE=%7 "$SCRIPT" >/dev/null 2>&1)
assert_contains "$(log)" "|-b |-t |%7 " "targets the calling pane when TMUX_PANE is set"

echo "day-plan — plan block and file"
printf '# today\nno block\n' > "$DIARY/$TODAY.md"
run --wait; rc=$?
assert_eq "0" "$rc" "a diary without the block still opens"
L=$(log)
assert_eq "no" "$([[ "$L" == *'+/'* ]] && echo yes || echo no)" "and without a search argument"
assert_contains "$L" "|-- |$DIARY/$TODAY.md " "on the file"
rm -f "$DIARY/$TODAY.md"
run --wait; rc=$?
assert_eq "1" "$rc" "a missing diary exits 1"
assert_contains "$(errs)" "day-plan: no diary at $DIARY/$TODAY.md" "and says where it looked"
assert_eq "" "$(cat "$LOG")" "without calling tmux"
run; assert_eq "1" "$?" "the non-blocking path reports a missing diary too, before launching"

echo "day-plan — environment and arguments"
: > "$LOG"; (PATH="$BIN:$PATH" TMUX_LOG="$LOG" DIARY_DIR="$DIARY" TMUX= FAKE_NOSERVER=1 "$SCRIPT" 2>"$SANDBOX/stderr"); rc=$?
assert_eq "2" "$rc" "with no tmux server exits 2"
assert_eq "day-plan: needs tmux" "$(errs)" "with a one-line message"
assert_eq "" "$(cat "$LOG")" "and nothing reaches tmux"

echo "day-plan — \$TMUX empty, tmux running (a harness shell)"
printf '# %s\n\n<!-- start-day:start -->\n- [ ] ecfx-1 x\n<!-- start-day:end -->\n' "$TODAY" > "$DIARY/$TODAY.md"
: > "$LOG"; (PATH="$BIN:$PATH" TMUX_LOG="$LOG" DIARY_DIR="$DIARY" TMUX= TMUX_PANE= FAKE_CLIENT_PANE=%9 "$SCRIPT" 2>"$SANDBOX/stderr"); rc=$?
assert_eq "0" "$rc" "exits 0"
assert_contains "$(log)" "|run-shell |-b |-t |%9 " "the popup targets the pane tmux-here found"
assert_contains "$(log)" "TMUX_PANE=%9" "and the background job carries it to the popup"
: > "$LOG"; (PATH="$BIN:$PATH" TMUX_LOG="$LOG" DIARY_DIR="$DIARY" TMUX= TMUX_PANE= "$SCRIPT" 2>"$SANDBOX/stderr"); rc=$?
assert_eq "2|day-plan: needs tmux" "$rc|$(errs)" "a server with no client and no pane of ours: needs tmux"
rm -f "$DIARY/$TODAY.md"
run --bogus; assert_eq "1" "$?" "an unknown option is an error"
assert_contains "$("$SCRIPT" -h)" "day-plan [--wait]" "-h prints the usage"

echo "day-plan — --view read-only Waiting projection"
STATE="$SANDBOX/state"; mkdir -p "$STATE"
cat > "$DIARY/$TODAY.md" <<'FIXTURE'
<!-- start-day:start -->
**First**
- [ ] ecfx-11 active <!-- p1 -->
- [ ] ecfx-12 waiting <!-- p2 -->
  - [ ] child A
    detail stays
<!-- start-day:end -->
FIXTURE
cat > "$STATE/$TODAY.md" <<'FIXTURE'
# run-day TODAYDATE
max_agents: 3
priority: -
- ecfx-11 | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | stage=simple
- ecfx-12 | class=auto | agent=- | round=- | worktree=- | mr=- | retries=0 | needs_you=no | owner=main | waiting=merge
FIXTURE
sed -i.bak "s/TODAYDATE/$TODAY/" "$STATE/$TODAY.md"; rm -f "$STATE/$TODAY.md.bak"
before="$(cat "$DIARY/$TODAY.md")"
out=$(PATH="$BIN:$PATH" DIARY_DIR="$DIARY" RUN_DAY_STATE_DIR="$STATE" "$SCRIPT" --view); rc=$?
assert_eq "0" "$rc" "--view exits 0"
assert_contains "$out" "- [ ] ecfx-11 active <!-- p1 -->" "keeps the active line verbatim"
assert_contains "$out" "- [ ] ecfx-12 waiting <!-- p2 -->" "keeps the waiting line and its ID"
assert_contains "$out" "  - [ ] child A" "keeps the child line"
assert_contains "$out" "  Waiting: merge; next: merge event" "shows reason and trigger"
[ "$(printf '%s\n' "$out" | grep -n '\*\*Waiting\*\*' | cut -d: -f1)" -gt "$(printf '%s\n' "$out" | grep -n 'ecfx-11 active' | cut -d: -f1)" ] && pass "Waiting comes after active items" || fail "Waiting order" "$out"
assert_eq "$before" "$(cat "$DIARY/$TODAY.md")" "--view does not write the diary"
rm -f "$DIARY/$TODAY.md"
out=$(DIARY_DIR="$DIARY" RUN_DAY_STATE_DIR="$STATE" "$SCRIPT" --view 2>&1); rc=$?
assert_eq "1" "$rc" "--view missing diary exits 1"
assert_contains "$out" "no diary at" "--view names the missing diary"
out=$(DIARY_DIR="$DIARY" RUN_DAY_STATE_DIR="$STATE" "$SCRIPT" --view extra 2>&1); rc=$?
assert_eq "2" "$rc" "--view rejects extra arguments"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

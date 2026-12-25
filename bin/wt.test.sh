#!/bin/bash
# Tests for bin/wt. Every repo, remote and worktree is a throwaway in a sandbox.
set -uo pipefail

# Headless cases must not inherit a developer's controlling terminal.
if [ "${WT_TEST_DETACHED:-0}" != 1 ]; then
    WT_TEST_DETACHED=1 python3 -c 'import os, sys; os.setsid(); os.execv("/bin/bash", ["bash", *sys.argv[1:]])' "$0"
    exit $?
fi

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$TEST_DIR/wt"
PASS=0
FAIL=0

pass() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; echo "         $2"; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3" "[$2] not in [$1]" ;; esac; }
assert_eq() { [ "$1" = "$2" ] && pass "$3" || fail "$3" "expected [$1] got [$2]"; }
assert_ok() { local l="$1"; shift; "$@" >/dev/null 2>&1 && pass "$l" || fail "$l" "failed: $*"; }

SANDBOX="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$SANDBOX"' EXIT
export HOME="$SANDBOX/home" JIRA_PROJECT=ECFX
mkdir -p "$HOME"
PROJ="$SANDBOX/projects"; WT="$PROJ/worktrees"; HIST="$SANDBOX/claude-projects"
mkdir -p "$PROJ" "$HIST"
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
g() { git -c user.name=t -c user.email=t@t "$@"; }

# A remote with a submodule and a pushed feature branch, and a clone of it.
g init -q -b main "$SANDBOX/sub" && g -C "$SANDBOX/sub" commit -q --allow-empty -m sub
g init -q -b main "$SANDBOX/seed"
g -C "$SANDBOX/seed" submodule add -q "$SANDBOX/sub" lib/sub 2>/dev/null
g -C "$SANDBOX/seed" commit -q -m init
g -C "$SANDBOX/seed" checkout -q -b dmitry/ABC-2_pushed && g -C "$SANDBOX/seed" commit -q --allow-empty -m pushed
g -C "$SANDBOX/seed" checkout -q main
g clone -q --bare "$SANDBOX/seed" "$SANDBOX/remote.git"
g clone -q "$SANDBOX/remote.git" "$PROJ/app" 2>/dev/null
g -C "$PROJ/app" remote set-head origin -a >/dev/null

# ticket-move is a stub that records its arguments; the real one would reach Jira.
TM_LOG="$SANDBOX/ticket-move.log"
printf '#!/bin/bash\necho "$*" >> "%s"\n' "$TM_LOG" > "$SANDBOX/ticket-move"
chmod +x "$SANDBOX/ticket-move"
wtc() {
    PROJECTS_DIR="$PROJ" WORKTREES_DIR="$WT" CLAUDE_PROJECTS="$HIST" WT_TICKET_MOVE="$SANDBOX/ticket-move" \
    XDG_STATE_HOME="$SANDBOX/state" "$SCRIPT" "$@"
}
run() { wtc "$@" 2>&1; }

echo "wt add"
out="$(run add app ABC-1 dmitry/ABC-1_new)"
assert_eq "$WT/app/ABC-1" "$out" "prints the new worktree's path"
assert_eq "dmitry/ABC-1_new" "$(git -C "$WT/app/ABC-1" branch --show-current)" "creates a new branch"
assert_eq "$(git -C "$PROJ/app" rev-parse origin/main)" "$(git -C "$WT/app/ABC-1" rev-parse HEAD)" "branches from origin's default branch"
assert_ok "initialises submodules" test -f "$WT/app/ABC-1/lib/sub/.git"
run add app ABC-2 dmitry/ABC-2_pushed >/dev/null
assert_eq "$(git -C "$PROJ/app" rev-parse origin/dmitry/ABC-2_pushed)" "$(git -C "$WT/app/ABC-2" rev-parse HEAD)" "checks out a branch that exists on origin"
out="$(run add app ABC-1)"
assert_contains "$out" "already exists" "refuses to overwrite a worktree"
g -C "$PROJ/app" commit -q --allow-empty -m "local only, never pushed"
run add app ABC-7 dmitry/ABC-7 >/dev/null
assert_eq "$(git -C "$PROJ/app" rev-parse main)" "$(git -C "$WT/app/ABC-7" rev-parse HEAD)" "a local default branch with commits origin lacks is the base (dotfiles, never pushed)"
g -C "$PROJ/app" reset -q --hard origin/main
out="$(run add app ECFX-9)"
assert_eq "$WT/app/ECFX-9" "$out" "a ticket worktree still prints only its path"
for _ in {1..50}; do [ -s "$TM_LOG" ] && break; sleep 0.2; done
assert_eq "ECFX-9 In Progress --by wt" "$(cat "$TM_LOG" 2>/dev/null)" \
    "a worktree named for a ticket puts it In Progress, and no other name does"
g -C "$SANDBOX/seed" commit -q --allow-empty -m "upstream" && g -C "$SANDBOX/seed" push -q "$SANDBOX/remote.git" main
run add app ABC-8 dmitry/ABC-8 >/dev/null
assert_eq "$(git -C "$PROJ/app" rev-parse origin/main)" "$(git -C "$WT/app/ABC-8" rev-parse HEAD)" "a local default branch only behind origin: origin's, just fetched"

echo "wt interactive fetch"
REAL_GIT="$(command -v git)"
mkdir -p "$SANDBOX/tty-shim"
printf '#!/bin/bash\nif [ "$3" = fetch ]; then read -r answer </dev/tty; [ "$answer" = secret ] || exit 1; sleep 2; fi\nexec "%s" "$@"\n' "$REAL_GIT" > "$SANDBOX/tty-shim/git"
chmod +x "$SANDBOX/tty-shim/git"
PROJECTS_DIR="$PROJ" WORKTREES_DIR="$WT" WT_TICKET_MOVE=0 PATH="$SANDBOX/tty-shim:$PATH" \
    WT_FETCH_TIMEOUT=1 python3 "$TEST_DIR/wt-pty.test.py" "$SCRIPT" \
    && pass "foreground tty fetch can prompt with redirected stdin and outlast timeout" \
    || fail "foreground tty fetch can prompt with redirected stdin and outlast timeout" "PTY invocation failed"

echo "wt fetch timeout"
REAL_GIT="$(command -v git)"
mkdir -p "$SANDBOX/shim"
# SHIM_PLAN names what each fetch attempt does, in order; the last word repeats.
cat > "$SANDBOX/shim/git" <<EOF
#!/bin/bash
if [ "\$3" = fetch ]; then
    echo x >> "$SANDBOX/attempts"
    n=\$(( \$(wc -l < "$SANDBOX/attempts") ))
    plan=(\$SHIM_PLAN)
    case "\${plan[\$((n - 1))]:-\${plan[\${#plan[@]} - 1]}}" in
        hang) sleep 20; exit 1 ;;
        closed) echo "Connection closed by 172.65.251.78 port 22" >&2
                echo "fatal: Could not read from remote repository." >&2; exit 128 ;;
        auth) echo "git@gitlab.com: Permission denied (publickey)." >&2
              echo "fatal: Could not read from remote repository." >&2; exit 128 ;;
        appear) mkdir -p "\$SHIM_APPEAR" && echo theirs > "\$SHIM_APPEAR/theirs" ;;
    esac
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$SANDBOX/shim/git"
# shimmed <plan> <wt args>: stdout in $out, stderr in $err, exit in $rc, fetches in $tries.
# SHIM_LIMIT raises the 1 s fetch limit where a real fetch has to finish within it.
shimmed() {
    local plan="$1"; shift
    : > "$SANDBOX/attempts"
    out="$(PATH="$SANDBOX/shim:$PATH" SHIM_PLAN="$plan" WT_FETCH_TIMEOUT="${SHIM_LIMIT:-1}" wtc "$@" 2>"$SANDBOX/err")"; rc=$?
    err="$(<"$SANDBOX/err")"
    tries=$(( $(wc -l < "$SANDBOX/attempts") ))
}
no_worktree() { # name label
    [ ! -e "$WT/app/$1" ] && [ "$before" = "$(git -C "$PROJ/app" worktree list --porcelain)" ] \
        && pass "$2" || fail "$2" "a worktree was left or registered"
}

# Only a repo without submodules can be built offline: plain has none, app has one.
g init -q -b main "$SANDBOX/plain-seed" && g -C "$SANDBOX/plain-seed" commit -q --allow-empty -m init
g clone -q --bare "$SANDBOX/plain-seed" "$SANDBOX/plain.git"
g clone -q "$SANDBOX/plain.git" "$PROJ/plain" 2>/dev/null
g -C "$SANDBOX/plain-seed" commit -q --allow-empty -m "not fetched yet" && g -C "$SANDBOX/plain-seed" push -q "$SANDBOX/plain.git" main
known="$(git -C "$PROJ/plain" rev-parse origin/main)"
shimmed "hang" add plain offline dmitry/offline
assert_eq 0 "$rc" "two timeouts fall back to the fetched refs"
assert_eq 2 "$tries" "after exactly two attempts"
assert_eq "$WT/plain/offline" "$out" "fallback prints only the path on stdout"
assert_contains "$err" "fetch from origin timed out after 1s" "timeout identifies fetch and origin"
assert_contains "$err" "origin was unreachable" "fallback warns"
assert_contains "$err" "$(git -C "$PROJ/plain" rev-parse --short "$known")" "warning names the base commit"
assert_contains "$err" "git fetch" "warning says to fetch and rebase"
assert_eq "$known" "$(git -C "$WT/plain/offline" rev-parse HEAD 2>/dev/null)" "fallback branches from the last fetched default branch"
assert_ok "fallback worktree is usable" git -C "$WT/plain/offline" status

shimmed "closed" add plain closed dmitry/closed
assert_eq "0 2" "$rc $tries" "a closed connection is retried, then falls back"
assert_contains "$err" "Connection closed by" "git's stderr is shown"
assert_contains "$err" "origin was unreachable" "closed connection warns"

before="$(git -C "$PROJ/app" worktree list --porcelain)"
for plan in hang closed; do
    shimmed "$plan" add app nosubs dmitry/nosubs
    assert_eq "1 2" "$rc $tries" "$plan: no fallback for a repo with submodules"
    assert_contains "$err" "origin is unreachable" "$plan: says origin is unreachable"
    assert_contains "$err" "submodules" "$plan: says the submodules need it"
    no_worktree nosubs "$plan: no directory or registration"
    assert_eq "" "$(git -C "$PROJ/app" branch --list dmitry/nosubs)" "$plan: no branch"
done

SHIM_LIMIT=5 shimmed "hang ok" add app second-try dmitry/second-try
assert_eq "0 2" "$rc $tries" "a timeout then a successful retry"
case "$err" in *"origin was unreachable"*) fail "no warning when the retry works" "$err" ;; *) pass "no warning when the retry works" ;; esac
assert_eq "$(git -C "$SANDBOX/seed" rev-parse main)" "$(git -C "$WT/app/second-try" rev-parse HEAD 2>/dev/null)" "the retry's fetch is used"

before="$(git -C "$PROJ/app" worktree list --porcelain)"
shimmed "auth ok" add app denied dmitry/denied
assert_eq "1 1" "$rc $tries" "an authentication failure dies after one attempt"
assert_contains "$err" "no worktree created" "and says so"
assert_contains "$err" "Permission denied" "with git's reason"
no_worktree denied "authentication failure leaves no worktree"
shimmed "hang auth" add app denied dmitry/denied
assert_eq "1 2" "$rc $tries" "an authentication failure on the retry dies too"
no_worktree denied "and leaves no worktree"

git clone -q "$SANDBOX/plain.git" "$PROJ/nobase" 2>/dev/null
git -C "$PROJ/nobase" remote set-head origin -d
shimmed "closed" add nobase x dmitry/x
assert_eq 1 "$rc" "no fetched base ref: dies"
assert_contains "$err" "no worktree created" "and says so"
assert_ok "no fetched base ref: no worktree" test ! -e "$WT/nobase/x"

echo preserve > "$WT/app/ABC-1/keep"
SHIM_LIMIT=10 SHIM_APPEAR="$WT/app/raced" shimmed "appear" add app raced dmitry/raced
assert_eq 1 "$rc" "a destination that appears during the fetch stops the add"
assert_contains "$err" "already exists" "and says why"
assert_eq "theirs" "$(ls "$WT/app/raced")" "and is left untouched"
assert_eq "preserve" "$(<"$WT/app/ABC-1/keep")" "existing worktree is untouched"

# A registration with no directory may be a worktree moved by plain mv: never cleared.
run add app gone dmitry/gone >/dev/null
mv "$WT/app/gone" "$SANDBOX/moved-away"
admin="$(sed 's/^gitdir: //' "$SANDBOX/moved-away/.git")"
out="$(run add app gone dmitry/gone-new)"; rc=$?
assert_eq 1 "$rc" "refuses a registration whose directory is missing"
assert_contains "$out" "git -C $PROJ/app worktree remove $WT/app/gone" "names the command that clears it"
assert_contains "$out" "not moved" "and when not to run it"
assert_contains "$(git -C "$PROJ/app" worktree list --porcelain)" "worktree $WT/app/gone" "the registration stays"
assert_ok "and so does its admin directory" test -f "$admin/HEAD"
assert_eq "" "$(git -C "$PROJ/app" branch --list dmitry/gone-new)" "and no branch is made"
assert_ok "and nothing is created" test ! -e "$WT/app/gone"

shimmed "hang" hook-create <<<"$(printf '{"name":"hook-timeout","cwd":"%s"}' "$PROJ/plain")"
[ "$rc" -eq 0 ] && [ "$out" = "$WT/plain/hook-timeout" ] && [[ "$err" == *"origin was unreachable"* ]] \
    && pass "headless hook fetch is bounded and falls back" || fail "headless hook fetch is bounded and falls back" "exit $rc: $out $err"

echo "wt move"
g -C "$PROJ/app" worktree add -q -b dmitry/ABC-3_stray "$PROJ/app-3" origin/main 2>/dev/null
g -C "$PROJ/app-3" submodule update -q --init 2>/dev/null
echo change > "$PROJ/app-3/README"
mkdir -p "$HIST/$(printf '%s' "$PROJ/app-3" | sed 's/[^A-Za-z0-9]/-/g')"
out="$(run move "$PROJ/app-3")"
assert_contains "$out" "-> $WT/app/ABC-3" "names the destination after the branch's ticket"
assert_eq "dmitry/ABC-3_stray" "$(git -C "$WT/app/ABC-3" branch --show-current)" "the moved worktree still works"
assert_eq "?? README" "$(git -C "$WT/app/ABC-3" status --porcelain)" "keeps uncommitted changes"
assert_eq "$WT/app/ABC-3/lib/sub" "$(git -C "$WT/app/ABC-3/lib/sub" rev-parse --show-toplevel)" "re-points the submodule"
assert_contains "$(git -C "$PROJ/app" worktree list)" "$WT/app/ABC-3" "the clone knows the new path"
assert_ok "carries the Claude session history over" test -d "$HIST/$(printf '%s' "$WT/app/ABC-3" | sed 's/[^A-Za-z0-9]/-/g')"
g -C "$PROJ/app" worktree add -q -b other "$PROJ/app-lk" origin/main 2>/dev/null
g -C "$PROJ/app" worktree lock --reason "claude session x" "$PROJ/app-lk"
out="$(run move "$PROJ/app-lk" LK)"
assert_contains "$out" "is locked: claude session x" "refuses a locked worktree"
assert_ok "leaves a locked worktree where it is" test -d "$PROJ/app-lk"

echo "wt ls"
out="$(run ls)"
assert_contains "$out" "!!  $PROJ/app-lk" "marks an out-of-place worktree"
assert_contains "$out" "    $WT/app/ABC-1" "lists in-place worktrees unmarked"

echo "wt hooks"
out="$(printf '{"name":"swift-oak","cwd":"%s"}' "$PROJ/app/lib" | run hook-create)"
assert_eq "$WT/app/swift-oak" "$(tail -1 <<<"$out")" "hook-create ends with the path"
assert_eq "worktree-swift-oak" "$(git -C "$WT/app/swift-oak" branch --show-current)" "uses Claude's usual branch name"
out="$(printf '{"name":"swift-oak","cwd":"%s"}' "$PROJ/app" | run hook-create)"
assert_eq "$WT/app/swift-oak" "$(tail -1 <<<"$out")" "reuses an existing worktree of that name"
g -C "$PROJ/app" branch -q ABC-9 origin/main
out="$(printf '{"name":"ABC-9","cwd":"%s"}' "$PROJ/app" | run hook-create)"
assert_eq "ABC-9" "$(git -C "$WT/app/ABC-9" branch --show-current)" "checks out a branch named like the worktree"

printf '{"worktree_path":"%s"}' "$WT/app/swift-oak" | run hook-remove >/dev/null
assert_ok "hook-remove removes the worktree" test ! -e "$WT/app/swift-oak"
git -C "$PROJ/app" show-ref -q --verify refs/heads/worktree-swift-oak \
    && fail "drops a branch with nothing unpushed" "branch kept" || pass "drops a branch with nothing unpushed"
printf '{"name":"kept","cwd":"%s"}' "$PROJ/app" | run hook-create >/dev/null
g -C "$WT/app/kept" commit -q --allow-empty -m local-only
printf '{"worktree_path":"%s"}' "$WT/app/kept" | run hook-remove >/dev/null
git -C "$PROJ/app" show-ref -q --verify refs/heads/worktree-kept \
    && pass "keeps a branch with local-only commits" || fail "keeps a branch with local-only commits" "branch dropped"
echo x > "$WT/app/ABC-9/dirty"
printf '{"worktree_path":"%s"}' "$WT/app/ABC-9" | run hook-remove >/dev/null; rc=$?
assert_eq 1 "$rc" "hook-remove fails on uncommitted changes"
assert_ok "and leaves them on disk" test -f "$WT/app/ABC-9/dirty"
printf '{"worktree_path":"%s"}' "$WT/app/gone" | run hook-remove >/dev/null; rc=$?
assert_eq 0 "$rc" "hook-remove is fine when the directory is already gone"

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]
